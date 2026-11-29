import type { Database } from "bun:sqlite"

import consola from "consola"
import { randomUUID } from "node:crypto"

import type { ModelFallbackDebugInfo } from "~/lib/model-fallback"

import {
  cacheDatabase,
  defineCacheTable,
  noteCacheWrite,
  packJson,
  packText,
  tryCacheWrite,
  unpackText,
} from "~/lib/cache-database"
import { rawDebugCapture, type CapturedBody } from "~/lib/debug-capture"
import {
  clearClientFallbackObservations,
  recordClientFallbackRefusal,
  releaseClientFallbackCapture,
} from "~/lib/llm-debug-client-fallback"
import {
  nativeMessagesFallbackEvidence,
  startLlmDebugFallbackCapture,
  type LlmDebugFallbackObservation,
} from "~/lib/llm-debug-fallback"
import { hasFailedLlmDebugResponse } from "~/lib/llm-debug-outcome"
import { decodeStoredEntry, decodeStoredSummary } from "~/lib/llm-debug-stored"

import {
  readDescriptorSnapshotValue,
  readNativeDomExceptionField,
  readNativeErrorMessage,
  snapshotDescriptorChain,
  type DescriptorChainSnapshot,
} from "./descriptor-chain"

export const LLM_DEBUG_HISTORY_WINDOW_MS = 10 * 60 * 1000
const LLM_DEBUG_FAILURE_HISTORY_WINDOW_MS = 60 * 60 * 1000

type HeaderRecord = Record<string, string>

export interface LlmDebugLogError {
  /** Transport error code (e.g. Bun's `ECONNRESET`), when the runtime sets one. */
  code?: number | string
  errno?: number
  message: string
  name: string
  /** Runtime diagnostic path, when the thrown error exposes one. */
  path?: string
  stack?: string
}

export interface LlmDebugLogRequest extends CapturedBody {
  headers: HeaderRecord
  method: string
  path: string
  url: string
}

export interface LlmDebugLogResponse extends CapturedBody {
  bodyReadError?: LlmDebugLogError
  headers: HeaderRecord
  status: number
  statusText: string
}

export interface LlmDebugLogEntry {
  fallback?: ModelFallbackDebugInfo
  fallbackObservations?: Array<LlmDebugFallbackObservation>
  upstream?:
    | { kind: "custom"; providerId: string }
    | { kind: "copilot"; accountId?: number }
  durationMs?: number
  endedAt?: string
  error?: LlmDebugLogError
  id: string
  model?: string
  request: LlmDebugLogRequest
  requestId?: string
  response?: LlmDebugLogResponse
  startedAt: string
  startedAtMs: number
  replayable: boolean
  updatedAt: number
  status: "pending" | "complete" | "error" | "aborted" | "interrupted"
  stream?: boolean
}

export interface LlmDebugLogSummary {
  fallback?: ModelFallbackDebugInfo
  fallbackObservations?: Array<LlmDebugFallbackObservation>
  durationMs?: number
  endedAt?: string
  errorMessage?: string
  id: string
  method: string
  model?: string
  path: string
  requestBodyBytes: number
  requestId?: string
  requestPreview: string
  responseBodyBytes?: number
  responseContentType?: string
  responsePreview?: string
  responseStatus?: number
  responseStatusText?: string
  startedAt: string
  replayable: boolean
  status: LlmDebugLogEntry["status"]
  stream?: boolean
}

export interface LlmDebugLogListResponse {
  count: number
  entries: Array<LlmDebugLogSummary>
  generatedAt: string
  cursor: string | null
}

interface AbortLlmDebugLogOptions {
  endedAtMs?: number
  error: unknown
  response?: Omit<LlmDebugLogResponse, "bodyBytes">
}

interface StartLlmDebugLogInput {
  fallback?: ModelFallbackDebugInfo
  upstream?: LlmDebugLogEntry["upstream"]
  method: string
  path: string
  requestBody: string | null
  requestCapture?: CapturedBody
  requestHeaders: HeaderRecord
  requestId?: string
  startedAtMs?: number
  url: string
}

