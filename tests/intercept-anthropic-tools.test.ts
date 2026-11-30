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

const SSE = "text/event-stream"
const call = {
  type: "server_tool_use",
  id: "srv_1",
  name: "web_search",
  input: { query: "old query" },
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

describe("Anthropic structured tools and documents", () => {
  test("ordinary JSON object and array result strings are separately classified", () => {
    for (const content of ['{"answer":"old"}', '["old"]']) {
      const canonical = view(
        request(
          [{ type: "tool_result", tool_use_id: "client_1", content }],
          "user",
        ),
      )
      expect(canonical.items[0].messageType).toBe("structured_tool_result")
      expect(
        view(
          request(
            [
              {
                type: "tool_result",
                tool_use_id: "client_1",
                content: [{ type: "text", text: content }],
              },
            ],
            "user",
          ),
        ).items[0].messageType,
      ).toBe("structured_tool_result")
    }
    expect(
      view(
        request(
          [
            {
              type: "tool_result",
              tool_use_id: "client_1",
              content: "plain result",
            },
          ],
          "user",
        ),
      ).items[0].messageType,
    ).toBeUndefined()
    const signedPlain = view(
      request(
        [
          {
            type: "tool_result",
            tool_use_id: "client_1",
            content: [{ type: "text", text: "plain result", signature: "SIG" }],
          },
        ],
        "user",
      ),
    )
    expect(signedPlain.items[0].opaque).toBe(true)
    expect(signedPlain.items[0].messageType).toBeUndefined()
  })
  test("MCP call and multi-text result edits retain native server and invocation metadata", () => {
    const mcpCall = {
      ...call,
      type: "mcp_tool_use",
      name: "search_docs",
      server_name: "docs",
    }
    const mcpResult = {
      type: "mcp_tool_result",
      tool_use_id: "srv_1",
      server_name: "docs",
      is_error: false,
      content: [
        { type: "text", text: "Old MCP output" },
        { type: "text", text: "Keep second block" },
      ],
      cache_control: { type: "ephemeral" },
    }
    const raw = request([mcpCall, mcpResult])
    const canonical = view(raw)
    expect(canonical.items.map((item) => item.kind)).toEqual([
      "tool_call",
      "tool_result",
    ])
    expect(canonical.items.map((item) => item.messageType)).toEqual([
      "mcp_call",
      "mcp_result",
    ])
    expect(canonical.items.every((item) => !item.opaque)).toBe(true)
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
        find: "Old MCP output",
        replace: "New MCP output",
      },
    ])
    expect(JSON.parse(changed) as unknown).toEqual({
      model: "claude-test",
      messages: [
        {
          role: "assistant",
          content: [
            { ...mcpCall, input: { query: "new query" } },
            {
              ...mcpResult,
              content: [
                { type: "text", text: "New MCP output" },
                { type: "text", text: "Keep second block" },
              ],
            },
          ],
        },
      ],
    })
    expect(() =>
      patch(raw, canonical, [
        {
          op: "replace",
          id: canonical.items[0].id,
          toolName: "different_tool",
          toolArguments: '{"query":"new"}',
        },
      ]),
    ).toThrow(CanonicalEditError)
  })

  test("ordinary multi-block tool results expose plaintext without flattening attachments", () => {
    const ordinary = {
      type: "tool_result",
      tool_use_id: "client_1",
      is_error: true,
      vendor_metadata: "keep",
      content: [
        {
          type: "text",
          text: "Old first block",
          cache_control: { type: "ephemeral" },
        },
        { type: "text", text: "Keep second block" },
        { type: "tool_reference", tool_name: "lookup" },
        { type: "image", source: { type: "base64", data: "IMAGE-KEEP" } },
      ],
    }
    const raw = request([ordinary], "user")
    const canonical = view(raw)
    expect(canonical.items[0].messageType).toBe("structured_tool_result")
    expect(canonical.items[0].opaque).not.toBe(true)
    expect(canonical.items[0].content).toContain("lookup")
    expect(canonical.items[0].content).not.toContain("IMAGE-KEEP")
    const changed = patch(raw, canonical, [
      {
        op: "edit",
        id: canonical.items[0].id,
        find: "Old first block",
        replace: "New first block",
      },
    ])
    expect(JSON.parse(changed) as unknown).toEqual({
      model: "claude-test",
      messages: [
        {
          role: "user",
          content: [
            {
              ...ordinary,
              content: [
                { ...ordinary.content[0], text: "New first block" },
                ...ordinary.content.slice(1),
              ],
            },
          ],
        },
      ],
    })
  })

  test("signed ordinary tool-result envelopes retain the read-only guard", () => {
    const raw = request(
      [
        {
          type: "tool_result",
          tool_use_id: "client_1",
          content: "Signed result",
          signature: "SIG-KEEP",
        },
      ],
      "user",
    )
    const canonical = view(raw)
    expect(canonical.items[0].opaque).toBe(true)
    expect(() =>
      patch(raw, canonical, [
        { op: "replace", id: canonical.items[0].id, content: "Changed result" },
      ]),
    ).toThrow(CanonicalEditError)
  })

  test("adding an ordinary client call can correlate with a structured result", () => {
    const raw = request(
      [
        {
          type: "tool_result",
          tool_use_id: "client_1",
          content: [
            { type: "text", text: "A" },
            { type: "text", text: "B" },
          ],
        },
      ],
      "user",
    )
    const canonical = view(raw)
    const changed = patch(raw, canonical, [
      {
        op: "insert_after",
        afterId: null,
        kind: "tool_call",
        content: "{}",
        toolName: "lookup",
        toolCallId: "client_1",
        toolArguments: "{}",
      },
    ])
    expect(JSON.parse(changed) as unknown).toEqual({
      model: "claude-test",
      messages: [
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "client_1", name: "lookup", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "client_1",
              content: [
                { type: "text", text: "A" },
                { type: "text", text: "B" },
              ],
            },
          ],
        },
      ],
    })
  })

  test("plaintext document sources edit without replacing document metadata", () => {
    for (const fixture of [
      {
        source: { type: "text", data: "Old document text" },
        want: { type: "text", data: "New document text" },
      },
      {
        source: { type: "content", content: "Old document text" },
        want: { type: "content", content: "New document text" },
      },
      {
        source: {
          type: "content",
          content: [
            {
              type: "text",
              text: "Old document text",
              cache_control: { type: "ephemeral" },
            },
            { type: "text", text: "Keep second block" },
          ],
        },
        want: {
          type: "content",
          content: [
            {
              type: "text",
              text: "New document text",
              cache_control: { type: "ephemeral" },
            },
            { type: "text", text: "Keep second block" },
          ],
        },
      },
    ]) {
      const document = {
        type: "document",
        source: fixture.source,
        title: "Manual",
        context: "Keep context",
        citations: { enabled: true },
        cache_control: { type: "ephemeral" },
        provider_tag: "keep",
      }
      const raw = request([document], "user")
      const canonical = view(raw)
      expect(canonical.items[0].kind).toBe("user")
      expect(canonical.items[0].messageType).toBe("plaintext_document")
      expect(canonical.items[0].opaque).not.toBe(true)
      const changed = patch(raw, canonical, [
        {
          op: "edit",
          id: canonical.items[0].id,
          find: "Old document text",
          replace: "New document text",
        },
      ])
      expect(JSON.parse(changed) as unknown).toEqual({
        model: "claude-test",
        messages: [
          { role: "user", content: [{ ...document, source: fixture.want }] },
        ],
      })
      expect(patch(raw, canonical, [])).toBe(raw)
      expect(() =>
        serializeCanonicalItemsToBody({
          originalBody: raw,
          canonical,
          items: canonical.items.map((item) => ({
            ...item,
            kind: "assistant",
            role: "assistant",
          })),
        }),
      ).toThrow(CanonicalEditError)
    }
  })

  test("multi-block plaintext documents reject added or removed blocks", () => {
    const document = {
      type: "document",
      source: {
        type: "content",
        content: [
          { type: "text", text: "First block" },
          { type: "text", text: "Second block" },
        ],
      },
    }
    const raw = request([document], "user")
    const canonical = view(raw)
    expect(canonical.items[0].content).toBe(
      JSON.stringify(["First block", "Second block"], null, 2),
    )
    for (const [find, replace] of [
      ['"Second block"', '"Second block",\n  "Third block"'],
      ['"First block",\n  ', ""],
    ]) {
      expect(() =>
        patch(raw, canonical, [
          { op: "edit", id: canonical.items[0].id, find, replace },
        ]),
      ).toThrow("Document text blocks cannot be added or removed")
    }
  })

  test("non-plaintext and signed documents remain opaque", () => {
    for (const document of [
      { type: "document", source: { type: "base64", data: "BASE64-SECRET" } },
      {
        type: "document",
        source: { type: "url", url: "https://example.test/remote" },
      },
      {
        type: "document",
        source: {
          type: "content",
          content: [
            { type: "text", text: "Visible" },
            { type: "future_block", data: "OPAQUE-SECRET" },
          ],
        },
      },
      {
        type: "document",
        source: {
          type: "content",
          content: [{ type: "text", text: "Signed", signature: "SIG-KEEP" }],
        },
      },
      {
        type: "document",
        source: { type: "text", data: "Signed" },
        signature: "SIG-KEEP",
      },
    ]) {
      const raw = request([document], "user")
      const canonical = view(raw)
      expect(canonical.items[0].opaque).toBe(true)
      expect(patch(raw, canonical, [])).toBe(raw)
      expect(() =>
        patch(raw, canonical, [
          { op: "replace", id: canonical.items[0].id, content: "Changed" },
        ]),
      ).toThrow(CanonicalEditError)
    }
  })

  test("signed plaintext documents retain their separate category while opaque", () => {
    for (const source of [
      { type: "text", data: "Signed" },
      {
        type: "content",
        content: [{ type: "text", text: "Signed", signature: "SIG-KEEP" }],
      },
    ]) {
      const document = { type: "document", source, signature: "OUTER-SIG" }
      const canonical = view(request([document], "user"))
      expect(canonical.items[0].opaque).toBe(true)
      expect(canonical.items[0].messageType).toBe("plaintext_document")
    }
  })

  test("MCP records and plaintext documents round-trip through SSE and later history", () => {
    const mcpCall = {
      ...call,
      type: "mcp_tool_use",
      name: "lookup",
      server_name: "docs",
    }
    const mcpResult = {
      type: "mcp_tool_result",
      tool_use_id: "srv_1",
      content: [{ type: "text", text: "Old MCP output" }],
      server_name: "docs",
    }
    const document = {
      type: "document",
      title: "Manual",
      source: { type: "text", data: "Old document text" },
      context: "keep",
    }
    const events = [
      {
        type: "message_start",
        message: { id: "msg_mcp", role: "assistant", content: [] },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { ...mcpCall, input: {} },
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
      { type: "content_block_start", index: 1, content_block: mcpResult },
      { type: "content_block_stop", index: 1 },
      { type: "content_block_start", index: 2, content_block: document },
      { type: "content_block_stop", index: 2 },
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
    expect(canonical.items.every((item) => !item.opaque)).toBe(true)
    const changed = patch(
      raw,
      canonical,
      [
        { op: "edit", id: "out-0", find: "old query", replace: "new query" },
        {
          op: "edit",
          id: "out-1",
          find: "Old MCP output",
          replace: "New MCP output",
        },
        {
          op: "edit",
          id: "out-2",
          find: "Old document text",
          replace: "New document text",
        },
      ],
      SSE,
    )
    const final = parseAnthropicStream(parseSseEvents(changed)).message
    expect(final.content).toEqual([
      { ...mcpCall, input: { query: "new query" } },
      { ...mcpResult, content: [{ type: "text", text: "New MCP output" }] },
      { ...document, source: { type: "text", data: "New document text" } },
    ])
    expect(final.stop_reason).toBe("end_turn")
    const history = request(final.content as Array<unknown>)
    expect(
      patch(history, view(history), [
        {
          op: "edit",
          id: "msg-0-blk-2",
          find: "New document text",
          replace: "Later document text",
        },
      ]),
    ).toContain("Later document text")
  })
})
