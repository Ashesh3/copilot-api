import { getTranscriptionConfig } from "~/lib/custom-providers"
import {
  getRoutingTelemetryRequestState,
  updateRoutingTelemetryRequestState,
} from "~/lib/request-session"
import {
  recordUpstreamCall,
  type UpstreamOutcome,
} from "~/lib/routing-telemetry"
import {
  GEMINI_TRANSCRIPTION_MODEL,
  GROQ_TRANSCRIPTION_MODELS,
} from "~/lib/transcription-models"
import { isAbortLikeError } from "~/services/copilot/transport-retry"

import { geminiBody, geminiMimeType, parseGeminiTranscript } from "./gemini-stt"
import { pcmWavDuration } from "./pcm-to-wav"

export interface TranscriptionResult {
  text: string
  language?: string
  duration?: number
  segments?: Array<TranscriptionSegment>
}

export interface TranscriptionSegment {
  start: number
  end: number
  text: string
}

export interface TranscriptionTarget {
  provider: "Groq" | "Gemini"
  model: string
  apiKey: string
}

interface TranscribeOptions {
  target?: TranscriptionTarget
  signal?: AbortSignal
  segmentTimestamps?: "optional" | "required"
  verbose?: boolean
  language?: string
}

export class TranscriptionError extends Error {
  readonly category:
    | "configuration"
    | "input"
    | "upstream"
    | "request_or_response"
  readonly status?: number
  readonly param?: string

  constructor(
    message: string,
    category: TranscriptionError["category"],
    options?: { status?: number; param?: string },
  ) {
    super(message)
    this.name = "TranscriptionError"
    this.category = category
    this.status = options?.status
    this.param = options?.param
  }
}

const transcriptionModels: Record<
  TranscriptionTarget["provider"],
  ReadonlyArray<string>
> = {
  Groq: GROQ_TRANSCRIPTION_MODELS,
  Gemini: [GEMINI_TRANSCRIPTION_MODEL],
}

/** Resolve the model and secret together, even across an async file read. */
export function transcriptionTarget(
  requested = "whisper-1",
): TranscriptionTarget {
  const config = getTranscriptionConfig()
  const provider = config.provider === "groq" ? "Groq" : "Gemini"
  const model = requested === "whisper-1" ? config.model : requested
  if (!transcriptionModels[provider].includes(model)) {
    if (requested === "whisper-1")
      throw new TranscriptionError(
        "The configured transcription model is not supported.",
        "configuration",
        { param: "groqModel" },
      )
    throw new TranscriptionError(
      `The requested model is not supported by ${provider}.`,
      "input",
      { param: "model" },
    )
  }
  if (!config.apiKey)
    throw new TranscriptionError(
      `${provider} API key is not configured`,
      "configuration",
    )
  return { provider, model, apiKey: config.apiKey }
}

function recordCall(
  target: TranscriptionTarget,
  outcome: UpstreamOutcome,
): void {
  const { model, provider } = target
  const source = getRoutingTelemetryRequestState()?.sourceProtocol ?? "Voice"
  updateRoutingTelemetryRequestState({ destination: provider, model, provider })
  recordUpstreamCall({
    model,
    outcome,
    provider,
    reason: "initial",
    route: `${source} -> ${provider}`,
  })
}

