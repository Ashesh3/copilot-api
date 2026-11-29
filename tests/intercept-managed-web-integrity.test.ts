import { expect, test } from "bun:test"

import type { CanonicalItem } from "~/lib/intercept/types"

import {
  applyCanonicalDiffOps,
  CanonicalEditError,
  parseCanonicalView,
  serializeCanonicalItemsToBody,
} from "~/lib/intercept/canonical"
import { adaptResponsesToMessagesCandidate } from "~/routes/responses/messages-bridge"
import {
  readManagedWebSearchReplay,
  writeManagedWebSearchReplay,
} from "~/routes/responses/messages-web-search"

import { mergeTurns } from "./helpers/messages-turns"

const PREFIX = "capi_anthropic_web_search_v1:"
const CALL_A = {
  type: "tool_use",
  id: "A",
  name: "_copilot_web_search",
  input: { query: "A" },
}
const CALL_B = {
  type: "tool_use",
  id: "B",
  name: "_copilot_web_search",
  input: { query: "B" },
}
const RESULT_A = { type: "tool_result", tool_use_id: "A", content: "result A" }
const RESULT_B = { type: "tool_result", tool_use_id: "B", content: "result B" }
type Source = Parameters<typeof adaptResponsesToMessagesCandidate>[0]["source"]

function web(id: "A" | "B", count: number, signed = false) {
  return {
    id: `ws_${id}`,
    type: "web_search_call",
    status: "completed",
    action: { type: "search", query: id },
    encrypted_content:
      PREFIX
      + Buffer.from(
        JSON.stringify({
          tool_use: id === "A" ? CALL_A : CALL_B,
          tool_result: id === "A" ? RESULT_A : RESULT_B,
          index: id === "A" ? 0 : 1,
          count,
          ...(signed ? { signature: "covers-entire-envelope" } : {}),
        }),
      ).toString("base64url"),
  }
}

function body(count = 2, signed = false, interleaved = false): string {
  return JSON.stringify({
    model: "m",
    tools: [{ type: "function", name: "other", parameters: {} }],
    input: [
      { type: "message", role: "user", content: "ask" },
      web("A", count, signed),
      ...(interleaved ?
        [{ type: "message", role: "assistant", content: "between calls" }]
      : []),
      ...(count === 2 ? [web("B", count)] : []),
      { type: "message", role: "assistant", content: "final synthesis" },
      { type: "message", role: "user", content: "next" },
    ],
  })
}

function view(raw: string) {
  return parseCanonicalView({ path: "/responses", phase: "request", body: raw })
}

async function replayEdited(raw: string, items: Array<CanonicalItem>) {
  const edited = serializeCanonicalItemsToBody({
    originalBody: raw,
    canonical: view(raw),
    items,
  })
  return adaptResponsesToMessagesCandidate({
    source: JSON.parse(edited) as Source,
  })
}

async function expectRejectedReplay(raw: string, items: Array<CanonicalItem>) {
  let failure: unknown
  try {
    await replayEdited(raw, items)
  } catch (error) {
    failure = error
  }
  expect(failure).toBeInstanceOf(CanonicalEditError)
}

function pair(items: Array<CanonicalItem>, id: string) {
  return items.filter((item) => item.toolCallId === id)
}

test("a signature on the decoded replay root protects both projections", () => {
  const raw = body(1, true)
  const canonical = view(raw)
  const native = pair(canonical.items, "A")
  expect(native).toHaveLength(2)
  expect(native.every((item) => item.opaque)).toBe(true)
  expect(
    serializeCanonicalItemsToBody({
      originalBody: raw,
      canonical,
      items: canonical.items,
    }),
  ).toBe(raw)
  expect(() =>
    serializeCanonicalItemsToBody({
      originalBody: raw,
      canonical,
      items: applyCanonicalDiffOps(canonical.items, [
        { op: "replace", id: native[1].id, content: "edited result" },
      ]),
    }),
  ).toThrow(CanonicalEditError)
})

