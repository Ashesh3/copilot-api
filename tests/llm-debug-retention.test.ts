import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  cacheDatabase,
  closeCacheDatabase,
  openCacheDatabase,
  packJson,
  packText,
  sweepCacheDatabase,
} from "~/lib/cache-database"
import {
  abortLlmDebugLog,
  clearLlmDebugLogs,
  failLlmDebugLog,
  finishLlmDebugLog,
  getLlmDebugCaptureSignal,
  getLlmDebugLog,
  LLM_DEBUG_HISTORY_WINDOW_MS,
  listLlmDebugLogs,
  startLlmDebugLog,
} from "~/lib/llm-debug-log"

const HOUR_MS = 60 * 60_000
const directories: Array<string> = []

beforeEach(clearLlmDebugLogs)
afterEach(async () => {
  await clearLlmDebugLogs()
  jest.useRealTimers()
  closeCacheDatabase()
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true })
})

function cacheFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "llm-debug-cache-"))
  directories.push(directory)
  return join(directory, "cache.sqlite")
}

function start(startedAtMs?: number) {
  return startLlmDebugLog({
    method: "POST",
    path: "/responses",
    requestBody: '{"input":"retained"}',
    requestHeaders: { authorization: "Bearer retained" },
    startedAtMs,
    url: "https://example.test/responses",
  })
}

function finish(id: string, status = 200, body = "{}") {
  finishLlmDebugLog(id, {
    status,
    statusText: status === 200 ? "OK" : "Bad Request",
    headers: { "content-type": "application/json" },
    body,
  })
}

async function listedIds(): Promise<Array<string>> {
  return (await listLlmDebugLogs()).entries.map((entry) => entry.id).sort()
}

test("completed captures survive a restart and pending ones become interrupted", async () => {
  const path = cacheFile()
  openCacheDatabase(path)
  const completed = start()
  const responseBody = '{"output":"' + "kept ".repeat(50_000) + '"}'
  finish(completed, 200, responseBody)
  const pending = start()
  const pendingSignal = getLlmDebugCaptureSignal(pending)
  const before = await getLlmDebugLog(completed)

  openCacheDatabase(path)

  expect(await getLlmDebugLog(completed)).toEqual(before)
  expect((await getLlmDebugLog(completed))?.response?.body).toBe(responseBody)
  const interrupted = await getLlmDebugLog(pending)
  expect(interrupted).toMatchObject({
    status: "interrupted",
    request: {
      body: '{"input":"retained"}',
      headers: { authorization: "Bearer retained" },
    },
    error: { message: "The gateway stopped before this request finished." },
  })
  expect(
    (await listLlmDebugLogs()).entries.find((entry) => entry.id === pending),
  ).toMatchObject({
    status: "interrupted",
    errorMessage: "The gateway stopped before this request finished.",
  })
  expect(pendingSignal.aborted).toBe(true)
  expect(getLlmDebugCaptureSignal(pending).aborted).toBe(true)

  // A late result from before the restart never overwrites the interruption.
  finish(pending)
  expect((await getLlmDebugLog(pending))?.status).toBe("interrupted")
})

/** Simulates on-disk damage to one stored column of a capture. */
function damage(
  id: string,
  column: "entry" | "summary" | "response_body",
  value: Uint8Array,
): void {
  cacheDatabase()
    .query(`UPDATE llm_debug_captures SET ${column} = ? WHERE id = ?`)
    .run(value, id)
}

test("a restart drops pending captures with damaged entries and interrupts the intact ones", async () => {
  const path = cacheFile()
  openCacheDatabase(path)
  const undecodable = start()
  const malformed = start()
  const intact = start()
  damage(undecodable, "entry", new Uint8Array([1, 2, 3]))
  // Decodes, but is not an entry.
  damage(malformed, "entry", packJson(null))
  closeCacheDatabase()
  openCacheDatabase(path)

  expect(await getLlmDebugLog(undecodable)).toBeUndefined()
  expect(await getLlmDebugLog(malformed)).toBeUndefined()
  expect((await getLlmDebugLog(intact))?.status).toBe("interrupted")
  expect(await listedIds()).toEqual([intact])
})

