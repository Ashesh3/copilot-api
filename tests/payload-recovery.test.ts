import { afterEach, expect, mock, test } from "bun:test"
import { deflateSync } from "node:zlib"

import { parseDataUri } from "~/lib/attachments"
import { HTTPError, LocalHTTPError } from "~/lib/error"
import { state } from "~/lib/state"
import { createAnthropicMessages } from "~/services/copilot/create-anthropic-messages"
import { createChatCompletions } from "~/services/copilot/create-chat-completions"
import {
  recoverAnthropicMessagesPayload,
  recoverChatCompletionsPayload,
} from "~/services/copilot/payload-recovery"
import {
  resizeResponsesImage,
  type ResponsesImageResizer,
} from "~/services/copilot/responses-payload-recovery"

import {
  seedProtocolDatabase,
  useProtocolDatabase,
} from "./helpers/protocol-database"

useProtocolDatabase()

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

const tinyDataUri = (size: number, char = "A") =>
  `data:image/png;base64,${char.repeat(size)}`

const shrinkToTarget: ResponsesImageResizer = ({
  dataUri,
  targetDataUriBytes,
}) =>
  Promise.resolve({
    dataUri: dataUri.slice(0, targetDataUriBytes),
    outcome: "resized",
  })

const unshrinkableImage: ResponsesImageResizer = () =>
  Promise.resolve({ outcome: "unshrinkable" })

function buildNoisyRgbaPng(width: number, height: number): Buffer {
  const stride = 1 + width * 4
  const raw = Buffer.alloc(height * stride)
  let seed = 0x1234abcd
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0
    for (let x = 0; x < width * 4; x += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0
      raw[y * stride + 1 + x] = (seed >>> 24) & 0xff
    }
  }
  const crc32 = (buffer: Buffer): number => {
    let crc = -1
    for (const byte of buffer) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit += 1) {
        crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
      }
    }
    return (crc ^ -1) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const name = Buffer.from(type, "ascii")
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE(crc32(Buffer.concat([name, data])))
    return Buffer.concat([length, name, data, checksum])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

test("recoverChatCompletionsPayload keeps under-limit payloads unchanged", async () => {
  const payload = {
    model: "gemini-4-neon",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "hello" },
          { type: "image_url", image_url: { url: tinyDataUri(128) } },
        ],
      },
    ],
  }

  const result = await recoverChatCompletionsPayload(payload, {
    maxBytes: 4096,
    recoveryMarginBytes: 64,
    resizeImage: shrinkToTarget,
  })

  expect(result.payload).toBe(payload)
  expect(result.reduced).toBe(false)
})

test("recoverChatCompletionsPayload downscales images before removing any", async () => {
  const payload = {
    model: "gemini-4-neon",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "compare" },
          { type: "image_url", image_url: { url: tinyDataUri(3000, "A") } },
          { type: "image_url", image_url: { url: tinyDataUri(3000, "B") } },
        ],
      },
    ],
  }

  const result = await recoverChatCompletionsPayload(payload, {
    maxBytes: 3000,
    recoveryMarginBytes: 200,
    resizeImage: shrinkToTarget,
  })

  expect(result.reduced).toBe(true)
  expect(result.downscaledImages).toBe(2)
  expect(result.removedHistoricalBinaries).toBe(0)
  expect(result.finalBytes).toBeLessThanOrEqual(2800)
  const parts = result.payload.messages[0]?.content as Array<{ type: string }>
  expect(parts.filter((part) => part.type === "image_url")).toHaveLength(2)
})

