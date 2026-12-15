export const TRANSCRIPTION_PROVIDERS = ["groq", "gemini"] as const
export type TranscriptionProvider = (typeof TRANSCRIPTION_PROVIDERS)[number]

export const GROQ_TRANSCRIPTION_MODELS = [
  "whisper-large-v3-turbo",
  "whisper-large-v3",
] as const
export const GEMINI_TRANSCRIPTION_MODEL = "gemini-transcribe-1"
