import { afterEach, beforeEach, expect, test, spyOn } from "bun:test"
import { mkdir, rm } from "node:fs/promises"
import { resolve } from "node:path"

import {
  clearLlmDebugLogs,
  failLlmDebugLog,
  finishLlmDebugLog,
  getLlmDebugLog,
  getLlmDebugCaptureSignal,
  listLlmDebugLogs,
  startLlmDebugLog,
} from "../src/lib/llm-debug-log"
import { LocalSqliteStorage } from "../src/lib/storage/local-sqlite"
import { migrateStorage } from "../src/lib/storage/migrations"
import {
  createHistoryRuntime,
  type HistoryRuntime,
} from "../src/lib/telemetry-writer"

let storage: LocalSqliteStorage
let history: HistoryRuntime
beforeEach(async () => {
  const directory = resolve(import.meta.dir, "../.superpowers/test-data/debug")
  await mkdir(directory, { recursive: true })
  storage = new LocalSqliteStorage(
    resolve(directory, `${crypto.randomUUID()}.sqlite`),
  )
  await migrateStorage(storage)
  history = await createHistoryRuntime(storage, { autoFlush: false })
  await clearLlmDebugLogs()
})
afterEach(async () => {
  await clearLlmDebugLogs()
  await history.close(500)
  await storage.close()
})
function start() {
  return startLlmDebugLog({
    method: "POST",
    path: "/responses",
    url: "https://example.test/responses",
    requestBody: '{"input":"ordinary conversation", "model":"gpt-test"}',
    requestHeaders: { authorization: "Bearer active-secret" },
    upstream: { kind: "copilot", accountId: 23 },
  })
}
test("raw captures and dashboard reads never enter telemetry or the main database, preserving conversation and pins", async () => {
  const databaseRead = spyOn(storage, "read")
  const databaseWrite = spyOn(storage, "transaction")
  const enqueue = spyOn(history.writer, "enqueue")
  const id = start()
  expect((await getLlmDebugLog(id))?.request.body).toContain(
    "ordinary conversation",
  )
  failLlmDebugLog(id, new Error("failed using active-secret"))
  const entry = await getLlmDebugLog(id)
  expect(entry?.request.headers.authorization).toBe("Bearer active-secret")
  expect(entry?.error?.message).toBe("failed using active-secret")
  expect(entry?.upstream).toEqual({
    kind: "copilot",
    accountId: 23,
  })
  expect((await listLlmDebugLogs()).entries[0]?.id).toBe(id)
  await clearLlmDebugLogs()
  expect(await getLlmDebugLog(id)).toBeUndefined()
  expect(enqueue).not.toHaveBeenCalled()
  expect(databaseRead).not.toHaveBeenCalled()
  expect(databaseWrite).not.toHaveBeenCalled()
  enqueue.mockRestore()
  databaseRead.mockRestore()
  databaseWrite.mockRestore()
  expect(history.writer.status().pendingRecords).toBe(0)
  await history.writer.flush()
  const tables = await storage.read((s) =>
    s.query({
      sql: "SELECT name FROM sqlite_master WHERE name LIKE 'capi_debug%'",
      args: [],
    }),
  )
  expect(tables).toEqual([])
})

test("custom configured credentials remain in captured headers, bodies and errors", async () => {
  const id = startLlmDebugLog({
    upstream: { kind: "custom", providerId: "custom-fixture" },
    requestHeaders: {
      "X-Vendor-Unusual": "synthetic-unusual-secret",
      "Ocp-Apim-Subscription-Key": "synthetic-subscription-secret",
      "content-type": "application/json",
    },
    requestBody: JSON.stringify({
      input: "synthetic-unusual-secret",
      id_token: "synthetic-id-secret",
    }),
    url: "https://custom.test/responses",
    path: "/responses",
    method: "POST",
  })
  failLlmDebugLog(
    id,
    new Error(
      'Upstream said {"api_key":"synthetic-fragment-secret"}; synthetic-subscription-secret',
    ),
  )
  const entry = await getLlmDebugLog(id)
  expect(entry).toBeDefined()
  for (const secret of [
    "synthetic-unusual-secret",
    "synthetic-subscription-secret",
    "synthetic-id-secret",
    "synthetic-fragment-secret",
  ])
    expect(JSON.stringify(entry)).toContain(secret)
})
test("clearing cancels captures and ignores their late completions", async () => {
  const id = start()
  const signal = getLlmDebugCaptureSignal(id)
  await clearLlmDebugLogs()
  expect(signal.aborted).toBe(true)
  finishLlmDebugLog(id, {
    body: "{}",
    headers: {},
    status: 200,
    statusText: "OK",
  })
  await history.writer.flush()
  expect(await getLlmDebugLog(id)).toBeUndefined()
  expect((await listLlmDebugLogs()).count).toBe(0)
})

