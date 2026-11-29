import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { InterceptAssistantResult } from "~/lib/intercept/assistant"
import type { AssistantSessionCache } from "~/lib/intercept/assistant-cache"
import type { InterceptSnapshot } from "~/lib/intercept/types"

import {
  cacheDatabase,
  closeCacheDatabase,
  openCacheDatabase,
  packJson,
  sweepCacheDatabase,
} from "~/lib/cache-database"
import { LocalHTTPError } from "~/lib/error"
import { CanonicalEditError } from "~/lib/intercept/canonical"
import { InterceptEngine, StaleRevisionError } from "~/lib/intercept/engine"
import {
  FAILED_HISTORY_KEPT_MS,
  HISTORY_KEPT_MS,
} from "~/lib/intercept/history"
import { DEFAULT_INTERCEPT_CONFIG } from "~/lib/intercept/types"

const engines: Array<InterceptEngine> = []

function newEngine(
  runner?: ConstructorParameters<typeof InterceptEngine>[0],
): InterceptEngine {
  const engine = new InterceptEngine(runner)
  engines.push(engine)
  return engine
}

afterEach(() => {
  for (const engine of engines.splice(0)) engine.resetForTest()
  setSystemTime()
})

function chatRequest(content: string, stream = false) {
  return {
    method: "POST",
    path: "/chat/completions",
    url: "https://api.githubcopilot.com/chat/completions",
    upstream: "copilot" as const,
    headers: {},
    body: JSON.stringify({
      model: "gpt-4o",
      stream,
      messages: [{ role: "user", content }],
    }),
  }
}

function chatResponse(content: string): Response {
  return Response.json({
    id: "chatcmpl-1",
    object: "chat.completion",
    model: "gpt-4o",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
  })
}

function responseInput(response: Response, requestBody: string) {
  return {
    method: "POST",
    path: "/chat/completions",
    url: "https://api.githubcopilot.com/chat/completions",
    upstream: "copilot" as const,
    response,
    requestSnapshot: {
      method: "POST",
      path: "/chat/completions",
      model: "gpt-4o",
      body: requestBody,
      headers: {},
    },
  }
}

function nextQueued(engine: InterceptEngine): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>()
  const unsubscribe = engine.subscribe((event) => {
    if (event.type !== "queued") return
    unsubscribe()
    resolve(event.item.id)
  })
  return promise
}

/** Hold one request and forward it unchanged; resolves to its id. */
async function forwardOne(engine: InterceptEngine): Promise<string> {
  const queued = nextQueued(engine)
  const pending = engine.interceptRequest(chatRequest("forwarded"))
  const id = await queued
  engine.forwardItem(id)
  await pending
  return id
}

/** Makes the cache refuse history inserts or deletes; returns the undo. */
function refuseHistory(operation: "INSERT" | "DELETE"): () => void {
  const database = cacheDatabase()
  database.run(
    `CREATE TEMP TRIGGER refuse_history BEFORE ${operation} ON intercept_history BEGIN SELECT RAISE(FAIL, 'disk I/O error'); END`,
  )
  return () => {
    database.run("DROP TRIGGER refuse_history")
  }
}

function storedHistory(
  id: string,
): { summary: Uint8Array; item: Uint8Array } | null {
  return cacheDatabase()
    .query("SELECT summary, item FROM intercept_history WHERE id = ?")
    .get(id) as { summary: Uint8Array; item: Uint8Array } | null
}

