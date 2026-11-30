/* eslint-disable @typescript-eslint/require-await -- Async transport fixtures intentionally resolve immediately. */
import { beforeEach, describe, expect, test } from "bun:test"

import type { WebEvent, WebResponse } from "~/services/web/tool-loop"

import {
  finalizeNativeResponsesRequest,
  prepareResponsesRequest,
} from "~/services/copilot/responses-contract"
import { runWithWebTools } from "~/services/web/tool-context"
import { isWebStream, runManagedWebRequest } from "~/services/web/tool-loop"
import {
  expandReplayedSearches,
  readManagedWebSearchReplay,
} from "~/services/web/web-search-replay"

import {
  seedProtocolDatabase,
  useProtocolDatabase,
} from "./helpers/protocol-database"

useProtocolDatabase()
beforeEach(async () => {
  await seedProtocolDatabase()
})

type JsonRecord = Record<string, unknown>

const PAGE = "https://example.test/report"
const RESULT = "Page text: the program lists no scanner."
const shell = {
  type: "function",
  name: "shell",
  parameters: { type: "object", properties: {} },
}
const user = { role: "user", content: "Check the report page" }
const reasoning = {
  type: "reasoning",
  id: "rs_1",
  summary: [],
  encrypted_content: "enc_1",
}
const search = {
  type: "function_call",
  id: "fc_1",
  status: "completed",
  call_id: "call_ws",
  name: "web_search",
  arguments: JSON.stringify({ query: "scanner rules", url: PAGE }),
}
const shellCall = {
  type: "function_call",
  id: "fc_2",
  status: "completed",
  call_id: "call_shell",
  name: "shell",
  arguments: "{}",
}
const answer = {
  type: "message",
  id: "msg_1",
  status: "completed",
  role: "assistant",
  content: [
    { type: "output_text", text: "No scanner is listed.", annotations: [] },
  ],
}
const searchOutput = {
  type: "function_call_output",
  call_id: "call_ws",
  output: RESULT,
}
const usage = { input_tokens: 10, output_tokens: 4, total_tokens: 14 }

function payload(extra: JsonRecord = {}): JsonRecord {
  return {
    model: "gpt-fixture",
    input: [user],
    tools: [shell, { type: "web_search" }],
    ...extra,
  }
}

async function* events(values: Array<JsonRecord>): AsyncGenerator<WebEvent> {
  for (const value of values)
    yield { event: String(value.type), data: JSON.stringify(value) }
}

function streamedRound(id: string, output: Array<JsonRecord>) {
  const values: Array<JsonRecord> = [
    { type: "response.created", response: { id, status: "in_progress" } },
  ]
  for (const [index, item] of output.entries()) {
    values.push(
      {
        type: "response.output_item.added",
        output_index: index,
        item,
      },
      { type: "response.output_item.done", output_index: index, item },
    )
  }
  values.push({
    type: "response.completed",
    response: { id, status: "completed", output, usage },
  })
  return events(
    values.map((value, index) => ({ ...value, sequence_number: index })),
  )
}

async function collect(result: WebResponse): Promise<Array<JsonRecord>> {
  if (!isWebStream(result)) throw new Error("Expected a stream")
  const output: Array<JsonRecord> = []
  for await (const event of result)
    if (event.data && event.data !== "[DONE]")
      output.push(JSON.parse(event.data) as JsonRecord)
  return output
}

/** Answer upstream rounds in turn, as Copilot would for a Codex turn. */
function run(
  source: JsonRecord,
  rounds: Array<Array<JsonRecord>>,
  options: { stream: boolean; intercepted?: boolean; native?: boolean },
): { sent: Array<JsonRecord>; result: Promise<WebResponse> } {
  const sent: Array<JsonRecord> = []
  const result = runWithWebTools(
    source,
    () =>
      runManagedWebRequest({
        protocol: "responses",
        nativeResponses: options.native ?? true,
        gatewaySearch: options.intercepted ?? true,
        payload: source,
        send: async (body) => {
          sent.push(body)
          const id = `resp_${sent.length}`
          const output = rounds[sent.length - 1]
          return options.stream ?
              streamedRound(id, output)
            : { id, status: "completed", output, usage }
        },
        execute: async () => ({ text: RESULT, isError: false }),
      }),
    { protocol: "responses" },
  )
  return { sent, result }
}

function completedOutput(output: Array<JsonRecord>): Array<JsonRecord> {
  const completed = output.at(-1) as { type: string; response: JsonRecord }
  expect(completed.type).toBe("response.completed")
  return completed.response.output as Array<JsonRecord>
}

