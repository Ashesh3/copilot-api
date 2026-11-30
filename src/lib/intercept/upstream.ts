import { AsyncLocalStorage } from "node:async_hooks"

import type { UpstreamSendReason } from "~/lib/routing-telemetry"

import { replaceModelFallbackResponse } from "~/lib/model-fallback"
import { getClientSessionId } from "~/lib/request-session"

import { isInterceptBypassed } from "./assistant-model"
import { extractModelFromBody } from "./canonical"
import {
  type InterceptMatchSubject,
  type InterceptRequestSnapshot,
  interceptEngine,
} from "./engine"
import { replayConflictError } from "./items"
import { applyEdits, computeEdits, digestText } from "./json-edits"
import {
  type Decision,
  ownerStorage,
  type SendOwner,
  type SentRequest,
} from "./send-owner"
import { withoutUpstreamWebTools } from "./upstream-web-tools"

/**
 * Intercept sees individual upstream sends, but one logical request can be
 * sent several times: account failover, compatibility, payload, and HTTP
 * retries. The layer that owns such a retry loop runs it inside
 * `interceptLogicalSend`, which keeps the operator's view to one decision:
 *
 * - The first send is held (or passed through) and its decision recorded.
 *   Resends of that request, to the same destination, replay the decision
 *   instead of being held again, even if Intercept was turned off meanwhile.
 *   A resend that no longer fits the approved edits is held again, or, when
 *   it cannot be, refused rather than sent without them.
 * - Sends never hold their own responses; the owner holds only the response
 *   the loop settles on, then runs bookkeeping deferred until that decision.
 */

export interface UpstreamSend {
  method: string
  path: string
  url: string
  upstream: "copilot" | "custom"
  providerId?: string
  headers: Record<string, string>
  body: unknown
  /** The routed model, for requests whose body is not text. */
  model?: string
  signal?: AbortSignal | null
  reason?: UpstreamSendReason
  /**
   * The gateway's own web tool call, such as its hosted page reader, whose
   * server-side web tools are the point of the request. It is held like any
   * other request, with those tools kept.
   */
  ownsWebTools?: boolean
  /** The client's own request, which the filters also match. */
  alsoMatch?: InterceptMatchSubject
}

type TextSend = UpstreamSend & { body: string }

/** A resend inherits the decision, or differs where the operator edited. */
type Replay = { kind: "replay"; body: string } | { kind: "conflict" }

function recordDecision(
  owner: SendOwner,
  request: TextSend,
  outcome: { body: string; held: boolean },
): void {
  // Forwarding a held request unchanged loses nothing on a resend, so it is
  // replayed like one that was never held.
  const unchanged = !outcome.held || outcome.body === request.body
  const decision: Decision = {
    path: request.path,
    upstream: request.upstream,
    providerId: request.providerId,
    passThrough: unchanged,
    originalDigest: digestText(request.body),
  }
  if (!unchanged) {
    // The approval outlives the held item, for as long as the logical send
    // can resend: never sent without the edits.
    decision.approved = outcome.body
    decision.edits = computeEdits(request.body, outcome.body)
  }
  owner.decision = decision
}

/** How a resend inherits the decision, or undefined when none applies. */
function replayDecision(
  owner: SendOwner | undefined,
  request: TextSend,
): Replay | undefined {
  const decision = owner?.decision
  // A new request is always decided on its own, even with an identical body.
  if (!decision || !request.reason || request.reason === "initial") {
    return undefined
  }
  if (
    decision.path !== request.path
    || decision.upstream !== request.upstream
    || decision.providerId !== request.providerId
  ) {
    return undefined
  }
  if (decision.passThrough) return { kind: "replay", body: request.body }
  if (
    decision.approved !== undefined
    && digestText(request.body) === decision.originalDigest
  ) {
    return { kind: "replay", body: decision.approved }
  }
  const replayed = decision.edits && applyEdits(request.body, decision.edits)
  return replayed === undefined ?
      { kind: "conflict" }
    : { kind: "replay", body: replayed }
}

function snapshotOf(sent: SentRequest): InterceptRequestSnapshot {
  if (sent.snapshot) return sent.snapshot
  const body = typeof sent.body === "string" ? sent.body : ""
  return {
    method: sent.method,
    path: sent.path,
    // The body actually sent names the model; a replayed edit may change it.
    model: (body && extractModelFromBody(body)) || sent.model,
    body,
    headers: {},
    sessionId: getClientSessionId(),
    ...(sent.alsoMatch === undefined ? {} : { alsoMatch: sent.alsoMatch }),
  }
}

