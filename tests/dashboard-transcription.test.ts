import { afterEach, beforeEach, expect, test } from "bun:test"

import { getConfig, setConfigForTest, updateConfig } from "~/lib/config"
import { getTranscriptionConfig } from "~/lib/custom-providers"
import { getStoreRevision } from "~/lib/storage/operations"
import { withRequestSnapshot } from "~/lib/storage/request-snapshot"
import {
  closeStorageRuntime,
  getStorageRuntime,
  initializeStorageRuntime,
} from "~/lib/storage/runtime"
import { server } from "~/server"

import {
  adminHeaders,
  createTestAdminSession,
  resetTestAdminSession,
  type TestAdminSession,
} from "./helpers/admin-session"

const root = "/dashboard/api/credentials"
const groqKey = "fixture-original-groq-credential"
const geminiKey = "fixture-new-gemini-credential"
const groq = { provider: "groq", model: "whisper-large-v3" } as const
const gemini = { provider: "gemini", model: "gemini-transcribe-1" } as const
let session: TestAdminSession

beforeEach(async () => {
  setConfigForTest(null)
  session = await createTestAdminSession()
})
afterEach(resetTestAdminSession)

async function read(path: string) {
  const response = await server.request(path, {
    headers: adminHeaders(session, false),
  })
  expect(response.status).toBe(200)
  const result: unknown = await response.json()
  expect(JSON.stringify(result)).not.toContain(groqKey)
  expect(JSON.stringify(result)).not.toContain(geminiKey)
  return result
}

function save(input: unknown, headers: Record<string, string> = {}) {
  return server.request(`${root}/transcription`, {
    method: "PUT",
    headers: { ...adminHeaders(session), ...headers },
    body: JSON.stringify(input),
  })
}

test("switching to Gemini and back preserves Groq settings, separate credentials and in-flight requests", async () => {
  await updateConfig((config) => ({ ...config, groqModel: groq.model }))
  const key = await server.request(`${root}/groq`, {
    method: "PUT",
    headers: adminHeaders(session),
    body: JSON.stringify({ apiKey: groqKey }),
  })
  expect(key.status).toBe(200)
  const runtime = getStorageRuntime()
  const before = runtime.snapshot.get()
  expect(getTranscriptionConfig()).toEqual({ ...groq, apiKey: groqKey })
  const input = { ...gemini, apiKey: ` ${geminiKey} ` }
  const headers = {
    "If-Match": `"${before.revision}"`,
    "Idempotency-Key": "switch-to-gemini",
  }
  const switched = await save(input, headers)
  expect(switched.status).toBe(200)
  expect(switched.headers.get("cache-control")).toBe("no-store")
  const status: unknown = await switched.json()
  expect(status).toMatchObject({
    provider: "gemini",
    groqModel: groq.model,
    groq: { apiKeyConfigured: true },
    gemini: { apiKeyConfigured: true, maskedValue: "fixtu...ntial" },
    revision: before.revision + 1,
  })
  expect(await read(`${root}/transcription`)).toEqual(status)
  expect((await save(input, headers)).status).toBe(200)
  expect((await save(groq, headers)).status).toBe(409)
  expect((await save(groq, { "If-Match": headers["If-Match"] })).status).toBe(
    409,
  )
  expect(withRequestSnapshot(before, getTranscriptionConfig)).toEqual({
    ...groq,
    apiKey: groqKey,
  })
  expect(getTranscriptionConfig()).toEqual({ ...gemini, apiKey: geminiKey })
  const metadata = await runtime.storage.read((db) =>
    db.query({
      sql: "SELECT value_json FROM capi_settings UNION ALL SELECT result_json FROM capi_applied_operations",
      args: [],
    }),
  )
  expect(JSON.stringify(metadata)).not.toContain(groqKey)
  expect(JSON.stringify(metadata)).not.toContain(geminiKey)
  await closeStorageRuntime()
  await initializeStorageRuntime({ config: runtime.config })
  expect(getTranscriptionConfig()).toEqual({ ...gemini, apiKey: geminiKey })
  expect(await read("/dashboard/api/settings")).toMatchObject({
    groqEnabled: true,
    transcriptionEnabled: true,
    transcriptionProvider: "gemini",
    transcriptionModel: gemini.model,
  })
  expect((await save({ ...groq, apiKey: "   " })).status).toBe(200)
  expect(getTranscriptionConfig()).toEqual({ ...groq, apiKey: groqKey })
  expect(
    (await save({ ...groq, model: "whisper-large-v3-turbo" })).status,
  ).toBe(200)
  expect(getTranscriptionConfig()).toMatchObject({
    model: "whisper-large-v3-turbo",
    apiKey: groqKey,
  })
  expect((await save(gemini)).status).toBe(200)
  expect(getTranscriptionConfig()).toEqual({ ...gemini, apiKey: geminiKey })
  expect(getConfig()).toMatchObject({
    groqModel: "whisper-large-v3-turbo",
    smallModel: "gpt-5-mini",
  })
})

test("invalid models, providers and key inputs cannot change settings or leak a key", async () => {
  const before = await getStoreRevision(getStorageRuntime().storage)
  for (const input of [
    { provider: "other", model: gemini.model },
    { ...groq, model: gemini.model },
    { ...gemini, model: groq.model },
    { ...groq, model: "whisper-1" },
    { ...gemini, groqApiKey: groqKey },
    { ...gemini, apiKey: 123 },
  ]) {
    const response = await save({ apiKey: geminiKey, ...input })
    expect(response.status).toBe(400)
    expect(await response.text()).not.toContain(geminiKey)
  }
  expect((await save(gemini, { "x-copilot-csrf": "" })).status).toBe(401)
  expect(await read(`${root}/transcription`)).toMatchObject({
    provider: "groq",
    groqModel: "whisper-large-v3-turbo",
    gemini: { apiKeyConfigured: false },
    groq: { apiKeyConfigured: false },
    revision: before,
  })
})
