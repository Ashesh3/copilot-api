import { z } from "zod"

import type {
  JsonValue,
  MutationContext,
  RuntimeSnapshot,
  Storage,
} from "~/lib/storage/types"

import { validateAppConfigJson, type AppConfig } from "~/lib/config"
import { runMutation } from "~/lib/storage/operations"
import {
  bindProviderMutation,
  transcriptionKeyStatus,
  writeTranscriptionSecret,
} from "~/lib/storage/providers-repository"
import { replaceDocument } from "~/lib/storage/settings-repository"
import {
  GEMINI_TRANSCRIPTION_MODEL,
  GROQ_TRANSCRIPTION_MODELS,
} from "~/lib/transcription-models"

const transcriptionInput = z.discriminatedUnion("provider", [
  z.strictObject({
    provider: z.literal("groq"),
    model: z.enum(GROQ_TRANSCRIPTION_MODELS),
    apiKey: z.string().trim().optional(),
  }),
  z.strictObject({
    provider: z.literal("gemini"),
    model: z.literal(GEMINI_TRANSCRIPTION_MODEL),
    apiKey: z.string().trim().optional(),
  }),
])

export function transcriptionSettings(snapshot: RuntimeSnapshot) {
  const app = snapshot.documents.get("app")?.value as AppConfig | undefined
  return {
    provider: app?.transcriptionProvider ?? "groq",
    groqModel: app?.groqModel?.trim() || GROQ_TRANSCRIPTION_MODELS[0],
    groq: transcriptionKeyStatus(snapshot.providers?.groqApiKey),
    gemini: transcriptionKeyStatus(snapshot.providers?.geminiApiKey),
    revision: snapshot.revision,
  }
}

/** Publish the selection and, if supplied, its key under one store revision. */
export async function saveTranscriptionSettings(
  storage: Storage,
  input: unknown,
  context: MutationContext,
) {
  const parsed = transcriptionInput.safeParse(input)
  if (!parsed.success) throw new TypeError("Invalid transcription settings")
  const { provider, model, apiKey } = parsed.data
  const bound = bindProviderMutation(
    context,
    "transcription.update",
    parsed.data,
  )
  return runMutation(storage, bound, async (session) => {
    await replaceDocument(
      session,
      {
        namespace: "app",
        value: (previous) => ({
          ...(previous as Record<string, JsonValue> | undefined),
          transcriptionProvider: provider,
          ...(provider === "groq" && { groqModel: model }),
        }),
      },
      { validators: { app: validateAppConfigJson } },
    )
    return writeTranscriptionSecret(session, provider, { apiKey })
  })
}
