import { afterEach, beforeEach, expect, test } from "bun:test"

import {
  ADMIN_SESSION_TTL_MS,
  setAdminAuthClockForTest,
} from "../src/lib/admin-auth"
import { server } from "../src/server"
import {
  createTestAdminSession,
  resetTestAdminSession,
  type TestAdminSession,
} from "./helpers/admin-session"

let admin: TestAdminSession
let createdAt: number

beforeEach(async () => {
  createdAt = Date.now()
  admin = await createTestAdminSession()
})

afterEach(async () => {
  setAdminAuthClockForTest()
  await resetTestAdminSession()
})

function at(time: number): void {
  setAdminAuthClockForTest({ now: () => time })
}

async function cacheStatus(): Promise<Response> {
  return await server.request("/dashboard/api/cache", {
    headers: { cookie: admin.cookie },
  })
}

test("polling the cache status never keeps an idle admin session alive", async () => {
  at(createdAt + ADMIN_SESSION_TTL_MS - 60_000)
  const beforeExpiry = await cacheStatus()
  expect(beforeExpiry.status).toBe(200)
  expect(beforeExpiry.headers.get("set-cookie")).toBeNull()
  expect(await beforeExpiry.json()).toMatchObject({
    maxBytes: 5 * 1024 ** 3,
    nearLimit: false,
  })

  at(createdAt + ADMIN_SESSION_TTL_MS + 60_000)
  expect((await cacheStatus()).status).toBe(401)
})

test("the session other dashboard requests renew still answers the status poll", async () => {
  at(createdAt + ADMIN_SESSION_TTL_MS - 60_000)
  const overview = await server.request("/dashboard/api/overview", {
    headers: { cookie: admin.cookie },
  })
  expect(overview.status).toBe(200)

  at(createdAt + ADMIN_SESSION_TTL_MS + 60_000)
  expect((await cacheStatus()).status).toBe(200)
})

test("the cache status requires an admin session", async () => {
  expect((await server.request("/dashboard/api/cache")).status).toBe(401)
})
