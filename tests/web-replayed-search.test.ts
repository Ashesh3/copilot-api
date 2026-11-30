/* eslint-disable @typescript-eslint/require-await -- Async transport fixtures intentionally resolve immediately. */
import { beforeEach, describe, expect, test } from "bun:test"

import type { WebEvent, WebResponse } from "~/services/web/tool-loop"

import { adaptResponsesToMessagesCandidate } from "~/routes/responses/messages-bridge"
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

import { mergeTurns } from "./helpers/messages-turns"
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

/** A search result as the continuation sends it. */
function searchOutputFor(id: string) {
  return { type: "function_call_output", call_id: id, output: RESULT }
}

/** A call as a replay restores it: without its upstream item ID and status. */
function replayed({ id: _id, status: _status, ...call }: JsonRecord) {
  return call
}

/** The `key` of each block, sorted. */
function blockIds(blocks: Array<unknown>, key: string): Array<unknown> {
  return (blocks as Array<JsonRecord>).map((block) => block[key]).toSorted()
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
    // A native search's lifecycle events come with the replaced item.
    expect(
      output.filter((e) => e.output_index === 1).map((e) => e.type),
    ).toEqual([
      "response.output_item.added",
      "response.web_search_call.in_progress",
      "response.web_search_call.searching",
      "response.web_search_call.completed",
      "response.output_item.done",
    ])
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
    // The search round's result came before the next round's client call.
    const shellOutput = {
      type: "function_call_output",
      call_id: "call_shell",
      output: "ok",
    }
    const { id: _id, status: _status, ...replayedCall } = search
    expect(expandReplayedSearches([...items, shellOutput])).toEqual([
      replayedCall,
      searchOutput,
      shellCall,
      shellOutput,
    ])
  })

  test("consecutive search rounds and text between parallel searches replay in order", async () => {
    const second = {
      ...search,
      id: "fc_3",
      call_id: "call_ws2",
      arguments: JSON.stringify({ query: "second" }),
    }
    const narration = {
      type: "message",
      id: "msg_n",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "Two pages.", annotations: [] }],
    }

    const rounds = run(payload(), [[search], [second], [answer]], {
      stream: false,
    })
    const sequential = ((await rounds.result) as JsonRecord).output
    expect(expandReplayedSearches(sequential)).toEqual([
      replayed(search),
      searchOutputFor("call_ws"),
      replayed(second),
      searchOutputFor("call_ws2"),
      answer,
    ])

    const parallel = run(payload(), [[search, narration, second], [answer]], {
      stream: false,
    })
    const together = ((await parallel.result) as JsonRecord).output
    expect(expandReplayedSearches(together)).toEqual([
      replayed(search),
      narration,
      replayed(second),
      searchOutputFor("call_ws"),
      searchOutputFor("call_ws2"),
      answer,
    ])
  })

  test("text after a round's last search stays before its result on replay", async () => {
    const narration = {
      type: "message",
      id: "msg_n",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "Reading it.", annotations: [] }],
    }
    const { sent, result } = run(payload(), [[search, narration], [answer]], {
      stream: false,
    })
    const output = ((await result) as JsonRecord).output

    // The order the continuation sent the model.
    expect(sent[1].input).toEqual([user, search, narration, searchOutput])
    expect(expandReplayedSearches(output)).toEqual([
      replayed(search),
      narration,
      searchOutput,
      answer,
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
    // The handed-off round's result follows the client's call on replay.
    const shellOutput = {
      type: "function_call_output",
      call_id: "call_shell",
      output: "ok",
    }
    const { id: _id, status: _status, ...replayedCall } = search
    expect(expandReplayedSearches([...items, shellOutput])).toEqual([
      reasoning,
      replayedCall,
      shellCall,
      searchOutput,
      shellOutput,
    ])
  })
})