interface StoredCapture {
  entry: Uint8Array
  requestBody: Uint8Array | null
  responseBody: Uint8Array | null
}

const TABLE = "llm_debug_captures"

const INTERRUPTED_ERROR: LlmDebugLogError = {
  message: "The gateway stopped before this request finished.",
  name: "Error",
}

/** Pending rows converted per transaction when a database opens. */
const INTERRUPT_BATCH = 100
/** Expired rows deleted per statement. */
const EXPIRY_BATCH = 1000

interface PendingRow {
  row: number
  id: string
  entry: Uint8Array
  summary: Uint8Array
}

/**
 * Abort controllers of pending captures, the only in-process state. Entries,
 * summaries and bodies live compressed in the cache database, which is never
 * part of the main database, telemetry or backups.
 */
const liveCaptures = new Map<string, AbortController>()

defineCacheTable({
  name: TABLE,
  schema: [
    `CREATE TABLE ${TABLE} (id TEXT PRIMARY KEY, started_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, status TEXT NOT NULL, entry BLOB NOT NULL, summary BLOB NOT NULL, request_body BLOB, response_body BLOB)`,
    `CREATE INDEX ${TABLE}_order ON ${TABLE} (started_at_ms DESC, id DESC)`,
    `CREATE INDEX ${TABLE}_expiry ON ${TABLE} (expires_at_ms)`,
    `CREATE INDEX ${TABLE}_pending ON ${TABLE} (status) WHERE status = 'pending'`,
  ],
  idColumn: "id",
  ageColumn: "started_at_ms",
  expiresColumn: "expires_at_ms",
  onOpen: interruptPendingCaptures,
  onRemoved: releaseCaptures,
})

/** Successful captures stay 10 minutes from request start, all others 1 hour. */
function captureExpiry(
  startedAtMs: number,
  status: LlmDebugLogEntry["status"],
): number {
  return (
    startedAtMs
    + (status === "complete" ?
      LLM_DEBUG_HISTORY_WINDOW_MS
    : LLM_DEBUG_FAILURE_HISTORY_WINDOW_MS)
  )
}

/** Stops the readers of removed captures and forgets their retry correlation. */
function releaseCaptures(ids: ReadonlyArray<string>): void {
  for (const id of ids) {
    releaseClientFallbackCapture(id)
    const controller = liveCaptures.get(id)
    liveCaptures.delete(id)
    controller?.abort()
  }
}

/**
 * Deletes expired captures before new traffic is correlated with them, so a
 * client retry never links to a capture past its deadline between sweeps.
 * Batched, so a large backlog after a restart is never loaded at once.
 */
function removeExpiredCaptures(database: Database, now: number): void {
  const remove = database.query(
    `DELETE FROM ${TABLE} WHERE rowid IN (SELECT rowid FROM ${TABLE} WHERE expires_at_ms <= ? LIMIT ?) RETURNING id`,
  )
  while (true) {
    const rows = remove.all(now, EXPIRY_BATCH) as Array<{ id: string }>
    releaseCaptures(rows.map((row) => row.id))
    if (rows.length < EXPIRY_BATCH) return
  }
}

/**
 * Decodes a stored capture. A damaged one is deleted, so it can fail neither
 * a dashboard read nor startup again.
 */
function decodeCapture<T>(
  database: Database,
  id: string,
  decode: () => T,
): T | undefined {
  try {
    return decode()
  } catch (error) {
    consola.warn(
      `[cache] Dropping damaged LLM debug capture ${id}: ${error instanceof Error ? error.message : String(error)}`,
    )
    try {
      database.query(`DELETE FROM ${TABLE} WHERE id = ?`).run(id)
    } catch (deleteError) {
      consola.warn(
        `[cache] Could not drop damaged LLM debug capture ${id}: ${deleteError instanceof Error ? deleteError.message : String(deleteError)}`,
      )
    }
    releaseCaptures([id])
    return undefined
  }
}

