/* eslint-disable max-lines-per-function, max-params -- complete native wire fixtures exercise round trips. */
import { describe, expect, test } from "bun:test"

import type { AssistantDiffOp, CanonicalView } from "~/lib/intercept/types"

import {
  applyCanonicalDiffOps,
  CanonicalEditError,
  parseCanonicalView,
  parseSseEvents,
  serializeCanonicalItemsToBody,
} from "~/lib/intercept/canonical"
import { parseAnthropicStream } from "~/lib/intercept/canonical-anthropic"
import {
  projectNativeWebJson,
  restoreNativeWebJson,
} from "~/lib/intercept/canonical-native-web-json"

const SSE = "text/event-stream"
const call = {
  type: "server_tool_use",
  id: "srv_1",
  name: "web_search",
  input: { query: "old query" },
  cache_control: { type: "ephemeral" },
  vendor_metadata: { keep: true },
}
const result = {
  type: "web_search_tool_result",
  tool_use_id: "srv_1",
  content: [
    {
      type: "web_search_result",
      url: "https://example.test/page",
      title: "Old title",
      encrypted_content: "CIPHERTEXT-KEEP-EXACTLY",
    },
  ],
  cache_control: { type: "ephemeral" },
  vendor_metadata: { keep: true },
}

function view(body: string, response = false, contentType?: string) {
  return parseCanonicalView({
    path: "/v1/messages",
    phase: response ? "response" : "request",
    body,
    contentType,
  })
}

function patch(
  raw: string,
  canonical: CanonicalView,
  operations: Array<AssistantDiffOp>,
  contentType?: string,
) {
  return serializeCanonicalItemsToBody({
    originalBody: raw,
    canonical,
    items: applyCanonicalDiffOps(canonical.items, operations),
    contentType,
  })
}

function request(blocks: Array<unknown>, role = "assistant") {
  return JSON.stringify({
    model: "claude-test",
    messages: [{ role, content: blocks }],
  })
}

