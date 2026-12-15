import type { TranscriptionResult, TranscriptionSegment } from "./transcription"

const AUDIO_TYPES: Record<string, string> = {
  wav: "wav",
  wave: "wav",
  "vnd.wave": "wav",
  mp3: "mp3",
  aif: "aiff",
  aiff: "aiff",
  aac: "aac",
  ogg: "ogg",
  flac: "flac",
  mpeg: "mpeg",
  mpga: "mpeg",
  m4a: "m4a",
  mp4: "m4a",
  l16: "l16",
  opus: "opus",
  webm: "webm",
}

export function geminiMimeType(file: File): string | undefined {
  const [type, ...parameters] = file.type.toLowerCase().split(";")
  if (type === "audio/l16") {
    const rate = parameters.find((value) => /^\s*rate=\d+$/.test(value))
    return rate ? `audio/l16;${rate.trim()}` : type
  }
  const subtype =
    type.startsWith("audio/") ? type.slice(6).replace(/^x-/, "") : ""
  const extension = file.name.split(".").at(-1)?.toLowerCase() ?? ""
  const format = Object.hasOwn(AUDIO_TYPES, subtype) ? subtype : extension
  if (Object.hasOwn(AUDIO_TYPES, format)) return `audio/${AUDIO_TYPES[format]}`
}

// Whisper clients normally send ISO 639-1; preserve a supplied locale (notably
// en-IN vs en-US) and expand bare language codes to regional BCP-47 hints.
function languageCode(language?: string): string | undefined {
  if (!language || !/^[a-z]{2,3}(?:-[a-z\d]{2,8}){0,3}$/i.test(language)) return
  try {
    const locale = new Intl.Locale(language)
    if (locale.region || language.length === 3) return language
    const region = locale.maximize().region
    if (region) return `${locale.baseName}-${region}`
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
  }
}

export function geminiBody(
  bytes: Uint8Array,
  mimeType: string,
  options: { language?: string; segmentTimestamps?: boolean },
): string | undefined {
  const code = languageCode(options.language)
  if (options.language !== undefined && options.language !== "auto" && !code)
    return
  const data = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).toString("base64")
  return JSON.stringify({
    contents: [{ parts: [{ inlineData: { mimeType, data } }] }],
    generationConfig: {
      audioTranscriptionConfig: {
        languageCodes: code ? [code] : undefined,
        wordTimestamp: options.segmentTimestamps || undefined,
      },
    },
  })
}

interface GeminiPart {
  text?: string
  audioTranscription?: {
    text?: string
    languageCode?: string
    words?: Array<{
      word: string
      startOffset: string
      endOffset: string
    } | null>
  }
}

interface GeminiResponse {
  candidates?: Array<{
    finishReason?: string
    content?: { parts?: Array<GeminiPart | null> }
  }>
}

function seconds(offset: string): number {
  return typeof offset === "string" && /^\d+(?:\.\d{1,9})?s$/.test(offset) ?
      Number(offset.slice(0, -1))
    : Number.NaN
}

// Word annotations can omit capitalization or punctuation. Retain both in
// the timed text, but reject a partial alignment rather than dropping speech.
function wordEnd(turn: string, start: number, word: string): number {
  let offset = start
  while (offset < turn.length && /[\s\p{P}]/u.test(turn[offset])) {
    if (turn.startsWith(word, offset)) return offset + word.length
    offset++
  }
  const end = offset + word.length
  return (
      turn.startsWith(word, offset)
        || turn.slice(offset, end).toLowerCase() === word.toLowerCase()
    ) ?
      end
    : -1
}

function validWordTiming(start: number, end: number, previousEnd: number) {
  return (
    Number.isFinite(start)
    && Number.isFinite(end)
    && start >= previousEnd
    && end >= start
  )
}

// Synchronous Gemini provides word timings, not utterance offsets. Never
// invent timings for a missing word or partially timed code-switched turn.
function appendWords(
  segments: Array<TranscriptionSegment>,
  part: GeminiPart,
  turn: string,
): boolean {
  const words = part.audioTranscription?.words
  if (!Array.isArray(words)) return false
  let offset = 0
  let previous: TranscriptionSegment | undefined
  for (const entry of words) {
    if (typeof entry?.word !== "string") return false
    const word = entry.word.trim()
    if (!word) return false
    const start = seconds(entry.startOffset)
    const end = seconds(entry.endOffset)
    if (!validWordTiming(start, end, segments.at(-1)?.end ?? 0)) return false
    const next = wordEnd(turn, offset, word)
    if (next < 0) return false
    const from = previous ? next - word.length : 0
    if (previous) previous.text += turn.slice(offset, from).trim()
    previous = { start, end, text: turn.slice(from, next) }
    segments.push(previous)
    offset = next
  }
  const trailing = turn.slice(offset)
  if (!previous || /[^\s\p{P}]/u.test(trailing)) return false
  previous.text += trailing
  return true
}

function completedParts(data: unknown) {
  const candidate = (data as GeminiResponse | null)?.candidates?.[0]
  if (!candidate) return
  const { finishReason, content } = candidate
  if (finishReason !== undefined && finishReason !== "STOP") return
  const parts = content?.parts
  if (finishReason === "STOP" && parts === undefined) return []
  if (Array.isArray(parts) && (parts.length > 0 || finishReason === "STOP"))
    return parts
}

export function parseGeminiTranscript(
  data: unknown,
  timestamps: boolean,
): TranscriptionResult | undefined {
  const parts = completedParts(data)
  if (!parts) return

  const turns: Array<string> = []
  let language: string | undefined
  let segments: Array<TranscriptionSegment> | undefined =
    timestamps ? [] : undefined
  for (const part of parts) {
    // Both fields can contain the same transcript. Join distinct turns only.
    if (!part) return
    const text = part.audioTranscription?.text ?? part.text
    if (typeof text !== "string") return
    const code = part.audioTranscription?.languageCode
    if (typeof code === "string" && code.trim()) language ??= code.trim()
    const turn = text.trim()
    if (!turn) continue
    turns.push(turn)
    if (segments && !appendWords(segments, part, turn)) segments = undefined
  }
  return { text: turns.join(" "), segments, language }
}
