import { Hono, type HonoRequest } from "hono"

import type {
  TranscriptionSegment,
  TranscriptionTarget,
} from "~/routes/voice/transcription"

import { createProxyResponseHeaders } from "~/lib/proxy-http"
import { setRequestContext } from "~/lib/request-logger"
import {
  postTranscription,
  transcribe,
  TranscriptionError,
  transcriptionTarget,
} from "~/routes/voice/transcription"

type ResponseFormat = "json" | "text" | "verbose_json" | "srt" | "vtt"

export const audioTranscriptionRoutes = new Hono()

function invalidRequest(message: string, param: string): Response {
  return Response.json(
    {
      error: {
        code: "invalid_request",
        message,
        param,
        type: "invalid_request_error",
      },
    },
    { status: 400 },
  )
}

function transcriptionFailure(error: TranscriptionError): Response {
  const { category, message, param, status } = error
  if (category === "input") return invalidRequest(message, param ?? "body")
  let code = "upstream_error"
  if (category === "configuration") code = "configuration_error"
  else if (param === "response_format") code = "invalid_upstream_response"
  return Response.json(
    { error: { code, message, param: param ?? null, type: "server_error" } },
    { status: status ?? 500 },
  )
}

function resolveResponseFormat(
  value: Blob | string | null,
): ResponseFormat | null {
  if (value === null) return "json"
  const format = typeof value === "string" ? value.trim() : ""
  switch (format) {
    case "json":
    case "text":
    case "verbose_json":
    case "srt":
    case "vtt": {
      return format
    }
    default: {
      return null
    }
  }
}

function parseSegments(value: unknown): Array<TranscriptionSegment> | null {
  if (!Array.isArray(value)) return null
  const segments: Array<TranscriptionSegment> = []
  for (const segment of value) {
    if (typeof segment !== "object" || segment === null) return null
    const record = segment as Record<string, unknown>
    if (
      typeof record.start !== "number"
      || !Number.isFinite(record.start)
      || typeof record.end !== "number"
      || !Number.isFinite(record.end)
      || typeof record.text !== "string"
    ) {
      return null
    }
    segments.push({
      end: Math.max(record.start, record.end),
      start: Math.max(0, record.start),
      text: record.text.trim(),
    })
  }
  return segments
}

function formatTimestamp(seconds: number, separator: "," | "."): string {
  const totalMilliseconds = Math.max(0, Math.round(seconds * 1000))
  const hours = Math.floor(totalMilliseconds / 3_600_000)
  const minutes = Math.floor((totalMilliseconds % 3_600_000) / 60_000)
  const wholeSeconds = Math.floor((totalMilliseconds % 60_000) / 1000)
  const milliseconds = totalMilliseconds % 1000
  return [hours, minutes, wholeSeconds]
    .map((part) => part.toString().padStart(2, "0"))
    .join(":")
    .concat(separator, milliseconds.toString().padStart(3, "0"))
}

function renderSubtitles(
  segments: Array<TranscriptionSegment>,
  responseFormat: "srt" | "vtt",
): string {
  const separator = responseFormat === "srt" ? "," : "."
  const cues = segments.map((segment, index) => {
    const timing = `${formatTimestamp(segment.start, separator)} --> ${formatTimestamp(segment.end, separator)}`
    return responseFormat === "srt" ?
        `${index + 1}\n${timing}\n${segment.text}`
      : `${timing}\n${segment.text}`
  })
  if (responseFormat === "vtt") {
    return cues.length === 0 ?
        "WEBVTT\n\n"
      : `WEBVTT\n\n${cues.join("\n\n")}\n\n`
  }
  return cues.length === 0 ? "" : `${cues.join("\n\n")}\n\n`
}