describe("hosted search answered by the gateway while Intercept is on", () => {
  test("runs as its own upstream round and streams a replayable web_search_call", async () => {
    const source = payload({ stream: true })
    const { sent, result } = run(source, [[reasoning, search], [answer]], {
      stream: true,
    })
    const output = await collect(await result)

    // Copilot is offered a function to call instead of its hosted search.
    const tools = sent[0].tools as Array<JsonRecord>
    expect(tools).toContainEqual(shell)
    expect(tools.some((tool) => tool.type === "web_search")).toBe(false)
    expect(
      tools.some(
        (tool) => tool.type === "function" && tool.name === "web_search",
      ),
    ).toBe(true)
    // The model reads the result in a separate, interceptable request.
    expect((sent[1].input as Array<JsonRecord>).slice(1)).toEqual([
      reasoning,
      search,
      searchOutput,
    ])

    const done = output.filter((e) => e.type === "response.output_item.done")
    expect(
      done.map((e) => [e.output_index, (e.item as JsonRecord).type]),
    ).toEqual([
      [0, "reasoning"],
      [1, "web_search_call"],
      [2, "message"],
    ])
    const call = done[1].item as JsonRecord
    expect(call.action).toEqual({ type: "open_page", url: PAGE })
    expect(readManagedWebSearchReplay(call.encrypted_content)).toMatchObject({
      toolUse: { id: "call_ws", name: "web_search", input: { url: PAGE } },
      toolResult: { content: RESULT },
    })
    const sequence = output.map((e) => Number(e.sequence_number))
    expect(sequence).toEqual(sequence.map((_, index) => index))
    const items = completedOutput(output)
    expect(items.map((item) => item.type)).toEqual([
      "reasoning",
      "web_search_call",
      "message",
    ])

    // Codex's next turn restores what the model saw.
    const { id: _id, status: _status, ...replayedCall } = search
    expect(
      expandReplayedSearches([user, ...items, { role: "user", content: "Ok" }]),
    ).toEqual([
      user,
      reasoning,
      replayedCall,
      searchOutput,
      answer,
      { role: "user", content: "Ok" },
    ])
  })

  test("a round after the search can hand off to a client tool", async () => {
    const { sent, result } = run(payload(), [[search], [shellCall]], {
      stream: true,
    })
    const items = completedOutput(await collect(await result))

    expect(sent).toHaveLength(2)
    expect(items.map((item) => item.type)).toEqual([
      "web_search_call",
      "function_call",
    ])
    // The search output follows every call of its round, as it did upstream.
    const shellOutput = {
      type: "function_call_output",
      call_id: "call_shell",
      output: "ok",
    }
    const { id: _id, status: _status, ...replayedCall } = search
    expect(expandReplayedSearches([...items, shellOutput])).toEqual([
      replayedCall,
      shellCall,
      searchOutput,
      shellOutput,
    ])
  })

  test("a round with a client call returns it beside the answered search", async () => {
    const { sent, result } = run(payload(), [[reasoning, search, shellCall]], {
      stream: true,
    })
    const items = completedOutput(await collect(await result))

    expect(sent).toHaveLength(1)
    expect(items.map((item) => [item.type, item.id])).toEqual([
      ["reasoning", "rs_1"],
      ["web_search_call", "ws_call_ws"],
      ["function_call", "fc_2"],
    ])
  })

  test("whole responses carry the same replayable searches", async () => {
    const source = payload({ tool_choice: { type: "web_search" } })
    const { sent, result } = run(source, [[reasoning, search], [answer]], {
      stream: false,
    })
    const response = (await result) as JsonRecord

    expect(sent[0].tool_choice).toEqual({
      type: "function",
      name: "web_search",
    })
    expect(
      (response.output as Array<JsonRecord>).map((item) => item.type),
    ).toEqual(["reasoning", "web_search_call", "message"])
    expect(response.output_text).toBe("No scanner is listed.")
  })

  test("without Intercept, hosted search stays inside Copilot's request", async () => {
    const source = payload()
    const { sent, result } = run(source, [[answer]], {
      stream: false,
      intercepted: false,
    })
    await result

    expect(sent[0].tools).toEqual(source.tools)
  })

  test("a structured-output request still searches through the gateway", async () => {
    const source = payload({
      text: { format: { type: "json_schema", name: "report", schema: {} } },
    })
    const { sent, result } = run(source, [[search], [answer]], {
      stream: false,
    })
    await result

    const tools = sent[0].tools as Array<JsonRecord>
    expect(tools.some((tool) => tool.type === "web_search")).toBe(false)
    expect(sent).toHaveLength(2)
  })

  test("a translated client's search runs in the gateway as private rounds", async () => {
    const source = {
      model: "gpt-fixture",
      input: [user],
      tools: [{ type: "web_search" }],
    }
    const { sent, result } = run(source, [[search], [answer]], {
      stream: false,
      native: false,
    })
    const response = (await result) as JsonRecord

    expect((sent[0].tools as Array<JsonRecord>)[0]).toMatchObject({
      type: "function",
      name: "web_search",
    })
    expect((sent[1].input as Array<JsonRecord>).at(-1)).toEqual(searchOutput)
    expect(
      (response.output as Array<JsonRecord>).map((item) => item.type),
    ).toEqual(["message"])
  })

  test("a native Responses request replays the searches its history holds", async () => {
    const { result } = run(payload(), [[reasoning, search], [answer]], {
      stream: false,
    })
    const history = (await result) as JsonRecord
    const body = {
      ...payload(),
      input: [user, ...(history.output as Array<JsonRecord>)],
    }

    const finalized = finalizeNativeResponsesRequest(
      prepareResponsesRequest(body),
      { model: "gpt-fixture", implicitDefault: true },
    )

    const input = finalized.body.input as Array<JsonRecord>
    expect(input.map((item) => item.type ?? item.role)).toEqual([
      "user",
      "reasoning",
      "function_call",
      "function_call_output",
      "message",
    ])
    expect(input[3]).toEqual(searchOutput)
  })
})