test("recoverChatCompletionsPayload omits oldest historical binaries first and keeps current-turn images", async () => {
  const oldestImage = tinyDataUri(2000, "1")
  const middleImage = tinyDataUri(2000, "2")
  const currentImage = tinyDataUri(1500, "C")
  const payload = {
    model: "gemini-4-neon",
    messages: [
      {
        role: "user",
        content: [{ type: "image_url", image_url: { url: oldestImage } }],
      },
      { role: "assistant", content: "first reply" },
      {
        role: "user",
        content: [{ type: "image_url", image_url: { url: middleImage } }],
      },
      { role: "assistant", content: "second reply" },
      {
        role: "user",
        content: [
          { type: "text", text: "latest" },
          { type: "image_url", image_url: { url: currentImage } },
        ],
      },
    ],
  }

  const result = await recoverChatCompletionsPayload(payload, {
    maxBytes: 4400,
    recoveryMarginBytes: 100,
    resizeImage: unshrinkableImage,
  })
  const serialized = JSON.stringify(result.payload)

  expect(result.removedHistoricalBinaries).toBe(1)
  expect(serialized).not.toContain(oldestImage)
  expect(serialized).toContain(middleImage)
  expect(serialized).toContain(currentImage)
  expect(serialized).toContain(
    "omitted to fit the CAPI Chat Completions request-size limit",
  )
})

test("recoverChatCompletionsPayload raises local 413 instead of stripping current-turn images", async () => {
  const payload = {
    model: "gemini-4-neon",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "inspect" },
          { type: "image_url", image_url: { url: tinyDataUri(3000, "C") } },
        ],
      },
    ],
  }

  let thrown: unknown
  try {
    await recoverChatCompletionsPayload(payload, {
      maxBytes: 1500,
      recoveryMarginBytes: 100,
      resizeImage: unshrinkableImage,
    })
  } catch (error) {
    thrown = error
  }

  expect(thrown).toBeInstanceOf(LocalHTTPError)
  const local = thrown as LocalHTTPError
  expect(local.response.status).toBe(413)
  expect(local.clientBody).toMatchObject({
    error: { code: "chat_payload_too_large", type: "request_too_large" },
  })
})

test("recoverAnthropicMessagesPayload downscales nested image blocks and updates media_type on JPEG transcode", async () => {
  const payload = {
    model: "claude-opus-5.6",
    max_tokens: 1024,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: "A".repeat(4000),
                },
              },
            ],
          },
        ],
      },
    ],
  }

  const result = await recoverAnthropicMessagesPayload(payload, {
    maxBytes: 2200,
    recoveryMarginBytes: 200,
    resizeImage: ({ targetDataUriBytes }) =>
      Promise.resolve({
        dataUri: `data:image/jpeg;base64,${"J".repeat(Math.max(16, targetDataUriBytes - 40))}`,
        outcome: "resized",
      }),
  })

  expect(result.reduced).toBe(true)
  expect(result.downscaledImages).toBe(1)
  expect(result.removedHistoricalBinaries).toBe(0)
  const toolResult = result.payload.messages[0]?.content[0] as {
    content: Array<{ source: { media_type: string; data: string } }>
  }
  expect(toolResult.content[0]?.source.media_type).toBe("image/jpeg")
  expect(result.finalBytes).toBeLessThanOrEqual(2000)
})

test("recoverAnthropicMessagesPayload omits oldest historical binaries and fails with 413 if current turn still exceeds budget", async () => {
  const oldDoc = "H".repeat(2500)
  const currentImg = "C".repeat(2500)
  const payload = {
    model: "claude-opus-5.6",
    max_tokens: 1024,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: oldDoc,
            },
          },
        ],
      },
      { role: "assistant", content: "noted" },
      {
        role: "user",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: currentImg,
            },
          },
        ],
      },
    ],
  }

  const recovered = await recoverAnthropicMessagesPayload(payload, {
    maxBytes: 3400,
    recoveryMarginBytes: 100,
    resizeImage: unshrinkableImage,
  })
  const serialized = JSON.stringify(recovered.payload)
  expect(recovered.removedHistoricalBinaries).toBe(1)
  expect(serialized).not.toContain(oldDoc)
  expect(serialized).toContain(currentImg)

  let thrown: unknown
  try {
    await recoverAnthropicMessagesPayload(payload, {
      maxBytes: 1500,
      recoveryMarginBytes: 100,
      resizeImage: unshrinkableImage,
    })
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(LocalHTTPError)
  expect((thrown as LocalHTTPError).response.status).toBe(413)
})