describe("history", () => {
  const start = Date.UTC(2026, 0, 1)

  test("successes are kept for 10 minutes, failures for an hour", async () => {
    setSystemTime(start)
    const engine = newEngine()
    engine.updateConfig({ enabled: true, direction: "both" })
    const forwarded = await forwardOne(engine)

    let queued = nextQueued(engine)
    const dropping = engine.interceptRequest(chatRequest("dropped"))
    const dropped = await queued
    engine.dropItem(dropped)
    await dropping.catch(() => undefined)

    queued = nextQueued(engine)
    const failing = engine.interceptResponse(
      responseInput(
        Response.json({ error: "upstream failed" }, { status: 500 }),
        chatRequest("hi").body,
      ),
    )
    const failed = await queued
    engine.forwardItem(failed)
    await failing
    const listed = () => engine.getSnapshot().recent.map((item) => item.id)

    expect(listed()).toEqual([failed, dropped, forwarded])
    setSystemTime(start + HISTORY_KEPT_MS - 1)
    expect(listed()).toEqual([failed, dropped, forwarded])
    setSystemTime(start + HISTORY_KEPT_MS)
    expect(listed()).toEqual([failed, dropped])
    expect(engine.getItem(forwarded)).toBeUndefined()
    expect(engine.getItem(dropped)?.status).toBe("dropped")
    expect(engine.getItem(failed)?.responseStatus).toBe(500)
    setSystemTime(start + FAILED_HISTORY_KEPT_MS)
    expect(listed()).toEqual([])
  })

  test("a damaged history item is dropped instead of failing the dashboard", async () => {
    const engine = newEngine()
    engine.updateConfig({ enabled: true, direction: "request" })
    const damaged = await forwardOne(engine)
    const intact = await forwardOne(engine)
    cacheDatabase()
      .query("UPDATE intercept_history SET summary = ?, item = ? WHERE id = ?")
      .run(new Uint8Array([1, 2, 3]), packJson(null), damaged)

    expect(engine.getSnapshot().recent.map((item) => item.id)).toEqual([intact])
    expect(engine.getItem(damaged)).toBeUndefined()
    expect(engine.getItem(intact)?.status).toBe("forwarded")
  })

  test("items the cache removes leave connected dashboards", async () => {
    setSystemTime(start)
    const engine = newEngine()
    engine.updateConfig({ enabled: true, direction: "request" })
    await forwardOne(engine)
    const snapshots: Array<InterceptSnapshot> = []
    engine.subscribe((event) => {
      if (event.type === "snapshot") snapshots.push(event.snapshot)
    })

    sweepCacheDatabase(start + HISTORY_KEPT_MS - 1)
    sweepCacheDatabase(start + HISTORY_KEPT_MS)
    sweepCacheDatabase(start + HISTORY_KEPT_MS + 1)
    expect(snapshots).toHaveLength(0)
    await Bun.sleep(300)
    // One snapshot, however many steps removed items.
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0].recent).toEqual([])
  })

  test("turning Intercept off ends the session even if deleting fails", async () => {
    const engine = newEngine()
    engine.updateConfig({ enabled: true, direction: "request" })
    const id = await forwardOne(engine)
    expect(engine.getSnapshot().stats.forwardedCount).toBe(1)
    const queued = nextQueued(engine)
    const held = engine.interceptRequest(chatRequest("held at turn-off"))
    const heldId = await queued
    const snapshots: Array<InterceptSnapshot> = []
    engine.subscribe((event) => {
      if (event.type === "snapshot") snapshots.push(event.snapshot)
    })

    const allow = refuseHistory("DELETE")
    try {
      engine.updateConfig({ enabled: false })
    } finally {
      allow()
    }

    expect((await held).body).toBe(chatRequest("held at turn-off").body)
    const snapshot = engine.getSnapshot()
    expect(snapshot.recent).toEqual([])
    expect(snapshot.stats).toEqual({
      pendingCount: 0,
      forwardedCount: 0,
      droppedCount: 0,
      modifiedCount: 0,
    })
    expect(engine.getItem(id)).toBeUndefined()
    expect(snapshots.at(-1)?.recent).toEqual([])
    // Released by the turn-off, so never stored.
    expect(storedHistory(heldId)).toBeNull()
  })

  test("clearing history hides it even if deleting fails", async () => {
    const engine = newEngine()
    engine.updateConfig({ enabled: true, direction: "request" })
    await forwardOne(engine)

    const allow = refuseHistory("DELETE")
    try {
      engine.clearRecent()
    } finally {
      allow()
    }

    expect(engine.getSnapshot().recent).toEqual([])
  })

  test("a request goes on when its history entry cannot be stored", async () => {
    const engine = newEngine()
    engine.updateConfig({ enabled: true, direction: "request" })
    const queued = nextQueued(engine)
    const pending = engine.interceptRequest(chatRequest("unrecorded"))
    const id = await queued

    const allow = refuseHistory("INSERT")
    try {
      expect(engine.forwardItem(id)).toBe(true)
    } finally {
      allow()
    }

    expect((await pending).body).toBe(chatRequest("unrecorded").body)
    expect(engine.getSnapshot().recent).toEqual([])
    expect(engine.getSnapshot().stats.forwardedCount).toBe(1)
  })

  test("history keeps prompts compressed", async () => {
    const engine = newEngine()
    engine.updateConfig({ enabled: true, direction: "request" })
    const queued = nextQueued(engine)
    const pending = engine.interceptRequest(
      chatRequest("a plainly readable prompt"),
    )
    const id = await queued
    engine.forwardItem(id)
    await pending

    const stored = storedHistory(id)
    expect(stored).not.toBeNull()
    for (const column of [stored?.summary, stored?.item]) {
      expect(Buffer.from(column ?? []).includes("plainly readable")).toBe(false)
    }
    expect(engine.getSnapshot().recent[0].preview).toContain(
      "a plainly readable prompt",
    )
  })

  test("a restart starts without history", async () => {
    const directory = mkdtempSync(join(tmpdir(), "intercept-history-"))
    const path = join(directory, "cache.sqlite")
    try {
      openCacheDatabase(path)
      const engine = newEngine()
      engine.updateConfig({ enabled: true, direction: "request" })
      await forwardOne(engine)
      expect(engine.getSnapshot().recent).toHaveLength(1)

      openCacheDatabase(path)

      expect(engine.getSnapshot().recent).toEqual([])
    } finally {
      closeCacheDatabase()
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

function stalledResponse(): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: {}\n\n"))
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )
}

describe("response capture", () => {
  test("turning Intercept off releases a response that never finishes", async () => {
    const engine = newEngine()
    engine.updateConfig({ enabled: true, direction: "response" })
    const stalled = stalledResponse()

    const pending = engine.interceptResponse(
      responseInput(stalled, chatRequest("hi", true).body),
    )
    await Bun.sleep(10)
    engine.updateConfig({ enabled: false })

    expect(await pending).toBe(stalled)
  })

  test("a client gone before capture starts passes a stalled response through", async () => {
    const engine = newEngine()
    engine.updateConfig({ enabled: true, direction: "response" })
    const stalled = stalledResponse()

    const result = await engine.interceptResponse({
      ...responseInput(stalled, chatRequest("hi", true).body),
      signal: AbortSignal.abort(),
    })

    expect(result).toBe(stalled)
  })

  test("reading a response counts against its hold time", async () => {
    const engine = newEngine()
    engine.updateConfig({
      enabled: true,
      direction: "response",
      timeoutSeconds: 15,
    })
    const body = JSON.stringify({ choices: [] })
    const slow = new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          await Bun.sleep(50)
          controller.enqueue(new TextEncoder().encode(body))
          controller.close()
        },
      }),
      { headers: { "content-type": "application/json" } },
    )
    const startedAt = Date.now()

    const queued = nextQueued(engine)
    const pending = engine.interceptResponse(
      responseInput(slow, chatRequest("hi").body),
    )
    const item = engine.getItem(await queued)

    expect(item?.expiresAtMs).toBeLessThanOrEqual(startedAt + 15_000 + 5)
    expect(item?.expiresAtMs).toBeLessThan((item?.createdAtMs ?? 0) + 15_000)
    engine.forwardAllPending()
    await pending
  })

  test("a dropped response is a local error, not an upstream response", async () => {
    const engine = newEngine()
    engine.updateConfig({ enabled: true, direction: "response" })
    const queued = nextQueued(engine)
    const pending = engine.interceptResponse(
      responseInput(chatResponse("hello"), chatRequest("hi").body),
    )
    engine.dropItem(await queued, "not this one")

    const failure: unknown = await pending.then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(LocalHTTPError)
    if (!(failure instanceof LocalHTTPError)) return
    expect(failure.response.status).toBe(403)
    expect(failure.clientBody).toMatchObject({
      error: { code: "intercept_dropped" },
    })
  })

  test("a BOM-prefixed response is still held for a body-less request", async () => {
    const engine = newEngine()
    engine.updateConfig({ enabled: true, direction: "response" })
    const withBom = new Response(`\uFEFF${JSON.stringify({ data: [] })}`, {
      headers: { "content-type": "application/json" },
    })

    const queued = nextQueued(engine)
    const pending = engine.interceptResponse(responseInput(withBom, ""))
    expect(engine.getItem(await queued)?.phase).toBe("response")
    engine.forwardAllPending()
    await pending
  })
})