test("the replay writer refuses to re-encode a signed root", () => {
  const node = web("A", 1, true)
  const replay = readManagedWebSearchReplay(node.encrypted_content)
  if (!replay) throw new Error("Missing valid replay fixture")
  expect(
    writeManagedWebSearchReplay(node.encrypted_content, {
      ...replay,
      toolResult: { ...replay.toolResult, content: "edited result" },
    }),
  ).toBeUndefined()
})

test.each(["A", "B"])(
  "removing only parallel pair %s rejects before next-turn adaptation",
  async (removed) => {
    const raw = body()
    const items = view(raw).items.filter((item) => item.toolCallId !== removed)
    await expectRejectedReplay(raw, items)
  },
)

test("reordering complete parallel pairs rejects before next-turn adaptation", async () => {
  const raw = body()
  const items = view(raw).items
  const rest = items.filter(
    (item) => item.toolCallId !== "A" && item.toolCallId !== "B",
  )
  await expectRejectedReplay(raw, [
    rest[0],
    ...pair(items, "B"),
    ...pair(items, "A"),
    ...rest.slice(1),
  ])
})

test("inserting a new turn inside a managed round rejects instead of splitting it", async () => {
  const raw = body()
  const canonical = view(raw)
  const result = pair(canonical.items, "A").find(
    (item) => item.kind === "tool_result",
  )
  if (!result) throw new Error("Missing result fixture")
  const items = applyCanonicalDiffOps(canonical.items, [
    {
      op: "insert_after",
      afterId: result.id,
      kind: "user",
      content: "split round",
    },
  ])
  await expectRejectedReplay(raw, items)
})

test("content edits retain parallel calls, interleaved text, and result-before-final order", async () => {
  const raw = body(2, false, true)
  const canonical = view(raw)
  expect(
    serializeCanonicalItemsToBody({
      originalBody: raw,
      canonical,
      items: canonical.items,
    }),
  ).toBe(raw)
  const original = web("A", 2)
  const replay = readManagedWebSearchReplay(original.encrypted_content)
  if (!replay) throw new Error("Missing unsigned replay")
  expect(writeManagedWebSearchReplay(original.encrypted_content, replay)).toBe(
    original.encrypted_content,
  )
  const call = pair(canonical.items, "A").find(
    (item) => item.kind === "tool_call",
  )
  const result = pair(canonical.items, "A").find(
    (item) => item.kind === "tool_result",
  )
  if (!call || !result) throw new Error("Missing managed pair")
  const candidate = await replayEdited(
    raw,
    applyCanonicalDiffOps(canonical.items, [
      { op: "edit", id: call.id, find: '"A"', replace: '"updated A"' },
      {
        op: "edit",
        id: result.id,
        find: "result A",
        replace: "updated result A",
      },
    ]),
  )
  expect(mergeTurns(candidate.payload.messages)).toEqual([
    { role: "user", content: [{ type: "text", text: "ask" }] },
    {
      role: "assistant",
      content: [
        { ...CALL_A, input: { query: "updated A" } },
        { type: "text", text: "between calls" },
        CALL_B,
      ],
    },
    {
      role: "user",
      content: [{ ...RESULT_A, content: "updated result A" }, RESULT_B],
    },
    { role: "assistant", content: [{ type: "text", text: "final synthesis" }] },
    { role: "user", content: [{ type: "text", text: "next" }] },
  ])
})

test("removing both items of a single-call round remains valid on the next turn", async () => {
  const raw = body(1)
  const candidate = await replayEdited(
    raw,
    view(raw).items.filter((item) => item.toolCallId !== "A"),
  )
  expect(mergeTurns(candidate.payload.messages)).toEqual([
    { role: "user", content: [{ type: "text", text: "ask" }] },
    { role: "assistant", content: [{ type: "text", text: "final synthesis" }] },
    { role: "user", content: [{ type: "text", text: "next" }] },
  ])
})