test.skipIf(typeof Bun.Image !== "function")(
  "resizeResponsesImage falls back to JPEG when an oversized RGBA PNG cannot fit as PNG",
  async () => {
    const pngBytes = buildNoisyRgbaPng(160, 160)
    const dataUri = `data:image/png;base64,${pngBytes.toString("base64")}`
    const targetBytes = Math.floor(Buffer.byteLength(dataUri, "utf8") * 0.35)

    const resized = await resizeResponsesImage({
      allowJpegFallbackForPng: true,
      dataUri,
      mediaType: "image/png",
      targetDataUriBytes: targetBytes,
    })

    expect(resized.outcome).toBe("resized")
    if (resized.outcome !== "resized") {
      throw new Error("Expected JPEG fallback resize to succeed")
    }
    expect(Buffer.byteLength(resized.dataUri, "utf8")).toBeLessThanOrEqual(
      targetBytes,
    )
    expect(parseDataUri(resized.dataUri)?.mediaType).toBe("image/jpeg")
  },
)

test("createChatCompletions does not silently strip images on ordinary upstream 413", async () => {
  await seedProtocolDatabase()
  state.accountType = "individual"
  state.copilotToken = "copilot-token"
  state.githubToken = "github-token"
  state.isMultiToken = false

  const seenBodies: Array<string> = []
  globalThis.fetch = mock(
    (_url: string | URL | Request, init?: RequestInit) => {
      seenBodies.push(typeof init?.body === "string" ? init.body : "")
      return Promise.resolve(new Response("payload too large", { status: 413 }))
    },
  ) as unknown as typeof fetch

  let thrown: unknown
  try {
    await createChatCompletions({
      model: "gemini-4-neon",
      stream: false,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "looks good?" },
            { type: "image_url", image_url: { url: tinyDataUri(256, "X") } },
          ],
        },
      ],
    })
  } catch (error) {
    thrown = error
  }

  expect(thrown).toBeInstanceOf(HTTPError)
  expect((thrown as HTTPError).response.status).toBe(413)
  expect(seenBodies).toHaveLength(1)
  expect(seenBodies[0]).toContain("data:image/png;base64,")
})

test("createAnthropicMessages steps down to lower partner limit on 413 without dropping current-turn images", async () => {
  await seedProtocolDatabase()
  state.accountType = "individual"
  state.copilotToken = "copilot-token"
  state.githubToken = "github-token"
  state.isMultiToken = false

  const oldBinary = "H".repeat(14 * 1024 * 1024)
  const currentBinary = "C".repeat(256)
  const seenLengths: Array<number> = []
  const seenBodies: Array<string> = []
  let calls = 0

  globalThis.fetch = mock(
    (_url: string | URL | Request, init?: RequestInit) => {
      calls += 1
      const body = typeof init?.body === "string" ? init.body : ""
      seenLengths.push(Buffer.byteLength(body, "utf8"))
      seenBodies.push(body)
      if (calls === 1) {
        return Promise.resolve(
          new Response("payload too large", { status: 413 }),
        )
      }
      return Promise.resolve(
        Response.json({
          id: "msg_recovered",
          type: "message",
          role: "assistant",
          model: "claude-opus-5.6",
          content: [{ type: "text", text: "looks good" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
      )
    },
  ) as unknown as typeof fetch

  const response = await createAnthropicMessages({
    model: "claude-opus-5.6",
    max_tokens: 1024,
    stream: false,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: oldBinary,
            },
          },
        ],
      },
      { role: "assistant", content: "earlier answer" },
      {
        role: "user",
        content: [
          { type: "text", text: "looks good?" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: currentBinary,
            },
          },
        ],
      },
    ],
  })

  expect(calls).toBe(2)
  expect(seenLengths[0]).toBeGreaterThan(12 * 1024 * 1024)
  expect(seenLengths[1]).toBeLessThan(12 * 1024 * 1024)
  expect(seenBodies[1]).toContain(currentBinary)
  expect(seenBodies[1]).not.toContain(oldBinary)
  expect("id" in response && response.id).toBe("msg_recovered")
})
