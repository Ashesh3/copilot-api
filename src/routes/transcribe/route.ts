import consola from "consola"
import { Hono } from "hono"

import { authorizeCodexDesktopTranscriptionRequest } from "~/lib/codex-desktop-auth"
import { setRequestContext } from "~/lib/request-logger"
import {
  transcribe,
  TranscriptionError,
  transcriptionTarget,
} from "~/routes/voice/transcription"

export const transcribeRoutes = new Hono()

function unauthorized(c: {
  header(name: string, value: string): void
  json(value: unknown, status: 401): Response
}): Response {
  c.header("Cache-Control", "no-store")
  return c.json(
    { error: { message: "Unauthorized", type: "authentication_error" } },
    401,
  )
}

function logTranscriptionFailure(error: unknown): void {
  const diagnostic =
    error instanceof TranscriptionError ?
      {
        category: error.category,
        ...(error.status === undefined ? {} : { status: error.status }),
      }
    : { category: "request_or_response" }
  consola.error("[transcribe] Transcription failed", diagnostic)
}

/**
 * Codex Desktop dictation endpoint.
 *
 * Codex (in API-key auth mode) posts `multipart/form-data` audio to
 * `${CODEX_API_BASE_URL}/transcribe` with fields:
 *   - file       (audio blob, typically audio/webm)
 *   - language   (optional, e.g. "en")
 *
 * Auth model: a valid inference-capable bearer/API key, with a managed/session
 * IP allowlist fallback for older Desktop builds that omit credentials. A
 * successful credential also persists the resolved client IP for subsequent
 * credential-free compatibility requests.
 *
 * Codex MAY or MAY NOT attach `originator: Codex Desktop` and a
 * `User-Agent: Codex Desktop/...` header depending on whether the gateway
 * hostname matches Codex's auth allowlist (`localhost`, `*.openai.com`,
 * `*.chatgpt.com`). Both are logged at debug level for visibility but are
 * NOT required.
 *
 * Response shape required by Codex's renderer: { "text": "..." }
 */
transcribeRoutes.post("/", async (c) => {
  const auth = await authorizeCodexDesktopTranscriptionRequest(c, "transcribe")
  if (!auth.allowed) {
    return unauthorized(c)
  }
  const clientIp = auth.clientIp

  consola.debug(
    `[transcribe] ${clientIp} originator=${c.req.header("originator") ?? "(none)"} ua=${c.req.header("user-agent") ?? "(none)"}`,
  )

  let formData: FormData
  try {
    formData = await c.req.formData()
  } catch {
    return c.json({ error: "Invalid multipart body" }, 400)
  }

  const file = formData.get("file")
  if (!(file instanceof Blob)) {
    return c.json({ error: "Missing 'file' field" }, 400)
  }

  const languageRaw = formData.get("language")
  const language =
    typeof languageRaw === "string" && languageRaw.trim().length > 0 ?
      languageRaw.trim()
    : undefined

  try {
    const target = transcriptionTarget()
    setRequestContext(c, { provider: target.provider, model: target.model })
    const audio =
      file.type || file.name.includes(".") ?
        file
      : new File([file], "codex.webm", { type: "audio/webm" })
    const result = await transcribe(audio, {
      target,
      language,
      signal: c.req.raw.signal,
    })
    return c.json({ text: result.text })
  } catch (error) {
    if (
      c.req.raw.signal.aborted
      || (error instanceof Error && error.name === "AbortError")
    )
      return new Response(null, { status: 499 })
    logTranscriptionFailure(error)
    if (error instanceof TranscriptionError) {
      return c.json(
        { error: error.message },
        error.category === "input" ? 400 : 502,
      )
    }
    return c.json({ error: "Transcription failed" }, 502)
  }
})
