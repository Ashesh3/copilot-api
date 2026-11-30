import { z } from "zod"

import { validateFilterRegex } from "./filters"
import {
  INTERCEPT_ASSISTANT_EFFORTS,
  INTERCEPT_ASSISTANT_KINDS,
  INTERCEPT_ASSISTANT_MESSAGE_TYPES,
} from "./types"

const filterConditionSchema = z
  .object({
    id: z.string().max(128).optional().default(""),
    enabled: z.boolean().optional().default(true),
    field: z.enum([
      "sessionId",
      "model",
      "path",
      "upstream",
      "requestBody",
      "responseBody",
      "header",
      "direction",
    ]),
    headerName: z.string().trim().max(128).optional(),
    operator: z.enum([
      "equals",
      "not_equals",
      "contains",
      "not_contains",
      "regex",
      "starts_with",
    ]),
    value: z.string().max(4000).optional().default(""),
    caseSensitive: z.boolean().optional().default(false),
  })
  .refine(
    (condition) =>
      condition.field !== "header" || Boolean(condition.headerName),
    { message: "Header conditions need a header name", path: ["headerName"] },
  )
  .superRefine((condition, context) => {
    if (condition.operator !== "regex") return
    const error = validateFilterRegex(condition.value)
    if (error)
      context.addIssue({
        code: "custom",
        message: `Invalid regex "${condition.value}": ${error}`,
        path: ["value"],
      })
  })
const assistantPresetSchema = z.object({
  id: z.string().trim().max(128).optional().default(""),
  name: z.string().trim().min(1, "Preset name is required").max(120),
  model: z.string().max(256),
  reasoningEffort: z.enum(INTERCEPT_ASSISTANT_EFFORTS),
  systemPrompt: z.string().max(16000),
  instructionMode: z.enum(["shared", "separate"]),
  sharedInstruction: z.string().max(16000),
  requestInstruction: z.string().max(16000),
  responseInstruction: z.string().max(16000),
})

const presetRuleSchema = z.object({
  id: z.string().trim().max(128).optional().default(""),
  name: z.string().trim().max(120).optional().default(""),
  enabled: z.boolean().optional().default(true),
  matchMode: z.enum(["all", "any"]).optional().default("all"),
  conditions: z.array(filterConditionSchema).max(50),
  presetId: z.string().trim().min(1, "Select a preset for each rule").max(128),
})

/**
 * Intercept settings, every field optional: a dashboard update, or the
 * settings saved in the app configuration.
 */
export const interceptConfigPatchSchema = z.object({
  enabled: z.boolean().optional(),
  direction: z.enum(["both", "request", "response"]).optional(),
  timeoutSeconds: z.number().min(15).max(3600).optional(),
  timeoutAction: z.enum(["forward", "drop"]).optional(),
  filters: z
    .object({
      enabled: z.boolean(),
      matchMode: z.enum(["all", "any"]),
      conditions: z.array(filterConditionSchema).max(50),
    })
    .optional(),
  assistant: z
    .object({
      enabled: z.boolean(),
      autoRun: z.boolean(),
      autopilot: z.enum(["off", "request", "response", "both"]).default("off"),
      model: z.string().max(256),
      reasoningEffort: z.enum(INTERCEPT_ASSISTANT_EFFORTS),
      messageKinds: z.array(z.enum(INTERCEPT_ASSISTANT_KINDS)),
      messageTypes: z
        .array(z.enum(INTERCEPT_ASSISTANT_MESSAGE_TYPES))
        .optional(),
      systemPrompt: z.string().max(16000),
      instructionMode: z.enum(["shared", "separate"]),
      sharedInstruction: z.string().max(16000),
      requestInstruction: z.string().max(16000),
      responseInstruction: z.string().max(16000),
    })
    .refine(
      (assistant) =>
        assistant.messageTypes !== undefined
        || assistant.messageKinds.length > 0,
      {
        message: "Choose at least one message type for AI Assist",
      },
    )
    .optional(),
  assistantPresets: z.array(assistantPresetSchema).max(100).optional(),
  activeAssistantPresetId: z.string().trim().max(128).nullable().optional(),
  presetRules: z.array(presetRuleSchema).max(100).optional(),
})

export type InterceptConfigPatch = z.infer<typeof interceptConfigPatchSchema>