/** Captures still pending in an opened database were cut off by a restart. */
function interruptPendingCaptures(database: Database): void {
  // Readers recording into a replaced database have nothing left to finish.
  releaseCaptures([...liveCaptures.keys()])
  const now = Date.now()
  // Expired captures are deleted, never decoded.
  removeExpiredCaptures(database, now)
  const select = database.query(
    `SELECT rowid AS row, id, entry, summary FROM ${TABLE} WHERE status = 'pending' AND rowid > ? ORDER BY rowid LIMIT ?`,
  )
  const update = database.query(
    `UPDATE ${TABLE} SET status = 'interrupted', entry = ?, summary = ? WHERE rowid = ?`,
  )
  const convert = database.transaction((rows: Array<PendingRow>) => {
    for (const row of rows) {
      const decoded = decodeCapture(database, row.id, () => ({
        entry: decodeStoredEntry(row.entry),
        summary: decodeStoredSummary(row.summary),
      }))
      if (!decoded) continue
      const { entry, summary } = decoded
      entry.status = "interrupted"
      entry.error = { ...INTERRUPTED_ERROR }
      entry.updatedAt = now
      update.run(
        packJson(entry),
        packJson({
          ...summary,
          errorMessage: INTERRUPTED_ERROR.message,
          status: "interrupted",
        }),
        row.row,
      )
    }
  })
  let after = 0
  while (true) {
    const rows = select.all(after, INTERRUPT_BATCH) as Array<PendingRow>
    if (rows.length === 0) return
    convert(rows)
    after = rows.at(-1)?.row ?? after
  }
}

/** Capture readers stop on clear, expiry, eviction, restart, or completion. */
export function getLlmDebugCaptureSignal(id: string): AbortSignal {
  return liveCaptures.get(id)?.signal ?? AbortSignal.abort()
}

/** Entry metadata without bodies, which are stored in their own columns. */
function packEntry(entry: LlmDebugLogEntry): Uint8Array {
  return packJson({
    ...entry,
    request: { ...entry.request, body: null },
    ...(entry.response ? { response: { ...entry.response, body: null } } : {}),
  })
}

function compactWhitespace(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function isUnknownArray(value: unknown): value is Array<unknown> {
  return Array.isArray(value)
}

function stringFromContentPart(part: unknown): string {
  if (!isRecord(part)) return ""
  if (typeof part.text === "string") return part.text
  if (part.type === "image_url" || part.type === "input_image") return "[image]"
  if (typeof part.image_url === "string") return "[image]"
  if (isRecord(part.image_url)) return "[image]"
  return ""
}

function stringifyContent(value: unknown): string {
  if (typeof value === "string") return value
  if (isUnknownArray(value)) {
    const text = value
      .map((part) => stringFromContentPart(part))
      .filter(Boolean)
      .join(" ")
    if (text) return text
  }
  if (value === null || value === undefined) return ""
  return JSON.stringify(value)
}

function previewFromMessages(messages: unknown): string | undefined {
  if (!isUnknownArray(messages)) return undefined

  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (isRecord(message) && "content" in message) {
      return stringifyContent(message.content)
    }
  }

  return undefined
}

function previewFromInput(input: unknown): string | undefined {
  if (typeof input === "string") return input
  if (!isUnknownArray(input)) return undefined

  for (let index = input.length - 1; index >= 0; index--) {
    const item = input[index]
    if (isRecord(item) && ("content" in item || "output" in item)) {
      return stringifyContent(item.content ?? item.output)
    }
  }

  return undefined
}

function previewFromJsonBody(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as unknown
    if (!isRecord(parsed)) return undefined

    return (
      previewFromMessages(parsed.messages)
      ?? previewFromInput(parsed.input)
      ?? (typeof parsed.prompt === "string" ? parsed.prompt : undefined)
    )
  } catch {
    return undefined
  }
}

function inferModel(body: string | null): string | undefined {
  if (!body) return undefined
  try {
    const parsed = JSON.parse(body) as unknown
    return isRecord(parsed) && typeof parsed.model === "string" ?
        parsed.model
      : undefined
  } catch {
    return undefined
  }
}

function inferStream(body: string | null): boolean | undefined {
  if (!body) return undefined
  try {
    const parsed = JSON.parse(body) as unknown
    return isRecord(parsed) && typeof parsed.stream === "boolean" ?
        parsed.stream
      : undefined
  } catch {
    return undefined
  }
}