test("list and get drop captures whose summary or body cannot be decoded", async () => {
  const intact = start()
  finish(intact)
  const badSummary = start()
  finish(badSummary)
  const badJson = start()
  finish(badJson)
  const badBody = start()
  finish(badBody, 200, '{"output":"lost"}')
  damage(badSummary, "summary", new Uint8Array([1, 2, 3]))
  damage(badJson, "summary", packText("not json"))
  damage(badBody, "response_body", new Uint8Array([4, 5, 6]))

  expect(await listedIds()).toEqual([badBody, intact].sort())
  expect(await getLlmDebugLog(badSummary)).toBeUndefined()
  expect(await getLlmDebugLog(badJson)).toBeUndefined()
  expect(await getLlmDebugLog(badBody)).toBeUndefined()
  // The damaged body's capture was deleted, so the list no longer shows it.
  expect(await listedIds()).toEqual([intact])
  expect((await getLlmDebugLog(intact))?.status).toBe("complete")
})

test("an interrupted capture keeps the one-hour expiry of its request start", async () => {
  const path = cacheFile()
  openCacheDatabase(path)
  const startedAtMs = Date.now()
  const pending = start(startedAtMs)
  openCacheDatabase(path)
  sweepCacheDatabase(startedAtMs + HOUR_MS - 1)
  expect((await getLlmDebugLog(pending))?.status).toBe("interrupted")
  sweepCacheDatabase(startedAtMs + HOUR_MS)
  expect(await getLlmDebugLog(pending)).toBeUndefined()
})

test("a restart deletes expired pending captures and interrupts every other pending one", async () => {
  jest.useFakeTimers()
  const restartedAtMs = Date.UTC(2026, 10, 29)
  jest.setSystemTime(restartedAtMs - 1)
  const path = cacheFile()
  openCacheDatabase(path)
  // More than one conversion batch.
  const live = Array.from({ length: 250 }, () => start())
  // Still within their hour while running; expired by the restart.
  const expired = [
    start(restartedAtMs - HOUR_MS),
    start(restartedAtMs - HOUR_MS),
  ]
  jest.setSystemTime(restartedAtMs - 2 * HOUR_MS)
  for (const id of expired)
    expect((await getLlmDebugLog(id))?.status).toBe("pending")
  closeCacheDatabase()
  jest.setSystemTime(restartedAtMs)
  openCacheDatabase(path)

  // Rewinding shows the expired rows were deleted, not merely hidden.
  jest.setSystemTime(restartedAtMs - 2 * HOUR_MS)
  for (const id of expired) expect(await getLlmDebugLog(id)).toBeUndefined()
  for (const id of live)
    expect((await getLlmDebugLog(id))?.status).toBe("interrupted")
})

test("reads hide captures exactly at their expiry: complete 10 minutes, others 1 hour", async () => {
  jest.useFakeTimers()
  const startedAtMs = Date.UTC(2026, 10, 29)
  jest.setSystemTime(startedAtMs)
  const complete = start()
  finish(complete)
  const failed = start()
  finish(failed, 400)
  const errored = start()
  failLlmDebugLog(errored, new Error("transport failure"))
  const aborted = start()
  abortLlmDebugLog(aborted, { error: new Error("client disconnected") })
  const pending = start()
  const all = [complete, failed, errored, aborted, pending].sort()
  const unsuccessful = [failed, errored, aborted, pending].sort()

  jest.setSystemTime(startedAtMs + LLM_DEBUG_HISTORY_WINDOW_MS - 1)
  expect(await listedIds()).toEqual(all)
  expect((await getLlmDebugLog(complete))?.status).toBe("complete")
  jest.setSystemTime(startedAtMs + LLM_DEBUG_HISTORY_WINDOW_MS)
  expect(await listedIds()).toEqual(unsuccessful)
  expect(await getLlmDebugLog(complete)).toBeUndefined()

  jest.setSystemTime(startedAtMs + HOUR_MS - 1)
  expect(await listedIds()).toEqual(unsuccessful)
  jest.setSystemTime(startedAtMs + HOUR_MS)
  expect(await listedIds()).toEqual([])
  for (const id of unsuccessful)
    expect(await getLlmDebugLog(id)).toBeUndefined()
})