async function subtitleResponse(
  response: Response,
  responseFormat: "srt" | "vtt",
): Promise<Response> {
  let data: { segments?: unknown } | null
  try {
    data = (await response.json()) as { segments?: unknown } | null
  } catch {
    return Response.json(
      {
        error: {
          code: "invalid_upstream_response",
          message:
            "The transcription provider returned invalid timestamp data.",
          param: "response_format",
          type: "server_error",
        },
      },
      { status: 502 },
    )
  }
  const segments = parseSegments(data?.segments)
  if (!segments) {
    return Response.json(
      {
        error: {
          code: "invalid_upstream_response",
          message: "The transcription provider returned no usable segments.",
          param: "response_format",
          type: "server_error",
        },
      },
      { status: 502 },
    )
  }
  const headers = createProxyResponseHeaders(response.headers)
  headers.delete("content-length")
  headers.set("content-type", "text/plain; charset=utf-8")
  return new Response(renderSubtitles(segments, responseFormat), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

interface PreparedTranscriptionRequest {
  formData: FormData
  file: File
  requestedModel: string
  responseFormat: ResponseFormat
}

async function prepareTranscriptionRequest(
  request: HonoRequest,
): Promise<PreparedTranscriptionRequest | Response> {
  let formData: FormData
  try {
    formData = await request.formData()
  } catch {
    return invalidRequest(
      "The request body must be multipart/form-data.",
      "body",
    )
  }

  const file = formData.get("file")
  if (!(file instanceof Blob))
    return invalidRequest("Missing required parameter: 'file'.", "file")

  const modelValue = formData.get("model")
  if (typeof modelValue !== "string" || modelValue.trim().length === 0)
    return invalidRequest("Missing required parameter: 'model'.", "model")

  const responseFormat = resolveResponseFormat(formData.get("response_format"))
  if (!responseFormat) {
    return invalidRequest(
      "The requested response_format is not supported by this transcription endpoint.",
      "response_format",
    )
  }
  return { formData, file, requestedModel: modelValue.trim(), responseFormat }
}

async function groqResponse(
  response: Response,
  format: ResponseFormat,
): Promise<Response> {
  if (response.ok && (format === "srt" || format === "vtt"))
    return subtitleResponse(response, format)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: createProxyResponseHeaders(response.headers),
  })
}

function validateGeminiOptions({
  formData,
  responseFormat,
}: PreparedTranscriptionRequest): Response | undefined {
  const timestamps = "timestamp_granularities[]"
  const entries: Iterable<[string, unknown]> = formData.entries()
  for (const [field, value] of entries) {
    if (field === "file" || field === "model" || field === "response_format")
      continue
    if (field === "language" && typeof value === "string") continue
    if (field === "stream" && value === "false") continue
    if (field === timestamps) {
      if (responseFormat === "verbose_json" && value === "word") continue
      return invalidRequest(
        "Gemini supports only word timestamps with response_format=verbose_json.",
        field,
      )
    }
    return invalidRequest("Unsupported Gemini transcription option.", field)
  }
  // OpenAI defaults to Whisper segments, including decoder statistics that
  // Gemini does not provide. Word-only verbose responses need no segments.
  if (responseFormat === "verbose_json" && !formData.has(timestamps))
    return invalidRequest(
      "Gemini cannot return Whisper segments. Set timestamp_granularities[]=word.",
      timestamps,
    )
}

async function geminiResponse(
  request: PreparedTranscriptionRequest,
  target: TranscriptionTarget,
  signal: AbortSignal,
): Promise<Response> {
  const invalid = validateGeminiOptions(request)
  if (invalid) return invalid
  const { file, formData, responseFormat } = request
  const language = formData.get("language")
  const result = await transcribe(file, {
    target,
    language: typeof language === "string" ? language.trim() : undefined,
    verbose: responseFormat === "verbose_json",
    segmentTimestamps:
      responseFormat === "json" || responseFormat === "text" ?
        undefined
      : "required",
    signal,
  })
  const { text, language: detected } = result
  if (responseFormat === "json") return Response.json({ text })
  if (responseFormat === "text")
    return new Response(text, {
      headers: { "content-type": "text/plain; charset=utf-8" },
    })
  const segments = result.segments ?? []
  if (responseFormat === "verbose_json") {
    return Response.json({
      task: "transcribe",
      duration: result.duration,
      language: detected,
      text,
      words: segments.map(({ start, end, text: word }) => ({
        start,
        end,
        word,
      })),
    })
  }
  return new Response(renderSubtitles(segments, responseFormat), {
    headers: { "content-type": "text/plain; charset=utf-8" },
  })
}

audioTranscriptionRoutes.post("/", async (c) => {
  const prepared = await prepareTranscriptionRequest(c.req)
  if (prepared instanceof Response) return prepared
  const { formData, requestedModel, responseFormat } = prepared
  const { signal } = c.req.raw
  try {
    const target = transcriptionTarget(requestedModel)
    const { model, provider } = target
    setRequestContext(c, { model, provider, requestedModel })
    if (provider === "Gemini")
      return await geminiResponse(prepared, target, signal)

    formData.set("model", model)
    if (responseFormat === "srt" || responseFormat === "vtt")
      formData.set("response_format", "verbose_json")
    return await postTranscription(
      target,
      { body: formData, signal },
      (response) => groqResponse(response, responseFormat),
    )
  } catch (error) {
    if (
      signal.aborted
      || (error instanceof Error && error.name === "AbortError")
    )
      return new Response(null, { status: 499 })
    if (error instanceof TranscriptionError) return transcriptionFailure(error)
    throw error
  }
})