/** Include response conversion in the attempt: malformed timestamps are not a success. */
export async function postTranscription<T>(
  target: TranscriptionTarget,
  request: { body: FormData | string; signal?: AbortSignal },
  consume: (response: Response) => Promise<T>,
): Promise<T> {
  const { apiKey, model, provider } = target
  const gemini = provider === "Gemini"
  const url =
    gemini ?
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`
    : "https://api.groq.com/openai/v1/audio/transcriptions"
  let outcome: UpstreamOutcome = "transport_error"
  try {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers:
        gemini ?
          { "x-goog-api-key": apiKey, "content-type": "application/json" }
        : { Authorization: `Bearer ${apiKey}` },
      ...request,
    })
    outcome =
      response.status >= 400 && response.status < 500 ?
        "client_error"
      : "server_error"
    const result = await consume(response)
    request.signal?.throwIfAborted()
    if (response.ok && (!(result instanceof Response) || result.ok))
      outcome = "success"
    return result
  } catch (error) {
    if (request.signal?.aborted || isAbortLikeError(error)) {
      outcome = "aborted"
      throw new DOMException("Transcription aborted", "AbortError")
    }
    if (error instanceof TranscriptionError) throw error
    if (outcome === "transport_error")
      throw new TranscriptionError(
        "Transcription failed",
        "request_or_response",
      )
    throw new TranscriptionError(
      "Invalid transcription response.",
      "upstream",
      {
        status: 502,
      },
    )
  } finally {
    recordCall(target, outcome)
  }
}

function isSegment(value: unknown): value is TranscriptionSegment {
  return (
    typeof value === "object"
    && value !== null
    && "start" in value
    && typeof value.start === "number"
    && Number.isFinite(value.start)
    && "end" in value
    && typeof value.end === "number"
    && Number.isFinite(value.end)
    && "text" in value
    && typeof value.text === "string"
  )
}

function groqForm(
  audio: Uint8Array | File,
  model: string,
  options: TranscribeOptions,
): FormData {
  const form = new FormData()
  if (audio instanceof Uint8Array)
    form.append("file", new Blob([audio], { type: "audio/wav" }), "audio.wav")
  else form.append("file", audio)
  form.append("model", model)
  form.append(
    "response_format",
    options.segmentTimestamps ? "verbose_json" : "json",
  )
  if (options.segmentTimestamps)
    form.append("timestamp_granularities[]", "segment")
  if (options.language && options.language !== "auto")
    form.append("language", options.language.split("-", 1)[0])
  return form
}

async function geminiRequest(
  audio: Uint8Array | File,
  options: TranscribeOptions,
) {
  const wav = audio instanceof Uint8Array
  const mimeType = wav ? "audio/wav" : geminiMimeType(audio)
  if (!mimeType)
    throw new TranscriptionError("Unsupported Gemini audio format.", "input", {
      param: "file",
    })
  if (options.verbose && mimeType !== "audio/wav")
    throw new TranscriptionError(
      "Gemini verbose_json requires a PCM WAV file.",
      "input",
      { param: "response_format" },
    )
  // Inline requests are limited to 100 MB, including base64 and JSON framing.
  const size = wav ? audio.byteLength : audio.size
  if (4 * Math.ceil(size / 3) + 1024 > 100_000_000)
    throw new TranscriptionError(
      "Audio exceeds the Gemini inline limit.",
      "input",
      { param: "file" },
    )
  const bytes = wav ? audio : new Uint8Array(await audio.arrayBuffer())
  options.signal?.throwIfAborted()
  const duration = options.verbose ? pcmWavDuration(bytes) : undefined
  if (options.verbose && duration === undefined)
    throw new TranscriptionError(
      "Cannot determine the PCM WAV duration required for verbose_json.",
      "input",
      { param: "response_format" },
    )
  const body = geminiBody(bytes, mimeType, {
    language: options.language,
    segmentTimestamps: Boolean(options.segmentTimestamps),
  })
  if (!body)
    throw new TranscriptionError("Invalid Gemini language hint.", "input", {
      param: "language",
    })
  return { body, duration }
}

function geminiResult(
  data: unknown,
  options: TranscribeOptions,
  duration: number | undefined,
) {
  const result = parseGeminiTranscript(data, Boolean(options.segmentTimestamps))
  if (!result) return
  if (options.segmentTimestamps === "required" && !result.segments)
    throw new TranscriptionError(
      "The transcription provider returned no usable timestamps.",
      "upstream",
      { status: 502, param: "response_format" },
    )
  if (duration !== undefined) {
    result.duration = duration
    if (options.language !== "auto") result.language ??= options.language
    if (!result.language)
      throw new TranscriptionError(
        "Gemini returned no language for verbose_json. Supply a language hint.",
        "upstream",
        { status: 502, param: "response_format" },
      )
  }
  return result
}

export async function transcribe(
  audio: Uint8Array | File,
  options: TranscribeOptions = {},
): Promise<TranscriptionResult> {
  const target = options.target ?? transcriptionTarget()
  const { signal, segmentTimestamps } = options
  signal?.throwIfAborted()
  const gemini =
    target.provider === "Gemini" ?
      await geminiRequest(audio, options)
    : undefined
  const body = gemini?.body ?? groqForm(audio, target.model, options)
  return postTranscription(target, { body, signal }, async (response) => {
    if (!response.ok) {
      await response.body?.cancel()
      throw new TranscriptionError(
        `${target.provider} transcription failed (HTTP ${response.status}).`,
        "upstream",
        { status: response.status },
      )
    }
    const data = (await response.json()) as {
      text?: string
      segments?: unknown
    } | null
    if (gemini) {
      const result = geminiResult(data, options, gemini.duration)
      if (result) return result
    } else if (typeof data?.text === "string") {
      return {
        text: data.text.trim(),
        ...(segmentTimestamps
          && Array.isArray(data.segments)
          && data.segments.every((segment: unknown) => isSegment(segment)) && {
            segments: data.segments,
          }),
      }
    }
    throw new TranscriptionError(
      "Invalid transcription response.",
      "upstream",
      {
        status: 502,
      },
    )
  })
}