test("main database history lifecycle cannot reload, interrupt or delete captures", async () => {
  const unfinished = start()
  const completed = start()
  finishLlmDebugLog(completed, {
    body: '{"output":"answer"}',
    headers: {},
    status: 200,
    statusText: "OK",
  })
  await history.writer.flush()
  await history.close(500)
  // eslint-disable-next-line require-atomic-updates -- Isolated sequential test lifecycle.
  history = await createHistoryRuntime(storage, { autoFlush: false })
  expect(await getLlmDebugLog(unfinished)).toMatchObject({
    status: "pending",
    replayable: true,
  })
  expect(await getLlmDebugLog(completed)).toMatchObject({
    status: "complete",
    replayable: true,
  })
  await clearLlmDebugLogs()
  await history.close(500)
  // eslint-disable-next-line require-atomic-updates -- Isolated sequential test lifecycle.
  history = await createHistoryRuntime(storage, { autoFlush: false })
  expect((await listLlmDebugLogs()).count).toBe(0)
})

test("debug remains available while the main database is unavailable", async () => {
  const databaseRead = spyOn(storage, "read").mockImplementation(() => {
    throw new Error("Fixture database unavailable")
  })
  try {
    const id = start()
    finishLlmDebugLog(id, {
      body: "{}",
      headers: {},
      status: 200,
      statusText: "OK",
    })
    expect((await getLlmDebugLog(id))?.status).toBe("complete")
    expect((await listLlmDebugLogs()).count).toBe(1)
    await clearLlmDebugLogs()
    expect((await listLlmDebugLogs()).count).toBe(0)
    expect(databaseRead).not.toHaveBeenCalled()
  } finally {
    databaseRead.mockRestore()
  }
})

test("large request and response bodies are kept exactly, without a size or count limit", async () => {
  const requestBody = '{ "input": "' + "x".repeat(2 * 1024 * 1024) + '" }\r\n'
  const responseBody =
    "event: delta\r\ndata: "
    + "y".repeat(2 * 1024 * 1024)
    + "\r\n\r\ndata:[DONE]\r\n\r\n"
  const ids: Array<string> = []
  for (let index = 0; index < 18; index++) {
    const id = startLlmDebugLog({
      method: "POST",
      path: "/responses",
      url: "https://example.test/responses",
      requestHeaders: {},
      requestBody,
    })
    ids.push(id)
    finishLlmDebugLog(id, {
      body: responseBody,
      headers: {},
      status: 200,
      statusText: "OK",
    })
  }
  for (const id of ids) {
    const entry = await getLlmDebugLog(id)
    expect(entry?.status).toBe("complete")
    expect(entry?.request.body === requestBody).toBe(true)
    expect(entry?.response?.body === responseBody).toBe(true)
  }
  expect((await listLlmDebugLogs()).count).toBe(ids.length)
})

test("fresh processes recover completed captures and show cut-off ones as interrupted", async () => {
  const script = `
    import { closeCacheDatabase, openCacheDatabase } from './src/lib/cache-database';
    import { LocalSqliteStorage } from './src/lib/storage/local-sqlite';
    import { migrateStorage } from './src/lib/storage/migrations';
    import { createHistoryRuntime } from './src/lib/telemetry-writer';
    import { startLlmDebugLog, finishLlmDebugLog, getLlmDebugLog, listLlmDebugLogs } from './src/lib/llm-debug-log';
    openCacheDatabase(process.env.DEBUG_TEST_CACHE);
    const storage = new LocalSqliteStorage(process.env.DEBUG_TEST_DATABASE);
    await migrateStorage(storage);
    const history = await createHistoryRuntime(storage, { autoFlush: false });
    if (process.env.DEBUG_TEST_CAPTURE === '1') {
      const input = { method: 'POST', path: '/responses', url: 'https://example.test/responses', requestHeaders: {}, requestBody: '{"input":"restart-marker"}' };
      startLlmDebugLog(input);
      const id = startLlmDebugLog(input);
      finishLlmDebugLog(id, { body: '{"output":"restart-answer"}', headers: {}, status: 200, statusText: 'OK' });
    }
    const entries = await Promise.all((await listLlmDebugLogs()).entries.map((entry) => getLlmDebugLog(entry.id)));
    console.log(JSON.stringify(entries.map((entry) => [entry?.status, entry?.response?.body ?? null]).sort()));
    await history.close(500);
    await storage.close();
    closeCacheDatabase();
  `
  const directory = resolve(import.meta.dir, "../.superpowers/test-data/debug")
  const name = crypto.randomUUID()
  const cache = resolve(directory, `${name}-cache.sqlite`)
  try {
    for (const capture of ["1", "0"]) {
      const child = Bun.spawn([process.execPath, "--eval", script], {
        cwd: resolve(import.meta.dir, ".."),
        env: {
          ...process.env,
          DEBUG_TEST_CACHE: cache,
          DEBUG_TEST_DATABASE: resolve(directory, `${name}.sqlite`),
          DEBUG_TEST_CAPTURE: capture,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [output, errors, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(errors).toBe("")
      expect(exitCode).toBe(0)
      expect(JSON.parse(output)).toEqual([
        ["complete", '{"output":"restart-answer"}'],
        [capture === "1" ? "pending" : "interrupted", null],
      ])
    }
  } finally {
    for (const suffix of ["", "-wal", "-shm"])
      await rm(cache + suffix, { force: true })
  }
})
