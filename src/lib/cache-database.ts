import { Database } from "bun:sqlite"
import consola from "consola"
import { createHash } from "node:crypto"
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  rmSync,
  statSync,
} from "node:fs"
import { dirname } from "node:path"

/**
 * The cache database: a SQLite file, separate from the main database, for
 * short-lived records (LLM Debug captures, Intercept history and the AI
 * Assist cache). Records are compressed, expire on their owner's schedule,
 * and the oldest are removed when the cache grows past its limit. The main
 * database export and backups never include it.
 */

export const CACHE_DATABASE_FILE_NAME = "copilot-api-cache.sqlite"
/** Size above which the oldest records are removed. */
export const CACHE_DATABASE_MAX_BYTES = 5 * 1024 ** 3
/** On-disk size from which the dashboard warns. */
export const CACHE_DATABASE_WARNING_BYTES = 4 * 1024 ** 3

const SWEEP_INTERVAL_MS = 30_000
/** Eviction stops once records are back under this share of the limit. */
const EVICTION_TARGET_RATIO = 0.9
/** Bytes written between size checks outside the periodic sweep. */
const WRITE_CHECK_BYTES = 64 * 1024 * 1024
/** Rows one maintenance step may delete before yielding to traffic. */
const STEP_DELETES = 500
/** Free pages one maintenance step returns to the file system. */
const STEP_VACUUM_PAGES = 4096
const ZSTD_LEVEL = 3

export interface CacheTableSpec {
  /** Table name. Its schema is versioned under this name. */
  readonly name: string
  /**
   * Statements creating the table and its indexes. A changed schema drops
   * the table and its records on the next open: it is a cache.
   */
  readonly schema: ReadonlyArray<string>
  /** Text column naming a record to its owner in `onRemoved`. */
  readonly idColumn: string
  /**
   * Millisecond timestamp column; the oldest records are evicted first. It
   * must lead an index, which eviction reads the oldest rows through.
   */
  readonly ageColumn: string
  /**
   * Millisecond timestamp column after which maintenance deletes a record.
   * It must lead an index as well.
   */
  readonly expiresColumn?: string
  /**
   * Runs whenever a database is opened with this table, for example to
   * discard records that do not outlive the process. Use the database given,
   * not `cacheDatabase()`.
   */
  readonly onOpen?: (database: Database) => void
  /**
   * Records the cache removed itself, by expiry or eviction: called once per
   * maintenance step, possibly outside the caller's own work.
   */
  readonly onRemoved?: (ids: ReadonlyArray<string>) => void
}

export interface CacheDatabaseOptions {
  readonly maxBytes?: number
  readonly warningBytes?: number
  /**
   * Identity of the main database the cache belongs to. A cache file written
   * for another main database is discarded, never read.
   */
  readonly owner?: string
}

export interface CacheDatabaseStatus {
  /** Size on disk: the database file and its write-ahead log. */
  readonly usedBytes: number
  readonly maxBytes: number
  readonly warningBytes: number
  readonly nearLimit: boolean
  /** Records removed to stay under the limit since the cache was opened. */
  readonly evictedRecords: number
}

interface CacheLimits {
  readonly maxBytes: number
  readonly warningBytes: number
}

interface OpenCache {
  readonly database: Database
  /** Null for an in-memory database. */
  readonly path: string | null
  /** Holds the lock file of a file cache for as long as it is open. */
  readonly lock: Database | null
  readonly limits: CacheLimits
  readonly timer: ReturnType<typeof setInterval>
  /** Over the limit: evicting until records are under the target again. */
  evicting: boolean
}

const DEFAULT_LIMITS: CacheLimits = {
  maxBytes: CACHE_DATABASE_MAX_BYTES,
  warningBytes: CACHE_DATABASE_WARNING_BYTES,
}

const tables: Array<CacheTableSpec> = []
let current: OpenCache | undefined
let writtenSinceCheck = 0
let evictedRecords = 0
let stepQueued = false

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sqliteCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ?
      String(error.code)
    : ""
}

