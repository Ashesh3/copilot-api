import { afterEach, expect, test } from "bun:test"
import { Hono } from "hono"

import { interceptEngine } from "~/lib/intercept/engine"
import {
  handleApplyInterceptAssistant,
  handleEditInterceptItem,
  handleForwardInterceptItem,
  handleGetInterceptItem,
  handleGetInterceptItemRequest,
  handleRevertInterceptItem,
  handleUpdateInterceptConfig,
} from "~/routes/dashboard/intercept"

const app = new Hono()
app.get("/items/:id", handleGetInterceptItem)
app.get("/items/:id/request", handleGetInterceptItemRequest)
app.put("/items/:id", handleEditInterceptItem)
app.post("/items/:id/revert", handleRevertInterceptItem)
app.post("/items/:id/forward", handleForwardInterceptItem)
app.post("/items/:id/assistant/apply", handleApplyInterceptAssistant)
app.put("/config", handleUpdateInterceptConfig)

afterEach(() => {
  interceptEngine.resetForTest()
})

function holdRequest(): { id: string; outcome: Promise<unknown> } {
  interceptEngine.updateConfig({ enabled: true, direction: "request" })
  const outcome = interceptEngine.interceptRequest({
    method: "POST",
    path: "/chat/completions",
    url: "https://api.githubcopilot.com/chat/completions",
    upstream: "copilot",
    headers: {},
    body: JSON.stringify({
      model: "gpt-4o",
      messages: [{ role: "user", content: "original" }],
    }),
  })
  const held = interceptEngine.getSnapshot().pending.at(0)
  if (!held) throw new Error("Nothing is held")
  return { id: held.id, outcome }
}

async function send(method: string, path: string, body: string) {
  const response = await app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body,
  })
  await response.body?.cancel()
  return { status: response.status }
}

test("a malformed forward body leaves the item held", async () => {
  const { id, outcome } = holdRequest()

  const result = await send("POST", `/items/${id}/forward`, '{"body": ')

  expect(result.status).toBe(400)
  expect(interceptEngine.getSnapshot().pending).toHaveLength(1)
  interceptEngine.forwardAllPending()
  await outcome
})

test("a malformed operation selection applies nothing", async () => {
  const { id, outcome } = holdRequest()

  const result = await send(
    "POST",
    `/items/${id}/assistant/apply`,
    JSON.stringify({ operations: [{ op: "replace" }] }),
  )

  expect(result.status).toBe(400)
  expect(interceptEngine.getItem(id)?.revision).toBe(0)
  interceptEngine.forwardAllPending()
  await outcome
})

test("structured edits must name the revision they were made from", async () => {
  const { id, outcome } = holdRequest()
  const item = interceptEngine.getItem(id)
  if (!item) throw new Error("Item is not held")
  const canonicalItems = item.canonical.items

  const missing = await send(
    "PUT",
    `/items/${id}`,
    JSON.stringify({ canonicalItems }),
  )
  interceptEngine.editPendingItem(id, {
    body: item.currentBody.replace("original", "newer"),
  })
  const stale = await send(
    "PUT",
    `/items/${id}`,
    JSON.stringify({ canonicalItems, baseRevision: 0 }),
  )

  expect(missing.status).toBe(400)
  expect(stale.status).toBe(409)
  expect(interceptEngine.getItem(id)?.currentBody).toContain("newer")
  interceptEngine.forwardAllPending()
  await outcome
})

test("a header condition without a header name is refused", async () => {
  const result = await send(
    "PUT",
    "/config",
    JSON.stringify({
      filters: {
        enabled: true,
        matchMode: "all",
        conditions: [
          {
            field: "header",
            headerName: " ",
            operator: "contains",
            value: "x",
          },
        ],
      },
    }),
  )

  expect(result.status).toBe(400)
  expect(interceptEngine.getConfig().filters.conditions).toEqual([])
})

async function json(path: string, method = "GET") {
  const response = await app.request(path, { method })
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  }
}

test("a response loads without its request, which loads on its own", async () => {
  interceptEngine.updateConfig({ enabled: true, direction: "response" })
  const queued = Promise.withResolvers<string>()
  const unsubscribe = interceptEngine.subscribe((event) => {
    if (event.type === "queued") queued.resolve(event.item.id)
  })
  const conversation = Array.from({ length: 3 }, (_, index) => ({
    role: "user",
    content: `turn ${index}`,
  }))
  const held = interceptEngine.interceptResponse({
    method: "POST",
    path: "/chat/completions",
    url: "https://api.githubcopilot.com/chat/completions",
    upstream: "copilot",
    response: Response.json({
      choices: [{ index: 0, message: { role: "assistant", content: "hi" } }],
    }),
    requestSnapshot: {
      method: "POST",
      path: "/chat/completions",
      model: "gpt-4o",
      body: JSON.stringify({ model: "gpt-4o", messages: conversation }),
      headers: {},
    },
  })
  try {
    const id = await queued.promise

    const detail = await json(`/items/${id}`)
    expect(detail.status).toBe(200)
    expect(detail.body).not.toHaveProperty("originalBody")
    expect(detail.body.requestContext).toEqual({
      method: "POST",
      path: "/chat/completions",
      model: "gpt-4o",
    })

    const request = await json(`/items/${id}/request`)
    const canonical = request.body.canonical as {
      items: Array<{ content: string }>
    }
    expect(canonical.items.map((item) => item.content)).toEqual([
      "turn 0",
      "turn 1",
      "turn 2",
    ])
  } finally {
    unsubscribe()
    interceptEngine.forwardAllPending()
    await held
  }
})

test("Revert restores the body the item was held with", async () => {
  const { id, outcome } = holdRequest()
  const original = interceptEngine.getItem(id)?.currentBody
  await send(
    "PUT",
    `/items/${id}`,
    JSON.stringify({
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "edited" }],
      }),
    }),
  )

  const reverted = await json(`/items/${id}/revert`, "POST")

  expect(reverted.status).toBe(200)
  expect(reverted.body.currentBody).toBe(original)
  expect(reverted.body.modified).toBe(false)
  interceptEngine.forwardAllPending()
  await outcome
})

test("Revert refuses an item that is no longer held", async () => {
  const { id, outcome } = holdRequest()
  interceptEngine.forwardAllPending()
  await outcome

  const result = await send("POST", `/items/${id}/revert`, "")

  expect(result.status).toBe(404)
})
