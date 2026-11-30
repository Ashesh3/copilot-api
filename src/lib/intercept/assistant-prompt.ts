import { z } from "zod"

/**
 * The operator-editable part of the AI Assist system prompt: the assistant's
 * role and editing style. The response contract below is always appended, so
 * an edited prompt can never break the reply format.
 */
export const DEFAULT_ASSISTANT_SYSTEM_PROMPT = [
  "You edit intercepted LLM traffic inside an HTTP proxy so it fits the operator's scenario.",
  "You see a structured view of one request or response: each item is a message, content part, tool call, tool result, or reasoning block with a stable id.",
  "Make the smallest change that satisfies the scenario, and keep everything else exactly as it is.",
].join("\n")

/** Appended to every AI Assist system prompt; defines the reply the gateway parses. */
export const ASSISTANT_RESPONSE_CONTRACT = [
  "Reply with exactly one compact JSON object and nothing else: no prose, no code fences.",
  '{"summary":"<one short sentence>","operations":[...]}',
  "Operations, smallest first:",
  '- {"op":"edit","id":"<id>","find":"<exact text in that item>","replace":"<new text>"}: change part of an item. `find` must appear exactly once in the item; keep it short but unique. Use one edit per change; several edits may target one item. For tool_call items this edits the arguments JSON.',
  '- {"op":"replace","id":"<id>","content":"<new text>"} (tool_call: "toolName", "toolArguments" as a JSON object string): rewrite a short item entirely.',
  '- {"op":"delete","id":"<id>"}',
  '- {"op":"insert_after","afterId":"<id or null for the start>","kind":"system|developer|user|assistant|tool_call|tool_result|thinking","content":"<text>"} (tool_call needs "toolName" and "toolArguments"; tool_result needs "toolCallId")',
  "Rules:",
  "- Prefer edit over replace: return only the changed text, never repeat text you keep.",
  "- Address only ids listed under TARGET ITEMS; REQUEST CONTEXT is read-only background.",
  "- Items marked read-only can only be deleted. Items marked truncated can be edited or deleted, not replaced.",
  "- An id may be replaced or deleted once, and never edited in the same reply; do not insert after a deleted item.",
  '- An optional "reason" may follow any operation; omit it unless it adds information.',
  "- If nothing needs to change, return an empty operations array.",
].join("\n")

const REPLY_EXCERPT_LENGTH = 600
// A correction retry replays only the latest rejected reply, cut to this
// length, so retries stay within a fixed margin of the first prompt.
const REJECTED_REPLY_LENGTH = 8_000

/** Formats a model reply error with a truncated excerpt for operators/logs. */
export function formatBadReplyError(
  errorMessage: string,
  reply: string,
): string {
  const text = reply.trim()
  const excerpt =
    text.length > REPLY_EXCERPT_LENGTH ?
      `${text.slice(0, REPLY_EXCERPT_LENGTH)}…`
    : text
  return `${errorMessage}\nModel reply: ${excerpt || "(empty)"}`
}

/** A rejected reply as replayed to the model before its correction feedback. */
export function rejectedReplyText(reply: string): string {
  const text = reply.trim()
  if (text.length <= REJECTED_REPLY_LENGTH) return text || "(empty)"
  return `${text.slice(0, REJECTED_REPLY_LENGTH)}\n[${text.length - REJECTED_REPLY_LENGTH} more characters not shown]`
}

/** Follow-up prompt telling the model why its previous diff could not be applied. */
export function buildCorrectionFeedback(errorMessage: string): string {
  return [
    `Your previous reply could not be applied: ${errorMessage}`,
    "Reply again with the complete corrected JSON object in the required format (no prose, no code fences). It replaces your previous reply entirely: include every operation you still intend to apply, not only the one that failed.",
    "Remember: for `edit` ops, `find` must match a unique substring in that item (include more surrounding context if it appeared more than once). For native web tool calls/results, preserve existing JSON object keys and `type` fields.",
  ].join("\n")
}

const EDITABLE_KINDS = [
  "system",
  "developer",
  "user",
  "assistant",
  "tool_call",
  "tool_result",
  "thinking",
] as const

const reasonSchema = z.string().optional()

/** One diff operation, from the assistant or submitted by the operator. */
export const assistantDiffOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("edit"),
    id: z.string().min(1),
    find: z.string().min(1),
    replace: z.string(),
    reason: reasonSchema,
  }),
  z
    .object({
      op: z.literal("replace"),
      id: z.string().min(1),
      content: z.string().optional(),
      toolName: z.string().min(1).optional(),
      toolArguments: z.string().optional(),
      reason: reasonSchema,
    })
    .refine(
      (op) =>
        op.content !== undefined
        || op.toolName !== undefined
        || op.toolArguments !== undefined,
      { message: "replace must set content, toolName, or toolArguments" },
    ),
  z.object({
    op: z.literal("delete"),
    id: z.string().min(1),
    reason: reasonSchema,
  }),
  z.object({
    op: z.literal("insert_after"),
    afterId: z.string().min(1).nullable(),
    kind: z.enum(EDITABLE_KINDS),
    content: z.string().default(""),
    toolName: z.string().min(1).optional(),
    toolCallId: z.string().min(1).optional(),
    toolArguments: z.string().optional(),
    reason: reasonSchema,
  }),
])

/** One model reply's operations; a suggestion may also carry reused ones. */
export const assistantReplySchema = z.object({
  summary: z.string().optional(),
  operations: z.array(assistantDiffOpSchema).max(200),
})