function buildRequestPreview(body: string | null): string {
  if (!body) return ""
  const jsonPreview = previewFromJsonBody(body)
  return compactWhitespace(jsonPreview ?? body)
}

function buildResponsePreview(body: string | null): string | undefined {
  if (!body) return undefined
  return compactWhitespace(body)
}

const DEBUG_ERROR_DESCRIPTOR_KEYS = new Set([
  "cause",
  "code",
  "errno",
  "message",
  "name",
  "path",
  "stack",
])
const DEBUG_ERROR_DESCRIPTOR_DEPTH = 5

/**
 * Read a runtime-attached diagnostic field, falling back to the cause. Wrapped
 * errors (`new Error(msg, { cause: bunError })`) carry these on the cause only.
 */
function readErrorField(
  snapshot: DescriptorChainSnapshot,
  key: string,
): unknown {
  const own = readDescriptorSnapshotValue(snapshot, key)
  if (own !== undefined) return own

  const cause = readDescriptorSnapshotValue(snapshot, "cause")
  const causeSnapshot = snapshotDescriptorChain(cause, {
    keys: DEBUG_ERROR_DESCRIPTOR_KEYS,
    maxDepth: DEBUG_ERROR_DESCRIPTOR_DEPTH,
  })
  if (key === "code") {
    return (
      readNativeDomExceptionField(causeSnapshot, "code")
      ?? readDescriptorSnapshotValue(causeSnapshot, key)
    )
  }
  return readDescriptorSnapshotValue(causeSnapshot, key)
}

function readDebugErrorString(
  snapshot: DescriptorChainSnapshot,
  key: string,
): string | undefined {
  let nativeValue: unknown
  if (key === "message") {
    nativeValue =
      readNativeDomExceptionField(snapshot, key)
      ?? readNativeErrorMessage(snapshot)
  } else if (key === "name") {
    nativeValue = readNativeDomExceptionField(snapshot, key)
  }
  const value = nativeValue ?? readDescriptorSnapshotValue(snapshot, key)
  return typeof value === "string" ? value : undefined
}

function readDebugErrorName(snapshot: DescriptorChainSnapshot): string {
  return readDebugErrorString(snapshot, "name") ?? snapshot.errorKind ?? "Error"
}

function readDebugErrorMessage(snapshot: DescriptorChainSnapshot): string {
  return readDebugErrorString(snapshot, "message") ?? "Unknown thrown value"
}

function normalizeDescriptorError(
  snapshot: DescriptorChainSnapshot,
): LlmDebugLogError {
  const nativeCode = readNativeDomExceptionField(snapshot, "code")
  const codeValue = nativeCode ?? readErrorField(snapshot, "code")
  const code =
    typeof codeValue === "string" || typeof codeValue === "number" ?
      codeValue
    : undefined
  const errnoValue = readErrorField(snapshot, "errno")
  const path = readErrorPath(readErrorField(snapshot, "path"))
  const stack = readDebugErrorString(snapshot, "stack")

  return {
    message: readDebugErrorMessage(snapshot),
    name: readDebugErrorName(snapshot),
    ...(stack ? { stack } : {}),
    ...(code === undefined ? {} : { code }),
    ...(typeof errnoValue === "number" ? { errno: errnoValue } : {}),
    ...(path === undefined ? {} : { path }),
  }
}