async function holdResponse(
  sent: SentRequest,
  response: Response,
): Promise<Response> {
  if (!interceptEngine.isEnabled()) return response
  const held = await interceptEngine.interceptResponse({
    method: sent.method,
    path: sent.path,
    url: sent.url,
    upstream: sent.upstream,
    providerId: sent.providerId,
    response,
    requestSnapshot: snapshotOf(sent),
    signal: sent.signal,
  })
  if (held !== response) replaceModelFallbackResponse(response, held)
  return held
}

/** The body to send for a request, deciding or replaying as needed. */
async function bodyToSend(
  owner: SendOwner | undefined,
  request: TextSend,
): Promise<{ body: string; snapshot?: InterceptRequestSnapshot }> {
  const replay = replayDecision(owner, request)
  if (replay?.kind === "replay") return { body: replay.body }
  // An approved request must not go out without the operator's edits: a
  // conflicting resend needs a fresh hold, or it is not sent at all.
  if (replay?.kind === "conflict" && !interceptEngine.isEnabled()) {
    throw replayConflictError()
  }
  const outcome = await interceptEngine.interceptRequest(request)
  if (replay?.kind === "conflict" && !outcome.held) throw replayConflictError()
  if (owner) recordDecision(owner, request, outcome)
  return { body: outcome.body, snapshot: outcome.requestSnapshot }
}

/**
 * The client's own request while the gateway works for it: the filters
 * match it besides each send that serves it (rewritten rounds, searches,
 * page reads), so a request selected by its path, model or text keeps every
 * step that serves it.
 */
const matchSubject = new AsyncLocalStorage<InterceptMatchSubject>()

/**
 * Run `work` with `subject` as the client's own request for the filters. A
 * stream it returns keeps that scope while it is read, since later rounds
 * run as the client reads them.
 */
export async function withInterceptMatchSubject<T>(
  subject: InterceptMatchSubject,
  work: () => Promise<T>,
): Promise<T> {
  const result = await matchSubject.run(subject, work)
  return isAsyncIterable(result) ? (inMatchScope(subject, result) as T) : result
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" && value !== null && Symbol.asyncIterator in value
  )
}

function inMatchScope(
  subject: InterceptMatchSubject,
  source: AsyncIterable<unknown>,
): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator]() {
      const iterator = source[Symbol.asyncIterator]()
      return {
        next: async () =>
          await matchSubject.run(subject, async () => await iterator.next()),
        return: async (value?: unknown) =>
          await matchSubject.run(
            subject,
            async () =>
              (await iterator.return?.(value)) ?? { done: true, value },
          ),
      }
    },
  }
}

/**
 * Whether Intercept may hold a Copilot request to `path` with `payload`, or
 * its response, so work it could not see must happen as sends it can. The
 * headers and the final wire body are not known yet, so conditions on them
 * count as matching.
 */
export function interceptMayHold(
  path: string,
  payload: { model?: unknown },
): boolean {
  if (isInterceptBypassed() || !interceptEngine.isEnabled()) return false
  return interceptEngine.mayHold(
    {
      path,
      upstream: "copilot",
      model: typeof payload.model === "string" ? payload.model : undefined,
      sessionId: getClientSessionId(),
      headers: {},
      requestBody: "",
    },
    { unknown: ["header", "requestBody"] },
  )
}

/**
 * An upstream runs its own web tools inside one call, out of Intercept's
 * sight, so traffic Intercept may hold goes without them, whether the client
 * or an operator's edit asked for them. The gateway runs search itself in
 * that case (see `createResponses`), as separate sends.
 */
function withoutUnseenWebTools(
  request: UpstreamSend,
  body: string,
  alsoMatch: InterceptMatchSubject | undefined,
): string {
  if (request.ownsWebTools || !interceptEngine.isEnabled()) return body
  const stripped = withoutUpstreamWebTools(body)
  if (stripped === body) return body
  const mayHold = interceptEngine.mayHold(
    {
      path: request.path,
      upstream: request.upstream,
      providerId: request.providerId,
      model: extractModelFromBody(body) || request.model,
      sessionId: getClientSessionId(),
      headers: request.headers,
      requestBody: body,
    },
    { alsoMatch },
  )
  return mayHold ? stripped : body
}