describe("Anthropic native web records", () => {
  test("known tool categories remain separate when malformed inputs are read-only", () => {
    for (const fixture of [
      { block: { ...call, input: "not an object" }, type: "web_search_call" },
      {
        block: { ...call, name: "web_fetch", input: null },
        type: "web_fetch_call",
      },
      { block: { ...call, type: "mcp_tool_use", input: [] }, type: "mcp_call" },
    ] as const) {
      const canonical = view(request([fixture.block]))
      expect(canonical.items[0].opaque).toBe(true)
      expect(canonical.items[0].messageType).toBe(fixture.type)
    }
  })
  test("edits native call input and result plaintext without exposing ciphertext", () => {
    const raw = request([call, result])
    const canonical = view(raw)
    const [toolCall, toolResult] = canonical.items
    expect(toolCall.kind).toBe("tool_call")
    expect(toolCall.messageType).toBe("web_search_call")
    expect(toolCall.opaque).not.toBe(true)
    expect(toolCall.toolArguments).toContain("old query")
    expect(toolResult.kind).toBe("tool_result")
    expect(toolResult.messageType).toBe("web_search_result")
    expect(toolResult.opaque).not.toBe(true)
    expect(toolResult.content).toContain("Old title")
    expect(toolResult.content).not.toContain("CIPHERTEXT-KEEP-EXACTLY")

    const changed = patch(raw, canonical, [
      { op: "edit", id: toolCall.id, find: "old query", replace: "new query" },
      {
        op: "edit",
        id: toolResult.id,
        find: "Old title",
        replace: "New title",
      },
    ])
    expect(JSON.parse(changed) as unknown).toEqual({
      model: "claude-test",
      messages: [
        {
          role: "assistant",
          content: [
            { ...call, input: { query: "new query" } },
            {
              ...result,
              content: [{ ...result.content[0], title: "New title" }],
            },
          ],
        },
      ],
    })
    expect(view(changed).items[1].content).toContain("New title")
    expect(view(changed).items[1].content).not.toContain("CIPHERTEXT")
  })

  test("fetch results retain document plaintext and protect nested binary content", () => {
    const fetchCall = {
      ...call,
      name: "web_fetch",
      input: { url: "https://example.test" },
    }
    const fetchResult = {
      ...result,
      type: "web_fetch_tool_result",
      content: {
        type: "web_fetch_result",
        content: {
          type: "document",
          source: { type: "text", data: "Old page body" },
        },
        image: {
          type: "image",
          source: { type: "base64", data: "IMAGE-BYTES" },
        },
      },
    }
    const raw = request([fetchCall, fetchResult])
    const canonical = view(raw)
    expect(canonical.items.map((item) => item.messageType)).toEqual([
      "web_fetch_call",
      "web_fetch_result",
    ])
    expect(canonical.items[0].opaque).not.toBe(true)
    expect(canonical.items[1].opaque).not.toBe(true)
    expect(canonical.items[1].content).not.toContain("IMAGE-BYTES")
    const changed = patch(raw, canonical, [
      {
        op: "edit",
        id: canonical.items[1].id,
        find: "Old page body",
        replace: "New page body",
      },
    ])
    expect(changed).toContain("New page body")
    expect(changed).toContain("IMAGE-BYTES")
  })

  test("rejects malformed native JSON and protected-content modifications", () => {
    const raw = request([call, result])
    const canonical = view(raw)
    expect(canonical.items[1].kind).toBe("tool_result")
    for (const [id, content] of [
      [canonical.items[0].id, "{bad"],
      [canonical.items[0].id, "[]"],
      [canonical.items[1].id, "{bad"],
      [canonical.items[1].id, '"not a result"'],
    ]) {
      expect(() =>
        patch(raw, canonical, [{ op: "replace", id, content }]),
      ).toThrow(CanonicalEditError)
    }
    const projected = JSON.parse(canonical.items[1].content) as Array<
      Record<string, unknown>
    >
    projected[0].encrypted_content = "CHANGED"
    expect(() =>
      patch(raw, canonical, [
        {
          op: "replace",
          id: canonical.items[1].id,
          content: JSON.stringify(projected),
        },
      ]),
    ).toThrow(CanonicalEditError)
    Reflect.deleteProperty(projected[0], "encrypted_content")
    expect(() =>
      patch(raw, canonical, [
        {
          op: "replace",
          id: canonical.items[1].id,
          content: JSON.stringify(projected),
        },
      ]),
    ).toThrow(CanonicalEditError)
  })

  test("native identity and kind edits reject instead of becoming different wire blocks", () => {
    const raw = request([call, result])
    const canonical = view(raw)
    for (const target of [0, 1]) {
      for (const changes of [
        { id: "different_item_id" },
        {
          id: "different_item_id",
          kind: "assistant" as const,
          role: "assistant",
        },
        { toolName: "different_tool" },
        { toolCallId: "different_id" },
        { kind: "assistant" as const },
      ]) {
        expect(() =>
          serializeCanonicalItemsToBody({
            originalBody: raw,
            canonical,
            items: canonical.items.map((item, index) =>
              index === target ? { ...item, ...changes } : item,
            ),
          }),
        ).toThrow(CanonicalEditError)
      }
    }
    expect(() =>
      patch(raw, canonical, [
        {
          op: "replace",
          id: canonical.items[1].id,
          toolName: "different_tool",
          content: canonical.items[1].content,
        },
      ]),
    ).toThrow(CanonicalEditError)
  })

  test("protects encrypted call input and signed result subtrees as complete units", () => {
    const protectedCall = {
      ...call,
      input: { query: "old query", encrypted_content: "INPUT-SECRET" },
    }
    const signedResult = {
      ...result,
      content: {
        title: "Old title",
        signed: {
          type: "thinking",
          thinking: "SIGNED-SECRET",
          signature: "SIG-SECRET",
        },
      },
    }
    const raw = request([protectedCall, signedResult])
    const canonical = view(raw)
    expect(canonical.items[0].content).not.toContain("INPUT-SECRET")
    expect(canonical.items[1].content).not.toContain("SIGNED-SECRET")
    expect(canonical.items[1].content).not.toContain("SIG-SECRET")
    const changed = patch(raw, canonical, [
      {
        op: "edit",
        id: canonical.items[0].id,
        find: "old query",
        replace: "new query",
      },
      {
        op: "edit",
        id: canonical.items[1].id,
        find: "Old title",
        replace: "New title",
      },
    ])
    expect(changed).toContain("INPUT-SECRET")
    expect(changed).toContain("SIGNED-SECRET")
    const projected = JSON.parse(canonical.items[1].content) as Record<
      string,
      unknown
    >
    projected.signed = {
      type: "thinking",
      thinking: "changed",
      signature: "SIG-SECRET",
    }
    expect(() =>
      patch(raw, canonical, [
        {
          op: "replace",
          id: canonical.items[1].id,
          content: JSON.stringify(projected),
        },
      ]),
    ).toThrow(CanonicalEditError)
  })

  test("signed native envelopes cannot be changed through their plaintext projection", () => {
    for (const block of [
      { ...call, signature: "SIGNED-CALL" },
      { ...result, signature: "SIGNED-RESULT" },
    ]) {
      const raw = request([block])
      const canonical = view(raw)
      expect(canonical.items[0].opaque).toBe(true)
      expect(patch(raw, canonical, [])).toBe(raw)
      expect(() =>
        patch(raw, canonical, [
          {
            op: "replace",
            id: canonical.items[0].id,
            content: '{"query":"changed"}',
          },
        ]),
      ).toThrow(CanonicalEditError)
    }
  })

  test("unknown typed native payloads stay hidden while known plaintext remains editable", () => {
    const future = { type: "future_native_payload", data: "OPAQUE-SECRET" }
    const raw = request([
      { ...call, input: { query: "old query", context: future } },
      { ...result, content: [future, result.content[0]] },
    ])
    const canonical = view(raw)
    expect(canonical.items[0].content).not.toContain("OPAQUE-SECRET")
    expect(canonical.items[1].content).not.toContain("OPAQUE-SECRET")
    const changed = patch(raw, canonical, [
      {
        op: "edit",
        id: canonical.items[0].id,
        find: "old query",
        replace: "new query",
      },
      {
        op: "edit",
        id: canonical.items[1].id,
        find: "Old title",
        replace: "New title",
      },
    ])
    expect(changed).toContain("OPAQUE-SECRET")
    expect(changed).toContain("New title")
    const hiddenOnly = view(request([{ ...result, content: [future] }]))
    expect(hiddenOnly.items[0].opaque).toBe(true)
    expect(hiddenOnly.items[0].content).not.toContain("OPAQUE-SECRET")
  })

  test("malformed type discriminators remain opaque without coercing payload objects", () => {
    const raw = request([
      {
        ...result,
        content: [
          { type: { toString: "not callable" }, data: "OPAQUE-SECRET" },
        ],
      },
    ])
    const canonical = view(raw)
    expect(canonical.items).toHaveLength(1)
    expect(canonical.items[0].opaque).toBe(true)
    expect(canonical.items[0].content).not.toContain("OPAQUE-SECRET")
    expect(patch(raw, canonical, [])).toBe(raw)
  })

  test("contextual plaintext schemas cannot unlock protected binary nodes", () => {
    const data = [
      { type: "function", name: "lookup", description: "Old tool description" },
      { type: "image", source: { type: "url", url: "IMAGE-SECRET" } },
    ]
    const options = { plaintextTypes: new Set(["function", "image"]) }
    const projected = projectNativeWebJson(data, options)
    expect(projected.text).toContain("Old tool description")
    expect(projected.text).not.toContain("IMAGE-SECRET")
    expect(
      restoreNativeWebJson(
        data,
        projected.text.replace("Old tool description", "New tool description"),
        options,
      ),
    ).toEqual([
      { type: "function", name: "lookup", description: "New tool description" },
      { type: "image", source: { type: "url", url: "IMAGE-SECRET" } },
    ])
    expect(() => restoreNativeWebJson(data, projected.text)).toThrow(
      CanonicalEditError,
    )
  })

  test("resizable plaintext arrays keep their element type; other arrays keep their length", () => {
    const original = {
      queries: ["old query"],
      results: [],
      pages: [{ url: "https://example.test/a" }],
    }
    const edit = (change: Record<string, unknown>) =>
      restoreNativeWebJson(original, JSON.stringify({ ...original, ...change }))
    expect(edit({ queries: ["a", "b", "c"] })).toEqual({
      ...original,
      queries: ["a", "b", "c"],
    })
    expect(edit({ queries: [] })).toEqual({ ...original, queries: [] })
    for (const change of [
      { queries: [42] },
      { queries: ["a", null] },
      { queries: ["a", { text: "b" }] },
      { results: ["invented"] },
      { results: [{ url: "https://example.test/b" }] },
      { pages: ["https://example.test/a"] },
      {
        pages: [
          { url: "https://example.test/a" },
          { url: "https://example.test/b" },
        ],
      },
    ]) {
      expect(() => edit(change)).toThrow(CanonicalEditError)
    }
  })

  test("rejects moved protected markers and newly invented protected fields", () => {
    const twoResults = {
      ...result,
      content: [
        result.content[0],
        {
          ...result.content[0],
          title: "Second title",
          encrypted_content: "SECOND-SECRET",
        },
      ],
    }
    const raw = request([twoResults])
    const canonical = view(raw)
    const projected = JSON.parse(canonical.items[0].content) as Array<
      Record<string, unknown>
    >
    projected[1].encrypted_content = projected[0].encrypted_content
    expect(() =>
      patch(raw, canonical, [
        {
          op: "replace",
          id: canonical.items[0].id,
          content: JSON.stringify(projected),
        },
      ]),
    ).toThrow(CanonicalEditError)
    const extra = JSON.parse(canonical.items[0].content) as Array<
      Record<string, unknown>
    >
    extra[0].encrypted_extra = "INVENTED"
    expect(() =>
      patch(raw, canonical, [
        {
          op: "replace",
          id: canonical.items[0].id,
          content: JSON.stringify(extra),
        },
      ]),
    ).toThrow(CanonicalEditError)
    const duplicated = JSON.parse(canonical.items[0].content) as Array<
      Record<string, unknown>
    >
    duplicated[0].title = duplicated[0].encrypted_content
    expect(() =>
      patch(raw, canonical, [
        {
          op: "replace",
          id: canonical.items[0].id,
          content: JSON.stringify(duplicated),
        },
      ]),
    ).toThrow(CanonicalEditError)
  })

  test("preserves own prototype-looking JSON keys without mutating prototypes", () => {
    const content = JSON.parse(
      '{"title":"Old title","__proto__":{"polluted":false},"encrypted_content":"SECRET"}',
    ) as Record<string, unknown>
    const raw = request([{ ...result, content }])
    const canonical = view(raw)
    const changed = patch(raw, canonical, [
      {
        op: "edit",
        id: canonical.items[0].id,
        find: "Old title",
        replace: "New title",
      },
    ])
    const next = JSON.parse(changed) as {
      messages: Array<{ content: Array<{ content: Record<string, unknown> }> }>
    }
    expect(
      Object.hasOwn(next.messages[0].content[0].content, "__proto__"),
    ).toBe(true)
    expect(next.messages[0].content[0].content.__proto__).toEqual({
      polluted: false,
    })
    expect(Reflect.get(Object.prototype, "polluted")).toBeUndefined()
    expect(changed).toContain('"encrypted_content":"SECRET"')
  })

  test("encrypted-only, unknown server tools and signed neighbors stay protected", () => {
    const raw = request([
      {
        ...result,
        content: [
          { type: "web_search_result", encrypted_content: "SECRET-ONLY" },
        ],
      },
      { ...call, name: "unknown_server_tool" },
      { ...call, type: "future_native_call" },
      { type: "thinking", thinking: "signed", signature: "SIG-KEEP" },
      { type: "image", source: { type: "base64", data: "IMAGE-KEEP" } },
    ])
    const canonical = view(raw)
    expect(canonical.items.every((item) => item.opaque)).toBe(true)
    expect(canonical.items[0].content).not.toContain("SECRET-ONLY")
    expect(patch(raw, canonical, [])).toBe(raw)
    expect(() =>
      patch(raw, canonical, [
        {
          op: "replace",
          id: canonical.items[0].id,
          content: "invented plaintext",
        },
      ]),
    ).toThrow(CanonicalEditError)
  })

  test("untouched native request and response bodies remain byte exact", () => {
    const raw = JSON.stringify(
      JSON.parse(request([call, result])) as unknown,
      null,
      4,
    )
    expect(patch(raw, view(raw), [])).toBe(raw)
    const response = JSON.stringify(
      {
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [call, result],
        stop_reason: "end_turn",
      },
      null,
      4,
    )
    expect(patch(response, view(response, true), [])).toBe(response)
  })

  test("edits JSON responses and SSE then preserves native records in request history", () => {
    const message = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [call, result],
      stop_reason: "end_turn",
      usage: { input_tokens: 4, output_tokens: 8 },
    }
    const response = JSON.stringify(message)
    const responseView = view(response, true)
    expect(responseView.items[1].kind).toBe("tool_result")
    const jsonChanged = patch(response, responseView, [
      { op: "edit", id: "out-1", find: "Old title", replace: "New title" },
    ])
    expect(jsonChanged).toContain("New title")
    const events = [
      {
        type: "message_start",
        message: { ...message, content: [], stop_reason: null },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { ...call, input: {} },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "input_json_delta",
          partial_json: '{"query":"old query"}',
        },
      },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: result },
      { type: "content_block_stop", index: 1 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 8 },
      },
      { type: "message_stop" },
    ]
    const raw = events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join("")
    const canonical = view(raw, true, SSE)
    expect(canonical.editable).toBe(true)
    expect(canonical.items[0].opaque).not.toBe(true)
    const changed = patch(
      raw,
      canonical,
      [
        { op: "edit", id: "out-0", find: "old query", replace: "new query" },
        { op: "edit", id: "out-1", find: "Old title", replace: "New title" },
      ],
      SSE,
    )
    const final = parseAnthropicStream(parseSseEvents(changed)).message
    expect(final.content).toEqual([
      { ...call, input: { query: "new query" } },
      { ...result, content: [{ ...result.content[0], title: "New title" }] },
    ])
    expect(final.stop_reason).toBe("end_turn")
    const history = request(final.content as Array<unknown>)
    const historyChanged = patch(history, view(history), [
      {
        op: "edit",
        id: "msg-0-blk-1",
        find: "New title",
        replace: "Later title",
      },
    ])
    expect(historyChanged).toContain("Later title")
    expect(historyChanged).toContain("CIPHERTEXT-KEEP-EXACTLY")
  })
})