describe("a replayed round stays whole", () => {
  test("a handed-back round keeps every client call before its results", async () => {
    const first = { ...shellCall, id: "fc_0", call_id: "call_shell_a" }
    const { result } = run(payload(), [[first, search, shellCall]], {
      stream: true,
    })
    const items = completedOutput(await collect(await result))
    const outputs = [first, shellCall].map((call) => ({
      type: "function_call_output",
      call_id: call.call_id,
      output: "ok",
    }))

    expect(expandReplayedSearches([...items, ...outputs])).toEqual([
      first,
      replayed(search),
      shellCall,
      searchOutput,
      ...outputs,
    ])

    // A later turn bridged to Messages answers all three calls in one turn.
    const candidate = await adaptResponsesToMessagesCandidate({
      source: {
        model: "claude-opus-4.7",
        input: [user, ...items, ...outputs],
      },
    })
    const turns = mergeTurns(candidate.payload.messages)
    expect(turns.map((turn) => turn.role)).toEqual([
      "user",
      "assistant",
      "user",
    ])
    expect(blockIds(turns[1].content, "id")).toHaveLength(3)
    expect(blockIds(turns[2].content, "tool_use_id")).toEqual(
      blockIds(turns[1].content, "id"),
    )
  })

  test("reasoning after a round's last search stays before its result", async () => {
    const later = { ...reasoning, id: "rs_2", encrypted_content: "enc_2" }
    const { sent, result } = run(payload(), [[search, later], [answer]], {
      stream: false,
    })
    const output = ((await result) as JsonRecord).output

    expect(sent[1].input).toEqual([user, search, later, searchOutput])
    expect(expandReplayedSearches(output)).toEqual([
      replayed(search),
      later,
      searchOutput,
      answer,
    ])
  })
})

describe("gateway-run search: choices, cancellation, and limits", () => {
  test("an allowed_tools choice names the function that replaced hosted search", async () => {
    const source = payload({
      tool_choice: {
        type: "allowed_tools",
        mode: "auto",
        tools: [{ type: "web_search" }, { type: "function", name: "shell" }],
      },
    })
    const { sent, result } = run(source, [[answer]], { stream: false })
    await result

    expect(sent[0].tool_choice).toEqual({
      type: "allowed_tools",
      mode: "auto",
      tools: [
        { type: "function", name: "web_search" },
        { type: "function", name: "shell" },
      ],
    })
  })

  test("a search continuation keeps an allowed_tools choice's tool list", async () => {
    const source = payload({
      tool_choice: {
        type: "allowed_tools",
        mode: "required",
        tools: [{ type: "web_search" }],
      },
    })
    const { sent, result } = run(source, [[search], [answer]], {
      stream: false,
    })
    await result

    expect(sent[1].tool_choice).toEqual({
      type: "allowed_tools",
      mode: "auto",
      tools: [{ type: "function", name: "web_search" }],
    })
  })

  test("a hosted search declared inside an input item runs in the gateway", async () => {
    const declared = {
      type: "additional_tools",
      role: "developer",
      tools: [{ type: "web_search" }],
    }
    const source = payload({ input: [declared, user], tools: [shell] })
    const { sent, result } = run(source, [[search], [answer]], {
      stream: false,
    })
    await result

    const [first] = sent[0].input as Array<JsonRecord>
    expect(first.tools).toEqual([
      expect.objectContaining({ type: "function", name: "web_search" }),
    ])
    expect(sent).toHaveLength(2)
  })

  test("a request aborted while its first round arrives is not answered", async () => {
    const abort = new AbortController()
    const result = runWithWebTools(payload(), () =>
      runManagedWebRequest({
        protocol: "responses",
        nativeResponses: true,
        gatewaySearch: true,
        payload: payload(),
        signal: abort.signal,
        send: async () => {
          abort.abort()
          return { id: "resp_1", status: "completed", output: [answer] }
        },
      }),
    )

    expect(await result.catch((error: unknown) => error)).toBeInstanceOf(Error)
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
