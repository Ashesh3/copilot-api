import type { Context } from "hono"

import { z } from "zod"

import {
  AssistantDiffError,
  assistantDiffOpSchema,
} from "~/lib/intercept/assistant"
import { listAssistantModels } from "~/lib/intercept/assistant-model"
import {
  ASSISTANT_RESPONSE_CONTRACT,
  DEFAULT_ASSISTANT_SYSTEM_PROMPT,
} from "~/lib/intercept/assistant-prompt"
import { CanonicalEditError } from "~/lib/intercept/canonical"
import { interceptConfigPatchSchema } from "~/lib/intercept/config-schema"
import { saveInterceptSettings } from "~/lib/intercept/config-store"
import { interceptEngine, StaleRevisionError } from "~/lib/intercept/engine"
import {
  INTERCEPT_ASSISTANT_MESSAGE_TYPES,
  type InterceptItemDetail,
  type InterceptPendingItem,
} from "~/lib/intercept/types"

const canonicalItemSchema = z.object({
  id: z.string(),
  kind: z.enum([
    "system",
    "developer",
    "user",
    "assistant",
    "tool_call",
    "tool_result",
    "thinking",
    "other",
  ]),
  role: z.string().optional(),
  label: z.string(),
  content: z.string(),
  messageType: z.enum(INTERCEPT_ASSISTANT_MESSAGE_TYPES).optional(),
  toolName: z.string().optional(),
  toolCallId: z.string().optional(),
  toolArguments: z.string().optional(),
  opaque: z.boolean().optional(),
})

// Structured item IDs are positional, so a structured edit may only patch the
// revision it was parsed from. A raw body is an explicit full replacement.
const editItemSchema = z
  .object({
    body: z.string().optional(),
    canonicalItems: z.array(canonicalItemSchema).optional(),
    baseRevision: z.number().int().min(0).optional(),
  })
  .refine((edit) => (edit.body === undefined) !== !edit.canonicalItems, {
    message: "Send either body or canonicalItems",
  })
  .refine((edit) => !edit.canonicalItems || edit.baseRevision !== undefined, {
    message: "canonicalItems needs the baseRevision it was edited from",
  })

const dropSchema = z.object({ reason: z.string().max(500).optional() })

const triggerAssistantSchema = z.object({
  instruction: z.string().max(16000).optional(),
  model: z.string().max(256).optional(),
  /** Send every item to the model, ignoring this session's earlier results. */
  fresh: z.boolean().optional(),
  /** Run with a specific saved preset instead of rule/active resolution. */
  presetId: z.string().trim().max(128).optional(),
})

/**
 * A suggestion carries reused results as well as the model's own reply, so a
 * selection from it is not bound by the per-reply operation limit.
 */
const MAX_APPLIED_OPERATIONS = 10_000

const applyAssistantSchema = z.object({
  suggestionId: z.string().min(1),
  revision: z.number().int().min(0),
  operations: z
    .array(assistantDiffOpSchema)
    .max(MAX_APPLIED_OPERATIONS)
    .optional(),
})

type ParsedBody<T> = { ok: true; value: T } | { ok: false; error: string }

function firstIssue(error: z.ZodError, fallback: string): string {
  return error.issues[0]?.message ?? fallback
}

/**
 * Parse a JSON body against `schema`. An empty body is `undefined`; malformed
 * JSON or a schema mismatch is an error, never treated as an absent body.
 */
async function readJsonBody<T>(
  c: Context,
  schema: z.ZodType<T>,
  options: { optional: boolean },
): Promise<ParsedBody<T | undefined>> {
  const text = await c.req.text()
  if (!text.trim()) {
    return options.optional ?
        { ok: true, value: undefined }
      : { ok: false, error: "A JSON body is required" }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, error: "The body is not valid JSON" }
  }
  const parsed = schema.safeParse(raw)
  return parsed.success ?
      { ok: true, value: parsed.data }
    : { ok: false, error: firstIssue(parsed.error, "Invalid request body") }
}

/** 409: the item changed underneath. 422: the edit cannot be written back. */
function editFailure(c: Context, error: unknown) {
  if (error instanceof StaleRevisionError) {
    return c.json({ error: error.message }, 409)
  }
  if (
    error instanceof CanonicalEditError
    || error instanceof AssistantDiffError
  ) {
    return c.json({ error: error.message }, 422)
  }
  throw error
}

function notHeld(c: Context) {
  return c.json({ error: "Pending intercept item not found" }, 404)
}

/** The item without the payloads the dashboard loads only on demand. */
function itemDetail(item: InterceptPendingItem): InterceptItemDetail {
  const { originalBody: _original, requestContext, ...detail } = item
  if (!requestContext) return detail
  const { body: _body, canonical: _canonical, ...request } = requestContext
  return { ...detail, requestContext: request }
}

export function handleGetInterceptState(c: Context) {
  return c.json({
    ...interceptEngine.getSnapshot(),
    availableModels: listAssistantModels(),
    assistantDefaults: {
      systemPrompt: DEFAULT_ASSISTANT_SYSTEM_PROMPT,
      responseFormat: ASSISTANT_RESPONSE_CONTRACT,
    },
  })
}