function readErrorPath(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function normalizeError(error: unknown): LlmDebugLogError {
  const snapshot = snapshotDescriptorChain(error, {
    keys: DEBUG_ERROR_DESCRIPTOR_KEYS,
    maxDepth: DEBUG_ERROR_DESCRIPTOR_DEPTH,
  })
  if (snapshot && typeof error === "object" && error !== null) {
    return normalizeDescriptorError(snapshot)
  }

  return {
    message:
      (
        typeof error === "string"
        || typeof error === "number"
        || typeof error === "boolean"
        || typeof error === "bigint"
      ) ?
        String(error)
      : "Unknown thrown value",
    name: "Error",
  }
}

/** Normalize an arbitrary throwable into the stored debug-log error shape. */
export function toLlmDebugLogError(error: unknown): LlmDebugLogError {
  return normalizeError(error)
}

function toSummary(
  entry: LlmDebugLogEntry,
  requestPreview: string,
): LlmDebugLogSummary {
  const responseContentType = findHeader(
    entry.response?.headers,
    "content-type",
  )
  return {
    ...(entry.fallback ? { fallback: { ...entry.fallback } } : {}),
    ...(entry.fallbackObservations ?
      { fallbackObservations: structuredClone(entry.fallbackObservations) }
    : {}),
    durationMs: entry.durationMs,
    endedAt: entry.endedAt,
    errorMessage:
      entry.error?.message ?? entry.response?.bodyReadError?.message,
    id: entry.id,
    method: entry.request.method,
    model: entry.model,
    path: entry.request.path,
    requestBodyBytes: entry.request.bodyBytes,
    requestId: entry.requestId,
    requestPreview,
    responseBodyBytes: entry.response?.bodyBytes,
    responseContentType,
    responsePreview: buildResponsePreview(entry.response?.body ?? null),
    responseStatus: entry.response?.status,
    responseStatusText: entry.response?.statusText,
    startedAt: entry.startedAt,
    replayable: entry.replayable,
    status: entry.status,
    stream: entry.stream,
  }
}

function findHeader(
  headers: HeaderRecord | undefined,
  expectedName: string,
): string | undefined {
  if (!headers) return undefined
  const expected = expectedName.toLowerCase()
  const match = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === expected,
  )
  return match?.[1]
}