test("the cache sweep deletes captures exactly at their expiry", async () => {
  const startedAtMs = Date.now()
  const complete = start(startedAtMs)
  finish(complete)
  const failed = start(startedAtMs)
  finish(failed, 400)
  const pending = start(startedAtMs)
  const pendingSignal = getLlmDebugCaptureSignal(pending)

  sweepCacheDatabase(startedAtMs + LLM_DEBUG_HISTORY_WINDOW_MS - 1)
  expect(await listedIds()).toEqual([complete, failed, pending].sort())
  sweepCacheDatabase(startedAtMs + LLM_DEBUG_HISTORY_WINDOW_MS)
  // Reads run at the real clock: the row itself is gone, not only hidden.
  expect(await getLlmDebugLog(complete)).toBeUndefined()
  expect(await listedIds()).toEqual([failed, pending].sort())
  expect(pendingSignal.aborted).toBe(false)

  sweepCacheDatabase(startedAtMs + HOUR_MS - 1)
  expect(await listedIds()).toEqual([failed, pending].sort())
  expect(pendingSignal.aborted).toBe(false)
  sweepCacheDatabase(startedAtMs + HOUR_MS)
  expect(await listedIds()).toEqual([])
  expect(pendingSignal.aborted).toBe(true)

  // A late finish cannot resurrect the expired capture.
  finish(pending)
  expect(await getLlmDebugLog(pending)).toBeUndefined()
  expect(await listedIds()).toEqual([])
})

test("captures evicted by the cache size limit abort their readers and stay gone", async () => {
  openCacheDatabase(null, { maxBytes: 1 })
  const completed = start()
  finish(completed)
  const pending = start()
  const pendingSignal = getLlmDebugCaptureSignal(pending)

  sweepCacheDatabase()

  expect(pendingSignal.aborted).toBe(true)
  expect(await listedIds()).toEqual([])
  finish(pending)
  expect(await getLlmDebugLog(pending)).toBeUndefined()
  expect(await getLlmDebugLog(completed)).toBeUndefined()
})

test("a capture that succeeds after its 10-minute window is not kept", async () => {
  jest.useFakeTimers()
  const startedAtMs = Date.UTC(2026, 10, 29)
  jest.setSystemTime(startedAtMs)
  const id = start()
  jest.setSystemTime(startedAtMs + LLM_DEBUG_HISTORY_WINDOW_MS + 1)
  finish(id)
  jest.setSystemTime(startedAtMs)
  expect(await getLlmDebugLog(id)).toBeUndefined()
})

test("clear deletes every capture, aborts readers and ignores late results", async () => {
  const completed = start()
  finish(completed)
  const pending = start()
  const signal = getLlmDebugCaptureSignal(pending)

  await clearLlmDebugLogs()

  expect(signal.aborted).toBe(true)
  expect(await listLlmDebugLogs()).toMatchObject({ count: 0, entries: [] })
  expect(await getLlmDebugLog(completed)).toBeUndefined()
  finish(pending)
  failLlmDebugLog(pending, new Error("late failure"))
  expect(await getLlmDebugLog(pending)).toBeUndefined()
})

test("clearing from a reader's abort listener during completion keeps the capture cleared", async () => {
  const id = start()
  getLlmDebugCaptureSignal(id).addEventListener(
    "abort",
    () => {
      void clearLlmDebugLogs()
    },
    { once: true },
  )
  finish(id, 400)
  expect(await getLlmDebugLog(id)).toBeUndefined()
  expect((await listLlmDebugLogs()).count).toBe(0)
})

test("HTTP 200 streamed failures use the one-hour expiry without changing raw bytes", async () => {
  jest.useFakeTimers()
  const now = Date.now()
  const id = start()
  const body =
    'event: response.failed\r\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"invalid_encrypted_content"}}}\r\n\r\n'
  finishLlmDebugLog(id, {
    status: 200,
    statusText: "OK",
    headers: { "content-type": "text/event-stream" },
    body,
  })
  expect((await getLlmDebugLog(id))?.status).toBe("error")
  jest.setSystemTime(now + LLM_DEBUG_HISTORY_WINDOW_MS + 1)
  expect((await getLlmDebugLog(id))?.response?.body).toBe(body)
  jest.setSystemTime(now + HOUR_MS)
  expect(await getLlmDebugLog(id)).toBeUndefined()
})