describe("held request edits", () => {
  test("a raw edit cannot switch between streamed and buffered", async () => {
    const engine = newEngine()
    engine.updateConfig({ enabled: true, direction: "request" })
    const queued = nextQueued(engine)
    const pending = engine.interceptRequest(chatRequest("hi", true))
    const id = await queued

    expect(() =>
      engine.editPendingItem(id, { body: chatRequest("hi", false).body }),
    ).toThrow(CanonicalEditError)
    engine.forwardAllPending()
    await pending
  })

  test("only the suggestion the operator reviewed can be applied", async () => {
    const suggestion: InterceptAssistantResult = {
      id: "reviewed",
      createdAt: new Date(0).toISOString(),
      model: "test-model",
      summary: "test",
      operations: [{ op: "replace", id: "msg-0", content: "assisted" }],
      previewBody: null,
      previewCanonical: null,
      durationMs: 0,
      reusedItemCount: 0,
      reusedOperationCount: 0,
    }
    const engine = newEngine(() => Promise.resolve(suggestion))
    engine.updateConfig({ enabled: true, direction: "request" })
    const queued = nextQueued(engine)
    const pending = engine.interceptRequest(chatRequest("original"))
    const id = await queued
    await engine.triggerAssistant(id)

    expect(() =>
      engine.applyAssistantDiff(id, { suggestionId: "other", revision: 0 }),
    ).toThrow(StaleRevisionError)
    expect(engine.getItem(id)?.revision).toBe(0)
    engine.applyAssistantDiff(id, { suggestionId: "reviewed", revision: 0 })
    expect(engine.getItem(id)?.currentBody).toContain("assisted")
    engine.forwardAllPending()
    await pending
  })
})