export function startLlmDebugLog(input: StartLlmDebugLogInput): string {
  const id = randomUUID()
  const startedAtMs = input.startedAtMs ?? Date.now()
  // Expired captures must not be correlated with this request's retry evidence.
  tryCacheWrite("remove expired LLM debug captures", (database) => {
    removeExpiredCaptures(database, Date.now())
  })
  const body = rawDebugCapture({
    ...input.requestCapture,
    body: input.requestBody,
  })
  const model = inferModel(body.body)
  const fallbackObservations = startLlmDebugFallbackCapture({
    id,
    path: input.path,
    body: body.body,
    model,
    url: input.url,
    upstream: input.upstream,
  })
  const entry: LlmDebugLogEntry = {
    id,
    ...(input.fallback ? { fallback: { ...input.fallback } } : {}),
    ...(fallbackObservations.length > 0 ? { fallbackObservations } : {}),
    ...(input.upstream ? { upstream: { ...input.upstream } } : {}),
    model,
    request: {
      ...body,
      headers: { ...input.requestHeaders },
      method: input.method,
      path: input.path,
      url: input.url,
    },
    requestId: input.requestId,
    startedAt: new Date(startedAtMs).toISOString(),
    startedAtMs,
    updatedAt: startedAtMs,
    status: "pending",
    replayable: body.body !== null && !incompleteBody(body),
    stream: inferStream(body.body),
  }
  const stored = tryCacheWrite("record an LLM debug capture", (database) => {
    const metadata = packEntry(entry)
    const summary = packJson(toSummary(entry, buildRequestPreview(body.body)))
    const requestBody = body.body === null ? null : packText(body.body)
    database
      .query(
        `INSERT INTO ${TABLE} (id, started_at_ms, expires_at_ms, status, entry, summary, request_body) VALUES (?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        id,
        startedAtMs,
        captureExpiry(startedAtMs, "pending"),
        metadata,
        summary,
        requestBody,
      )
    return metadata.byteLength + summary.byteLength + (requestBody?.length ?? 0)
  })
  if (stored === undefined) {
    releaseClientFallbackCapture(id)
    return id
  }
  liveCaptures.set(id, new AbortController())
  noteCacheWrite(stored)
  return id
}

/**
 * Moves a pending capture to its terminal state. A capture already settled,
 * cleared, expired or evicted stays as it is: late results never resurrect it.
 */
function settleCapture<T>(
  id: string,
  endedAtMs: number,
  update: (entry: LlmDebugLogEntry) => T,
): T | undefined {
  const controller = liveCaptures.get(id)
  liveCaptures.delete(id)
  // An abort listener may clear the store synchronously; the read below sees it.
  controller?.abort()
  return tryCacheWrite("record an LLM debug capture", (database) => {
    const now = Date.now()
    const row = database
      .query(
        `SELECT entry, summary FROM ${TABLE} WHERE id = ? AND status = 'pending' AND expires_at_ms > ?`,
      )
      .get(id, now) as { entry: Uint8Array; summary: Uint8Array } | null
    if (!row) return undefined
    const decoded = decodeCapture(database, id, () => ({
      entry: decodeStoredEntry(row.entry),
      summary: decodeStoredSummary(row.summary),
    }))
    if (!decoded) return undefined
    const { entry } = decoded
    const { requestPreview } = decoded.summary
    entry.endedAt = new Date(endedAtMs).toISOString()
    entry.durationMs = endedAtMs - entry.startedAtMs
    entry.updatedAt = endedAtMs
    const result = update(entry)
    const metadata = packEntry(entry)
    const summary = packJson(toSummary(entry, requestPreview))
    const responseBody = entry.response?.body
    const packedResponse =
      responseBody === null || responseBody === undefined ?
        null
      : packText(responseBody)
    database
      .query(
        `UPDATE ${TABLE} SET status = ?, expires_at_ms = ?, entry = ?, summary = ?, response_body = ? WHERE id = ? AND status = 'pending'`,
      )
      .run(
        entry.status,
        captureExpiry(entry.startedAtMs, entry.status),
        metadata,
        summary,
        packedResponse,
        id,
      )
    // A request that succeeds after its 10-minute window is already expired.
    removeExpiredCaptures(database, now)
    noteCacheWrite(
      metadata.byteLength + summary.byteLength + (packedResponse?.length ?? 0),
    )
    return result
  })
}

function captureResponse(
  response: Omit<LlmDebugLogResponse, "bodyBytes"> & { bodyBytes?: number },
  entry: LlmDebugLogEntry,
): LlmDebugLogResponse {
  const body = rawDebugCapture(response)
  if (incompleteBody(body) || response.bodyReadError) entry.replayable = false
  return {
    ...body,
    ...(response.bodyReadError ?
      { bodyReadError: normalizeError(response.bodyReadError) }
    : {}),
    headers: { ...response.headers },
    status: response.status,
    statusText: response.statusText,
  }
}

function incompleteBody(body: CapturedBody): boolean {
  return Boolean(
    body.truncated || body.omittedReason || body.bodyBytesComplete === false,
  )
}

function failedCapture(
  entry: LlmDebugLogEntry,
  response: LlmDebugLogResponse,
): boolean {
  return Boolean(
    response.bodyReadError
      || incompleteBody(entry.request)
      || incompleteBody(response)
      || response.status < 200
      || response.status >= 300
      || hasFailedLlmDebugResponse({
        body: response.body,
        contentType: findHeader(response.headers, "content-type"),
      }),
  )
}

export function finishLlmDebugLog(
  id: string,
  response: Omit<LlmDebugLogResponse, "bodyBytes"> & { bodyBytes?: number },
  endedAtMs = Date.now(),
): void {
  const refused = settleCapture(id, endedAtMs, (entry) => {
    entry.response = captureResponse(response, entry)
    entry.status = failedCapture(entry, entry.response) ? "error" : "complete"
    if (entry.request.path !== "/v1/messages" || response.status !== 200)
      return false
    const evidence = nativeMessagesFallbackEvidence({
      body: entry.response.body,
      contentType: findHeader(response.headers, "content-type") ?? "",
    })
    if (evidence.observations.length > 0) {
      entry.fallbackObservations = [
        ...(entry.fallbackObservations ?? []),
        ...evidence.observations,
      ]
    }
    return (
      evidence.refused
      && evidence.observations.length === 0
      && entry.status === "complete"
    )
  })
  if (refused) recordClientFallbackRefusal(id, endedAtMs)
}

export function failLlmDebugLog(
  id: string,
  error: unknown,
  endedAtMs = Date.now(),
): void {
  settleCapture(id, endedAtMs, (entry) => {
    entry.error = normalizeError(error)
    entry.status = "error"
  })
}

export function abortLlmDebugLog(
  id: string,
  options: AbortLlmDebugLogOptions,
): void {
  settleCapture(id, options.endedAtMs ?? Date.now(), (entry) => {
    entry.error = normalizeError(options.error)
    if (options.response)
      entry.response = captureResponse(options.response, entry)
    entry.status = "aborted"
  })
}

export class LlmDebugQueryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "LlmDebugQueryError"
  }
}

function decodeCursor(
  cursor?: string,
): { timestamp: number; id: string } | undefined {
  if (!cursor) return undefined
  try {
    if (cursor.length > 512) throw new Error("Oversized cursor")
    const value: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString(),
    )
    if (
      isRecord(value)
      && typeof value.timestamp === "number"
      && Number.isSafeInteger(value.timestamp)
      && typeof value.id === "string"
      && value.id.length <= 200
    ) {
      return { timestamp: value.timestamp, id: value.id }
    }
  } catch {
    // The opaque cursor never exposes parser errors or payload data.
  }
  throw new LlmDebugQueryError("Invalid debug log cursor")
}

// eslint-disable-next-line @typescript-eslint/require-await -- Preserve the async public API over synchronous cache database reads.
export async function listLlmDebugLogs(
  options: { limit?: number; cursor?: string } = {},
): Promise<LlmDebugLogListResponse> {
  if (options.limit !== undefined && !Number.isFinite(options.limit))
    throw new LlmDebugQueryError("Invalid debug log limit")
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)))
  const cursor = decodeCursor(options.cursor)
  const database = cacheDatabase()
  const after =
    cursor ? "AND (started_at_ms < ? OR (started_at_ms = ? AND id < ?))" : ""
  const rows = database
    .query(
      `SELECT id, started_at_ms AS startedAtMs, summary FROM ${TABLE} WHERE expires_at_ms > ? ${after} ORDER BY started_at_ms DESC, id DESC LIMIT ?`,
    )
    .all(
      Date.now(),
      ...(cursor ? [cursor.timestamp, cursor.timestamp, cursor.id] : []),
      limit + 1,
    ) as Array<{ id: string; startedAtMs: number; summary: Uint8Array }>
  const page = rows.slice(0, limit)
  // A damaged row is dropped; the cursor still follows the rows read.
  const entries = page.flatMap(
    (row) =>
      decodeCapture(database, row.id, () => [decodeStoredSummary(row.summary)])
      ?? [],
  )
  const last = page.at(-1)
  return {
    count: entries.length,
    entries,
    generatedAt: new Date().toISOString(),
    cursor:
      rows.length > limit && last ?
        Buffer.from(
          JSON.stringify({ timestamp: last.startedAtMs, id: last.id }),
        ).toString("base64url")
      : null,
  }
}

// eslint-disable-next-line @typescript-eslint/require-await -- Preserve the async public API over synchronous cache database reads.
export async function getLlmDebugLog(
  id: string,
): Promise<LlmDebugLogEntry | undefined> {
  const database = cacheDatabase()
  const row = database
    .query(
      `SELECT entry, request_body AS requestBody, response_body AS responseBody FROM ${TABLE} WHERE id = ? AND expires_at_ms > ?`,
    )
    .get(id, Date.now()) as StoredCapture | null
  if (!row) return undefined
  return decodeCapture(database, id, () => {
    const entry = decodeStoredEntry(row.entry)
    entry.request.body =
      row.requestBody === null ? null : unpackText(row.requestBody)
    if (entry.response)
      entry.response.body =
        row.responseBody === null ? null : unpackText(row.responseBody)
    return entry
  })
}

// eslint-disable-next-line @typescript-eslint/require-await -- Clear immediately while preserving the awaitable public API.
export async function clearLlmDebugLogs(): Promise<void> {
  cacheDatabase().run(`DELETE FROM ${TABLE}`)
  clearClientFallbackObservations()
  const controllers = [...liveCaptures.values()]
  liveCaptures.clear()
  for (const controller of controllers) controller.abort()
}