const sentBodyListener = new AsyncLocalStorage<
  (body: string, edited: boolean) => void
>()

/**
 * Run `work`, reporting the request body each upstream send inside it puts
 * on the wire, before it goes, and whether it differs from the body the
 * gateway asked to send (an operator's approved edit, when Intercept held
 * it). A listener refuses a body by throwing; nothing is sent then.
 */
export async function withSentBodies<T>(
  onSent: (body: string, edited: boolean) => void,
  work: () => Promise<T>,
): Promise<T> {
  return await sentBodyListener.run(onSent, work)
}

/**
 * The send as it goes out: without unseen web tools, decided or replayed by
 * Intercept, and carrying the client's own body for the filters.
 */
async function decideSend(
  request: UpstreamSend,
  owner: SendOwner | undefined,
): Promise<SentRequest> {
  const { body: requestBody } = request
  const subject = request.alsoMatch ?? matchSubject.getStore()
  const outgoing =
    typeof requestBody === "string" ?
      withoutUnseenWebTools(request, requestBody, subject)
    : requestBody
  // The filters also match the body before the gateway rewrote it.
  const alsoMatch =
    subject
    ?? (outgoing === requestBody ? undefined : { body: requestBody as string })
  const sent: SentRequest = {
    ...request,
    body: outgoing,
    ...(alsoMatch === undefined ? {} : { alsoMatch }),
  }
  if (
    typeof outgoing !== "string"
    || (!owner?.decision && !interceptEngine.isEnabled())
  )
    return sent
  const decided = await bodyToSend(owner, {
    ...request,
    body: outgoing,
    alsoMatch,
  })
  // An approved edit, or a replayed one, gets the same guard, still matched
  // against the body the operator was shown.
  const approved = withoutUnseenWebTools(
    request,
    decided.body,
    alsoMatch ?? { body: outgoing },
  )
  sent.body = approved
  sent.snapshot =
    decided.snapshot && approved !== decided.body ?
      { ...decided.snapshot, body: approved }
    : decided.snapshot
  return sent
}

/**
 * Hold, pass through, or replay one upstream request, send it, and hold its
 * response unless an enclosing `interceptLogicalSend` owns the response.
 * `send` receives the body to send instead of the original, or undefined to
 * send it unchanged. Request bodies that are not text (multipart uploads) are
 * never edited, but their responses are still held.
 */
export async function interceptUpstreamSend(
  request: UpstreamSend,
  send: (body: string | undefined) => Promise<Response>,
): Promise<Response> {
  if (isInterceptBypassed()) {
    if (typeof request.body === "string")
      sentBodyListener.getStore()?.(request.body, false)
    return await send(undefined)
  }
  const owner = ownerStorage.getStore()
  const sent = await decideSend(request, owner)
  const body = sent.body === request.body ? undefined : (sent.body as string)
  if (typeof sent.body === "string")
    sentBodyListener.getStore()?.(sent.body, body !== undefined)
  if (owner) {
    // Recorded even while Intercept is off, so turning it on mid-send still
    // attributes the settled response to the attempt that produced it.
    owner.last = sent
    return await send(body)
  }
  if (!interceptEngine.isEnabled()) return await send(body)
  return await holdResponse(sent, await send(body))
}

/**
 * Own one logical request: sends inside `work` share the first send's
 * decision and never hold their responses, so intermediate ones (failover
 * 429s, compatibility 400s, overloaded streams) reach the retry loop
 * untouched, and only the response `work` finally returns is held. Work
 * deferred with `deferUntilResponseDecided` then runs on the response the
 * operator let through. The owner exists even while Intercept is off, so
 * turning it on mid-loop still holds only the settled response. Nested
 * owners defer to the outermost.
 */
export async function interceptLogicalSend<T extends { response: Response }>(
  work: () => Promise<T>,
): Promise<T> {
  if (ownerStorage.getStore()) return await work()
  const owner: SendOwner = { settle: new Map() }
  const result = await ownerStorage.run(owner, work)
  let { response } = result
  if (owner.last) response = await holdResponse(owner.last, response)
  for (const settle of owner.settle.values()) response = await settle(response)
  return response === result.response ? result : { ...result, response }
}