export async function handleUpdateInterceptConfig(c: Context) {
  const body = await readJsonBody(c, interceptConfigPatchSchema, {
    optional: false,
  })
  if (!body.ok) return c.json({ error: body.error }, 400)
  // The schema also rejects invalid regex rules, so a saved rule always runs.
  const { enabled, ...settings } = body.value ?? {}
  // The on/off switch is not saved (Intercept always starts off), so it
  // applies at once, in request order: a toggle never waits behind, or is
  // undone by, an earlier request's save.
  if (enabled !== undefined) interceptEngine.updateConfig({ enabled })
  // Other settings are saved first, so what runs is what the next start loads.
  if (Object.keys(settings).length > 0)
    interceptEngine.applySavedSettings(await saveInterceptSettings(settings))
  return c.json({
    config: interceptEngine.getConfig(),
    snapshot: interceptEngine.getSnapshot(),
  })
}

export function handleGetInterceptItem(c: Context) {
  const item = interceptEngine.getItem(c.req.param("id") ?? "")
  if (!item) return c.json({ error: "Intercept item not found" }, 404)
  return c.json(itemDetail(item))
}

/** The structured view of the request that produced a response. */
export function handleGetInterceptItemRequest(c: Context) {
  const context = interceptEngine.getItem(
    c.req.param("id") ?? "",
  )?.requestContext
  if (!context) return c.json({ error: "Request context not found" }, 404)
  return c.json({ canonical: context.canonical })
}

export async function handleEditInterceptItem(c: Context) {
  const body = await readJsonBody(c, editItemSchema, { optional: false })
  if (!body.ok) return c.json({ error: body.error }, 400)
  try {
    const updated = interceptEngine.editPendingItem(
      c.req.param("id") ?? "",
      body.value ?? {},
    )
    return updated ? c.json(itemDetail(updated)) : notHeld(c)
  } catch (error) {
    return editFailure(c, error)
  }
}

/** Restores the body the item was held with. */
export function handleRevertInterceptItem(c: Context) {
  const id = c.req.param("id") ?? ""
  const item = interceptEngine.getItem(id)
  if (item?.status !== "pending") return notHeld(c)
  try {
    const updated = interceptEngine.editPendingItem(id, {
      body: item.originalBody,
    })
    return updated ? c.json(itemDetail(updated)) : notHeld(c)
  } catch (error) {
    return editFailure(c, error)
  }
}

export async function handleForwardInterceptItem(c: Context) {
  const id = c.req.param("id") ?? ""
  const body = await readJsonBody(c, editItemSchema, { optional: true })
  if (!body.ok) return c.json({ error: body.error }, 400)
  try {
    if (!interceptEngine.forwardItem(id, body.value)) return notHeld(c)
  } catch (error) {
    return editFailure(c, error)
  }
  return c.json({ ok: true, id })
}

export async function handleDropInterceptItem(c: Context) {
  const id = c.req.param("id") ?? ""
  const body = await readJsonBody(c, dropSchema, { optional: true })
  if (!body.ok) return c.json({ error: body.error }, 400)
  const reason = body.value?.reason?.trim() || undefined
  if (!interceptEngine.dropItem(id, reason)) return notHeld(c)
  return c.json({ ok: true, id })
}

export function handleForwardAllIntercept(c: Context) {
  const count = interceptEngine.forwardAllPending()
  return c.json({ ok: true, count })
}

export function handleDropAllIntercept(c: Context) {
  const count = interceptEngine.dropAllPending()
  return c.json({ ok: true, count })
}

export function handleClearInterceptRecent(c: Context) {
  interceptEngine.clearRecent()
  return c.json({ ok: true })
}

export async function handleTriggerInterceptAssistant(c: Context) {
  const body = await readJsonBody(c, triggerAssistantSchema, {
    optional: true,
  })
  if (!body.ok) return c.json({ error: body.error }, 400)
  const updated = await interceptEngine.triggerAssistant(
    c.req.param("id") ?? "",
    body.value,
  )
  return updated ? c.json(itemDetail(updated)) : notHeld(c)
}

export async function handleApplyInterceptAssistant(c: Context) {
  const body = await readJsonBody(c, applyAssistantSchema, { optional: false })
  if (!body.ok || !body.value) {
    return c.json(
      { error: body.ok ? "A JSON body is required" : body.error },
      400,
    )
  }
  const { suggestionId, revision, operations } = body.value
  try {
    const updated = interceptEngine.applyAssistantDiff(
      c.req.param("id") ?? "",
      { suggestionId, revision },
      operations,
    )
    return updated ? c.json(itemDetail(updated)) : notHeld(c)
  } catch (error) {
    return editFailure(c, error)
  }
}

export function handleRejectInterceptAssistant(c: Context) {
  const updated = interceptEngine.rejectAssistantSuggestion(
    c.req.param("id") ?? "",
  )
  return updated ? c.json(itemDetail(updated)) : notHeld(c)
}