describe("AI Assist session", () => {
  const assistant = {
    ...DEFAULT_INTERCEPT_CONFIG.assistant,
    enabled: true,
    autoRun: false,
    model: "test-model",
    sharedInstruction: "Rewrite the user turn",
  }
  const noChanges: InterceptAssistantResult = {
    id: "none",
    createdAt: new Date(0).toISOString(),
    model: "test-model",
    summary: "No change",
    operations: [],
    previewBody: null,
    previewCanonical: null,
    durationMs: 0,
    reusedItemCount: 0,
    reusedOperationCount: 0,
  }

  test("changing AI Assist settings or turning Intercept off forgets this session's results", async () => {
    const seen: Array<number | undefined> = []
    const caches: Array<AssistantSessionCache> = []
    const engine = newEngine((options) => {
      seen.push(options.cache?.size)
      if (options.cache) caches.push(options.cache)
      options.cache?.remember("scope", "key", { itemId: null, operations: [] })
      return Promise.resolve(noChanges)
    })
    engine.updateConfig({ enabled: true, direction: "request", assistant })
    let queued = nextQueued(engine)
    let pending = engine.interceptRequest(chatRequest("original"))
    let id = await queued

    await engine.triggerAssistant(id)
    await engine.triggerAssistant(id)
    engine.updateConfig({
      assistant: { ...assistant, reasoningEffort: "high" },
    })
    await engine.triggerAssistant(id)
    engine.updateConfig({ enabled: false })
    await pending

    engine.updateConfig({ enabled: true })
    queued = nextQueued(engine)
    pending = engine.interceptRequest(chatRequest("again"))
    id = await queued
    await engine.triggerAssistant(id)

    // Remembered across runs; forgotten on a settings change and on turn-off.
    expect(seen).toEqual([0, 1, 0, 0])
    // Replaced generations keep nothing behind.
    expect(caches.slice(0, 3).map((cache) => cache.size)).toEqual([0, 0, 0])
    engine.forwardAllPending()
    await pending
  })

  test("a run still in flight cannot refill the cache after a settings change", async () => {
    const { promise: release, resolve } = Promise.withResolvers<undefined>()
    const seen: Array<number | undefined> = []
    let replaced: AssistantSessionCache | undefined
    const engine = newEngine(async (options) => {
      seen.push(options.cache?.size)
      if (seen.length === 1) {
        replaced = options.cache
        await release
      }
      options.cache?.remember("scope", "key", { itemId: null, operations: [] })
      return noChanges
    })
    engine.updateConfig({ enabled: true, direction: "request", assistant })
    const queued = nextQueued(engine)
    const pending = engine.interceptRequest(chatRequest("original"))
    const id = await queued

    const slow = engine.triggerAssistant(id)
    engine.updateConfig({
      assistant: { ...assistant, reasoningEffort: "high" },
    })
    resolve(undefined)
    await slow
    await engine.triggerAssistant(id)

    expect(seen).toEqual([0, 0])
    expect(replaced?.size).toBe(0)
    engine.forwardAllPending()
    await pending
  })

  test("an automatic run that cannot start tells the operator why", async () => {
    const engine = newEngine(() => Promise.resolve(noChanges))
    engine.updateConfig({
      enabled: true,
      direction: "request",
      assistant: { ...assistant, autoRun: true, sharedInstruction: "" },
    })
    const queued = nextQueued(engine)
    const pending = engine.interceptRequest(chatRequest("original"))
    await queued

    const [held] = engine.getSnapshot().pending
    expect(held.assistantStatus).toBe("error")
    expect(held.assistantError).toContain(
      "AI Assist did not run: no user message is set for requests",
    )
    engine.forwardAllPending()
    await pending
  })
})
