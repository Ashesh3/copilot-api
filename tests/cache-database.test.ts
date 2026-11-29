import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  cacheDatabase,
  closeCacheDatabase,
  defineCacheTable,
  getCacheDatabaseStatus,
  openCacheDatabase,
  packText,
  sweepCacheDatabase,
  unpackText,
} from "~/lib/cache-database"

const removed: Record<string, Array<string>> = { first: [], second: [] }
const directories: Array<string> = []

function table(name: string, owner: keyof typeof removed): void {
  defineCacheTable({
    name,
    schema: [
      `CREATE TABLE ${name} (id TEXT PRIMARY KEY, age_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL, data BLOB NOT NULL)`,
      `CREATE INDEX ${name}_age ON ${name} (age_ms)`,
      `CREATE INDEX ${name}_expires ON ${name} (expires_ms)`,
    ],
    idColumn: "id",
    ageColumn: "age_ms",
    expiresColumn: "expires_ms",
    onRemoved: (ids) => removed[owner].push(...ids),
  })
}

table("test_cache_first", "first")
table("test_cache_second", "second")

interface Row {
  table: string
  id: string
  ageMs: number
  data: Uint8Array
  expiresMs?: number
}

function insert(row: Row): void {
  cacheDatabase()
    .query(
      `INSERT INTO ${row.table} (id, age_ms, expires_ms, data) VALUES (?, ?, ?, ?)`,
    )
    .run(row.id, row.ageMs, row.expiresMs ?? Number.MAX_SAFE_INTEGER, row.data)
}

function ids(name: string): Array<string> {
  return (
    cacheDatabase().query(`SELECT id FROM ${name} ORDER BY id`).all() as Array<{
      id: string
    }>
  ).map((row) => row.id)
}

function tempPath(): string {
  const directory = mkdtempSync(join(tmpdir(), "cache-database-"))
  directories.push(directory)
  return join(directory, "cache.sqlite")
}

afterEach(() => {
  closeCacheDatabase()
  removed.first = []
  removed.second = []
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true })
})

test("expired records are deleted and reported to their owner", () => {
  openCacheDatabase(null)
  const data = packText("a")
  insert({
    table: "test_cache_first",
    id: "old",
    ageMs: 1,
    data,
    expiresMs: 1_000,
  })
  insert({
    table: "test_cache_first",
    id: "live",
    ageMs: 2,
    data,
    expiresMs: 5_000,
  })
  insert({
    table: "test_cache_second",
    id: "due",
    ageMs: 3,
    data,
    expiresMs: 2_000,
  })

  sweepCacheDatabase(2_000)

  expect(ids("test_cache_first")).toEqual(["live"])
  expect(ids("test_cache_second")).toEqual([])
  expect(removed).toEqual({ first: ["old"], second: ["due"] })
})

test("over the limit, the oldest records of every table go first", () => {
  const maxBytes = 2 * 1024 * 1024
  openCacheDatabase(null, { maxBytes, warningBytes: maxBytes / 2 })
  // Random bytes do not compress, so each record really takes 100 KiB.
  for (let index = 0; index < 30; index += 1)
    insert({
      table: index % 2 ? "test_cache_second" : "test_cache_first",
      id: `r${String(index).padStart(2, "0")}`,
      ageMs: index,
      data: randomBytes(100 * 1024),
    })
  expect(getCacheDatabaseStatus().usedBytes).toBeGreaterThan(maxBytes)

  sweepCacheDatabase()

  const status = getCacheDatabaseStatus()
  expect(status.usedBytes).toBeLessThanOrEqual(maxBytes)
  expect(status.nearLimit).toBe(true)
  const evicted = [...removed.first, ...removed.second].sort()
  expect(status.evictedRecords).toBe(evicted.length)
  expect(evicted.length).toBeGreaterThan(0)
  // Everything evicted is older than everything kept.
  const kept = [...ids("test_cache_first"), ...ids("test_cache_second")].sort()
  expect(evicted.every((id) => kept.every((other) => id < other))).toBe(true)
  expect(evicted.length + kept.length).toBe(30)
})

test("a file database keeps compressed records across reopening", () => {
  const path = tempPath()
  openCacheDatabase(path)
  const text = "Grüße 👋 ".repeat(10_000)
  insert({
    table: "test_cache_first",
    id: "kept",
    ageMs: 1,
    data: packText(text),
  })
  closeCacheDatabase()

  openCacheDatabase(path)
  const row = cacheDatabase()
    .query("SELECT data FROM test_cache_first WHERE id = ?")
    .get("kept") as { data: Uint8Array }
  expect(unpackText(row.data)).toBe(text)
  expect(row.data.byteLength).toBeLessThan(text.length / 10)
})