function quoted(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`
}

function pragmaNumber(database: Database, name: string): number {
  const row = database.query(`PRAGMA ${name}`).get() as Record<
    string,
    unknown
  > | null
  return Number(row ? Object.values(row)[0] : 0)
}

/** A file the cache cannot use as is; its records are disposable. */
class DisposableCacheError extends Error {}

function isDisposable(error: unknown): boolean {
  return (
    error instanceof DisposableCacheError
    || /^SQLITE_(?:CORRUPT|NOTADB)/.test(sqliteCode(error))
  )
}

function removeDatabaseFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(`${path}${suffix}`, { force: true })
}

/**
 * The file holds raw credentials, so it is private before SQLite writes
 * anything; its write-ahead log copies these permissions. On Windows it
 * takes the data directory's access rules, as the main database does.
 */
function createPrivateFile(path: string): void {
  if (process.platform === "win32") return
  closeSync(openSync(path, "a", 0o600))
  chmodSync(path, 0o600)
}

function configure(database: Database, file: boolean): void {
  database.run("PRAGMA busy_timeout = 1000")
  // Held for the connection's lifetime, before any record is read: one
  // gateway owns the cache, and a second one sharing its data directory
  // fails to start instead of rewriting the first one's records.
  if (file) database.run("PRAGMA locking_mode = EXCLUSIVE")
  // Only takes effect before the first table exists, so a file created
  // without it is replaced: deleted records must give space back.
  database.run("PRAGMA auto_vacuum = INCREMENTAL")
  if (pragmaNumber(database, "auto_vacuum") !== 2)
    throw new DisposableCacheError("created without incremental vacuum")
  database.run("PRAGMA journal_mode = WAL")
  database.run("PRAGMA synchronous = NORMAL")
  if (file) database.run("BEGIN EXCLUSIVE; COMMIT")
  database.run(
    "CREATE TABLE IF NOT EXISTS cache_tables (name TEXT PRIMARY KEY, schema_hash TEXT NOT NULL)",
  )
  database.run(
    "CREATE TABLE IF NOT EXISTS cache_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  )
}

/** Whether any table other than the cache's own bookkeeping holds a row. */
function holdsRecords(database: Database): boolean {
  const names = database
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('cache_tables', 'cache_meta') AND name NOT LIKE 'sqlite_%'",
    )
    .all() as Array<{ name: string }>
  return names.some(
    ({ name }) =>
      database.query(`SELECT 1 FROM ${quoted(name)} LIMIT 1`).get() !== null,
  )
}

/**
 * Ties the file to the main database `owner`. Records written for another
 * one, or whose owner is unknown, are never read: the file is replaced.
 */
function claim(database: Database, owner: string | undefined): void {
  if (owner === undefined) return
  const row = database
    .query("SELECT value FROM cache_meta WHERE key = 'owner'")
    .get() as { value: string } | null
  if (row?.value === owner) return
  if (row !== null || holdsRecords(database))
    throw new DisposableCacheError("written for another main database")
  database
    .query("INSERT INTO cache_meta (key, value) VALUES ('owner', ?)")
    .run(owner)
}

function install(database: Database, spec: CacheTableSpec): void {
  const hash = createHash("sha256").update(spec.schema.join("\n")).digest("hex")
  const row = database
    .query("SELECT schema_hash AS hash FROM cache_tables WHERE name = ?")
    .get(spec.name) as { hash: string } | null
  if (row?.hash !== hash) {
    database.transaction(() => {
      database.run(`DROP TABLE IF EXISTS ${quoted(spec.name)}`)
      for (const statement of spec.schema) database.run(statement)
      database
        .query(
          "INSERT INTO cache_tables (name, schema_hash) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET schema_hash = excluded.schema_hash",
        )
        .run(spec.name, hash)
    })()
  }
  spec.onOpen?.(database)
}

/** Readies a connection, closing it when any step fails. */
function prepare(
  database: Database,
  owner: string | undefined,
  file: boolean,
): Database {
  try {
    configure(database, file)
    claim(database, owner)
    for (const spec of tables) install(database, spec)
    return database
  } catch (error) {
    database.close()
    throw error
  }
}

function prepareFile(path: string, owner: string | undefined): Database {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  createPrivateFile(path)
  return prepare(
    new Database(path, { create: true, strict: true }),
    owner,
    true,
  )
}

function inUseError(path: string, cause: unknown): Error {
  return new Error(
    `The cache database ${path} is in use by another copilot-api process`,
    { cause },
  )
}

/**
 * Locks `<path>.lock` until the cache is closed. Taken before the cache file
 * is read, replaced or used, and never deleted, so two gateways sharing a
 * data directory never both inspect, recreate or write the cache.
 */
function acquireLock(path: string): Database {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const lock = new Database(`${path}.lock`, { create: true, strict: true })
  try {
    // Waits briefly for a gateway that is still shutting down.
    lock.run("PRAGMA busy_timeout = 5000")
    lock.run("PRAGMA locking_mode = EXCLUSIVE")
    // Holds no data, so it needs no journal file beside it.
    lock.run("PRAGMA journal_mode = MEMORY")
    lock.run("BEGIN EXCLUSIVE; COMMIT")
    return lock
  } catch (error) {
    lock.close()
    if (sqliteCode(error).startsWith("SQLITE_BUSY"))
      throw inUseError(path, error)
    throw error
  }
}

function openLockedFile(path: string, owner: string | undefined): Database {
  try {
    return prepareFile(path, owner)
  } catch (error) {
    if (sqliteCode(error).startsWith("SQLITE_BUSY"))
      throw inUseError(path, error)
    if (!isDisposable(error)) throw error
    // Corrupt, outdated or foreign: the records are disposable.
    consola.warn(`[cache] Recreating ${path}: ${errorText(error)}`)
    removeDatabaseFiles(path)
    return prepareFile(path, owner)
  }
}

function openFile(
  path: string,
  owner: string | undefined,
): { database: Database; lock: Database } {
  const lock = acquireLock(path)
  try {
    return { database: openLockedFile(path, owner), lock }
  } catch (error) {
    lock.close()
    throw error
  }
}

function open(path: string | null, options: CacheDatabaseOptions): OpenCache {
  const { database, lock } =
    path === null ?
      {
        database: prepare(
          new Database(":memory:", { strict: true }),
          options.owner,
          false,
        ),
        lock: null,
      }
    : openFile(path, options.owner)
  const timer = setInterval(runMaintenance, SWEEP_INTERVAL_MS)
  timer.unref()
  writtenSinceCheck = 0
  return {
    database,
    path,
    lock,
    limits: {
      maxBytes: options.maxBytes ?? DEFAULT_LIMITS.maxBytes,
      warningBytes: options.warningBytes ?? DEFAULT_LIMITS.warningBytes,
    },
    timer,
    evicting: false,
  }
}

/**
 * Registers a table, creating it in the open database if there is one.
 * Owners call this once, when their module loads.
 */
export function defineCacheTable(spec: CacheTableSpec): void {
  if (tables.some((table) => table.name === spec.name))
    throw new Error(`Cache table ${spec.name} is already defined`)
  tables.push(spec)
  if (current) install(current.database, spec)
}

/**
 * Opens the cache database at `path`, replacing the one in use. Null opens
 * an in-memory database, which is also what callers get before startup
 * opens the file (tests and command-line tools).
 */
export function openCacheDatabase(
  path: string | null,
  options: CacheDatabaseOptions = {},
): void {
  closeCacheDatabase()
  current = open(path, options)
  evictedRecords = 0
}

export function closeCacheDatabase(): void {
  const cache = current
  if (!cache) return
  current = undefined
  clearInterval(cache.timer)
  for (const connection of [cache.database, cache.lock]) {
    try {
      connection?.close()
    } catch (error) {
      consola.warn(`[cache] Close failed: ${errorText(error)}`)
    }
  }
}

export function cacheDatabase(): Database {
  current ??= open(null, {})
  return current.database
}

/**
 * Runs a write whose loss is acceptable: a failure is logged and returns
 * undefined, so a full disk never fails the traffic being recorded.
 */
export function tryCacheWrite<T>(
  label: string,
  write: (database: Database) => T,
): T | undefined {
  try {
    return write(cacheDatabase())
  } catch (error) {
    consola.warn(`[cache] Could not ${label}: ${errorText(error)}`)
    return undefined
  }
}

export function packText(text: string): Uint8Array {
  return Bun.zstdCompressSync(Buffer.from(text, "utf8"), { level: ZSTD_LEVEL })
}

export function unpackText(data: Uint8Array): string {
  return Buffer.from(Bun.zstdDecompressSync(data)).toString("utf8")
}

export function packJson(value: unknown): Uint8Array {
  return packText(JSON.stringify(value))
}

export function unpackJson(data: Uint8Array): unknown {
  return JSON.parse(unpackText(data)) as unknown
}

/**
 * Counts bytes an owner wrote, so a burst of large records is checked
 * against the limit before the next periodic sweep, outside the request.
 */
export function noteCacheWrite(bytes: number): void {
  writtenSinceCheck += bytes
  if (current && writtenSinceCheck >= WRITE_CHECK_BYTES) {
    writtenSinceCheck = 0
    scheduleMaintenance()
  }
}

function fileBytes(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

function diskBytes(cache: OpenCache): number {
  if (cache.path === null)
    return (
      pragmaNumber(cache.database, "page_count")
      * pragmaNumber(cache.database, "page_size")
    )
  return fileBytes(cache.path) + fileBytes(`${cache.path}-wal`)
}

/**
 * Bytes in pages holding records. Unlike the file size, it drops as soon as
 * rows are deleted and never counts free pages or the write-ahead log, so
 * eviction only removes records when records are what take the space.
 */
function liveBytes(database: Database): number {
  return (
    (pragmaNumber(database, "page_count")
      - pragmaNumber(database, "freelist_count"))
    * pragmaNumber(database, "page_size")
  )
}

type Removals = Map<CacheTableSpec, Array<string>>

function recordRemovals(
  removals: Removals,
  spec: CacheTableSpec,
  ids: ReadonlyArray<string>,
): void {
  if (ids.length === 0) return
  const list = removals.get(spec) ?? []
  list.push(...ids)
  removals.set(spec, list)
}

function notify(spec: CacheTableSpec, ids: ReadonlyArray<string>): void {
  if (!spec.onRemoved) return
  try {
    spec.onRemoved(ids)
  } catch (error) {
    consola.warn(
      `[cache] ${spec.name} removal handler failed: ${errorText(error)}`,
    )
  }
}

/** Deletes up to a step's worth of records expired by `now`; returns how many. */
function expire(database: Database, now: number, removals: Removals): number {
  let deleted = 0
  for (const spec of tables) {
    if (!spec.expiresColumn || deleted >= STEP_DELETES) continue
    const table = quoted(spec.name)
    const rows = database
      .query(
        `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${quoted(spec.expiresColumn)} <= ? LIMIT ?) RETURNING ${quoted(spec.idColumn)} AS id`,
      )
      .all(now, STEP_DELETES - deleted) as Array<{ id: string }>
    deleted += rows.length
    recordRemovals(
      removals,
      spec,
      rows.map((row) => row.id),
    )
  }
  return deleted
}

interface Candidate {
  readonly spec: CacheTableSpec
  readonly row: number
  readonly id: string
  readonly age: number
}

/** The oldest records across tables, each table read through its age index. */
function oldestRecords(database: Database, limit: number): Array<Candidate> {
  const candidates: Array<Candidate> = []
  for (const spec of tables) {
    const age = quoted(spec.ageColumn)
    const rows = database
      .query(
        `SELECT rowid AS row, ${quoted(spec.idColumn)} AS id, ${age} AS age FROM ${quoted(spec.name)} ORDER BY ${age} LIMIT ?`,
      )
      .all(limit) as Array<Omit<Candidate, "spec">>
    for (const row of rows) candidates.push({ spec, ...row })
  }
  return candidates.sort((a, b) => a.age - b.age).slice(0, limit)
}

/**
 * Once records pass the limit, removes the oldest one at a time until they
 * are under the target, at most `budget` per step. True while still over.
 */
function evict(cache: OpenCache, budget: number, removals: Removals): boolean {
  const { database, limits } = cache
  let live = liveBytes(database)
  if (!cache.evicting && live <= limits.maxBytes) return false
  cache.evicting = true
  const target = Math.floor(limits.maxBytes * EVICTION_TARGET_RATIO)
  let removed = 0
  let exhausted = false
  while (live > target && removed < budget && !exhausted) {
    const candidates = oldestRecords(database, Math.min(budget - removed, 32))
    exhausted = candidates.length === 0
    for (const candidate of candidates) {
      database
        .query(`DELETE FROM ${quoted(candidate.spec.name)} WHERE rowid = ?`)
        .run(candidate.row)
      recordRemovals(removals, candidate.spec, [candidate.id])
      removed += 1
      live = liveBytes(database)
      if (live <= target) break
    }
  }
  if (removed > 0) {
    evictedRecords = Math.min(Number.MAX_SAFE_INTEGER, evictedRecords + removed)
    consola.warn(
      `[cache] Removed the ${removed} oldest records to keep the cache database under ${limits.maxBytes} bytes`,
    )
  }
  cache.evicting = live > target && !exhausted
  return cache.evicting
}

/**
 * Returns up to a step's worth of free pages to the file system and empties
 * the write-ahead log. True while free pages remain.
 */
function reclaim(database: Database): boolean {
  const free = pragmaNumber(database, "freelist_count")
  // Stepped to completion: each step of the pragma frees one page.
  if (free > 0)
    database.query(`PRAGMA incremental_vacuum(${STEP_VACUUM_PAGES})`).all()
  const checkpoint = database
    .query("PRAGMA wal_checkpoint(TRUNCATE)")
    .get() as {
    busy: number
  } | null
  if (checkpoint?.busy)
    consola.debug("[cache] Checkpoint deferred: the write-ahead log is in use")
  return free > STEP_VACUUM_PAGES
}

/**
 * One bounded round of upkeep. Owners hear about its removals as soon as it
 * ends, before any traffic between steps can rely on a removed record. True
 * when work remains for another round.
 */
function maintenanceStep(cache: OpenCache, now: number): boolean {
  const removals: Removals = new Map()
  try {
    const expired = expire(cache.database, now, removals)
    const expiring = expired >= STEP_DELETES
    const evicting = !expiring && evict(cache, STEP_DELETES - expired, removals)
    const reclaiming = reclaim(cache.database)
    return expiring || evicting || reclaiming
  } finally {
    for (const [spec, ids] of removals) notify(spec, ids)
  }
}

function runMaintenance(): void {
  const cache = current
  if (!cache) return
  writtenSinceCheck = 0
  let more = false
  try {
    more = maintenanceStep(cache, Date.now())
  } catch (error) {
    consola.warn(`[cache] Maintenance failed: ${errorText(error)}`)
  }
  if (more) scheduleMaintenance()
}

/** Runs the next step after pending I/O, so traffic is never held up long. */
function scheduleMaintenance(): void {
  if (stepQueued) return
  stepQueued = true
  setImmediate(() => {
    stepQueued = false
    runMaintenance()
  })
}

/**
 * Deletes expired records, enforces the size limit and returns free space,
 * finishing every step now. The gateway runs the same steps every 30
 * seconds, spread over the event loop.
 */
export function sweepCacheDatabase(now = Date.now()): void {
  const cache = current
  if (!cache) return
  writtenSinceCheck = 0
  try {
    while (maintenanceStep(cache, now)) {
      // Each step makes progress: fewer records, or fewer free pages.
    }
  } catch (error) {
    consola.warn(`[cache] Sweep failed: ${errorText(error)}`)
  }
}

export function getCacheDatabaseStatus(): CacheDatabaseStatus {
  const cache = current
  const limits = cache?.limits ?? DEFAULT_LIMITS
  const used = cache ? diskBytes(cache) : 0
  return {
    usedBytes: used,
    maxBytes: limits.maxBytes,
    warningBytes: limits.warningBytes,
    nearLimit: used >= limits.warningBytes,
    evictedRecords,
  }
}