test("a table whose schema changed starts over on the next open", () => {
  const path = tempPath()
  openCacheDatabase(path)
  insert({
    table: "test_cache_first",
    id: "stale",
    ageMs: 1,
    data: packText("x"),
  })
  insert({
    table: "test_cache_second",
    id: "kept",
    ageMs: 1,
    data: packText("y"),
  })
  closeCacheDatabase()
  const raw = new Database(path)
  raw
    .query("UPDATE cache_tables SET schema_hash = 'older' WHERE name = ?")
    .run("test_cache_first")
  raw.close()

  openCacheDatabase(path)

  expect(ids("test_cache_first")).toEqual([])
  expect(ids("test_cache_second")).toEqual(["kept"])
})

test("a corrupt file is replaced with an empty database", () => {
  const path = tempPath()
  writeFileSync(path, randomBytes(64 * 1024))

  openCacheDatabase(path)

  expect(ids("test_cache_first")).toEqual([])
  insert({
    table: "test_cache_first",
    id: "fresh",
    ageMs: 1,
    data: packText("z"),
  })
  expect(ids("test_cache_first")).toEqual(["fresh"])
})

test("eviction stops as soon as enough space is free", () => {
  const maxBytes = 2 * 1024 * 1024
  openCacheDatabase(null, { maxBytes, warningBytes: maxBytes })
  // The oldest record alone is most of the cache: removing it is enough.
  insert({
    table: "test_cache_first",
    id: "big",
    ageMs: 0,
    data: randomBytes(1536 * 1024),
  })
  for (let index = 1; index <= 6; index += 1)
    insert({
      table: "test_cache_second",
      id: `small${index}`,
      ageMs: index,
      data: randomBytes(100 * 1024),
    })

  sweepCacheDatabase()

  expect(removed).toEqual({ first: ["big"], second: [] })
  expect(ids("test_cache_second")).toHaveLength(6)
  expect(getCacheDatabaseStatus().evictedRecords).toBe(1)
})

test("a cache file written for another main database is discarded unread", () => {
  const path = tempPath()
  openCacheDatabase(path, { owner: "store-a" })
  insert({ table: "test_cache_first", id: "a", ageMs: 1, data: packText("a") })
  closeCacheDatabase()

  openCacheDatabase(path, { owner: "store-b" })
  expect(ids("test_cache_first")).toEqual([])
  insert({ table: "test_cache_first", id: "b", ageMs: 1, data: packText("b") })
  closeCacheDatabase()

  openCacheDatabase(path, { owner: "store-b" })
  expect(ids("test_cache_first")).toEqual(["b"])
})

test("the open cache file is held exclusively", () => {
  const path = tempPath()
  openCacheDatabase(path)
  insert({ table: "test_cache_first", id: "a", ageMs: 1, data: packText("a") })

  const other = new Database(path)
  try {
    expect(() => other.query("SELECT id FROM test_cache_first").all()).toThrow(
      /locked/,
    )
  } finally {
    other.close()
  }
})

test("a cache another gateway holds is never inspected or replaced", () => {
  const path = tempPath()
  openCacheDatabase(path, { owner: "store-a" })
  insert({ table: "test_cache_first", id: "a", ageMs: 1, data: packText("a") })
  closeCacheDatabase()
  // Another gateway holds the cache's lock file.
  const holder = new Database(`${path}.lock`)
  holder.run("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT")
  try {
    expect(() => {
      openCacheDatabase(path, { owner: "store-b" })
    }).toThrow(/in use by another copilot-api process/)
  } finally {
    holder.close()
  }

  openCacheDatabase(path, { owner: "store-a" })
  expect(ids("test_cache_first")).toEqual(["a"])
  // Opening waits a few seconds for a gateway that is still shutting down.
}, 15_000)

test("a populated cache file without an owner is discarded unread", () => {
  const path = tempPath()
  openCacheDatabase(path)
  insert({ table: "test_cache_first", id: "a", ageMs: 1, data: packText("a") })
  closeCacheDatabase()

  openCacheDatabase(path, { owner: "store-a" })

  expect(ids("test_cache_first")).toEqual([])
})

test("a file corrupt past its header is replaced with an empty database", () => {
  const path = tempPath()
  openCacheDatabase(path)
  for (let index = 0; index < 20; index += 1)
    insert({
      table: "test_cache_first",
      id: `r${index}`,
      ageMs: index,
      data: randomBytes(8 * 1024),
    })
  closeCacheDatabase()
  // Keep the first page (header and schema root), ruin everything after it.
  const size = statSync(path).size
  const handle = openSync(path, "r+")
  try {
    writeSync(handle, randomBytes(size - 4096), 0, size - 4096, 4096)
  } finally {
    closeSync(handle)
  }

  openCacheDatabase(path)

  expect(ids("test_cache_first")).toEqual([])
})

test.skipIf(process.platform === "win32")(
  "the cache file and its write-ahead log are private",
  () => {
    const path = tempPath()
    openCacheDatabase(path)
    insert({
      table: "test_cache_first",
      id: "a",
      ageMs: 1,
      data: packText("a"),
    })

    expect(statSync(path).mode & 0o777).toBe(0o600)
    if (existsSync(`${path}-wal`))
      expect(statSync(`${path}-wal`).mode & 0o777).toBe(0o600)
  },
)
