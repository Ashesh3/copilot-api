import consola from "consola"
import { randomUUID } from "node:crypto"

import {
  cacheDatabase,
  defineCacheTable,
  noteCacheWrite,
  packJson,
  tryCacheWrite,
  unpackJson,
} from "~/lib/cache-database"

import type { InterceptItemSummary, InterceptPendingItem } from "./types"

import { summarizeItem } from "./items"

const TABLE = "intercept_history"

/** How long a resolved item stays in history, counted from its resolution. */
export const HISTORY_KEPT_MS = 10 * 60 * 1000
/** Failures stay longer, so there is time to look into them. */
export const FAILED_HISTORY_KEPT_MS = 60 * 60 * 1000

/** Connected dashboards refresh at most this often while history is removed. */
const REMOVAL_REFRESH_MS = 250

const removalListeners = new Set<() => void>()
let removalRefresh: ReturnType<typeof setTimeout> | undefined

/**
 * Resolved items: the full item and its summary for listing, both
 * compressed. `owner` names the engine and session the item belongs to.
 */
defineCacheTable({
  name: TABLE,
  schema: [
    `CREATE TABLE ${TABLE} (id TEXT PRIMARY KEY, owner TEXT NOT NULL, resolved_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, summary BLOB NOT NULL, item BLOB NOT NULL)`,
    `CREATE INDEX ${TABLE}_owner ON ${TABLE} (owner, resolved_at_ms)`,
    `CREATE INDEX ${TABLE}_age ON ${TABLE} (resolved_at_ms)`,
    `CREATE INDEX ${TABLE}_expires ON ${TABLE} (expires_at_ms)`,
  ],
  idColumn: "id",
  ageColumn: "resolved_at_ms",
  expiresColumn: "expires_at_ms",
  // A restart ends the Intercept session (held items do not outlive the
  // process), and turning Intercept off ends its history too.
  onOpen: (database) => {
    database.run(`DELETE FROM ${TABLE}`)
  },
  // Removal steps can follow each other closely, and each listener rebuilds
  // a whole snapshot, so listeners run at most once per interval.
  onRemoved: () => {
    if (removalRefresh) return
    removalRefresh = setTimeout(() => {
      removalRefresh = undefined
      for (const listener of removalListeners) {
        try {
          listener()
        } catch (error) {
          consola.warn(
            `[Intercept] Could not refresh dashboards after history removal: ${errorText(error)}`,
          )
        }
      }
    }, REMOVAL_REFRESH_MS)
    removalRefresh.unref()
  },
})

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/**
 * Decodes a stored history row. A damaged one is deleted, so it fails
 * neither the dashboard nor a refresh again.
 */
function decodeRow(
  id: string,
  data: Uint8Array,
): Record<string, unknown> | undefined {
  try {
    const value = unpackJson(data)
    if (!isRecord(value) || value.id !== id)
      throw new Error("not a history item")
    return value
  } catch (error) {
    consola.warn(
      `[Intercept] Dropping damaged history item ${id}: ${errorText(error)}`,
    )
    tryCacheWrite("drop a damaged Intercept history item", (database) => {
      database.query(`DELETE FROM ${TABLE} WHERE id = ?`).run(id)
    })
    return undefined
  }
}

/**
 * Dropped, aborted and timed-out items, and responses outside 2xx, are
 * failures.
 */
function isFailure(item: InterceptPendingItem): boolean {
  if (item.status !== "forwarded") return true
  const status = item.responseStatus
  return (
    item.phase === "response"
    && status !== undefined
    && (status < 200 || status > 299)
  )
}

/** One engine's resolved items, newest first, until they expire. */
export class InterceptHistory {
  private owner = randomUUID()

  /** `onRemoved` runs when the cache itself removed history items. */
  constructor(onRemoved: () => void) {
    removalListeners.add(onRemoved)
  }

  /** Keeps a resolved item, unless the cache cannot: that is only logged. */
  add(item: InterceptPendingItem, resolvedAtMs: number): void {
    const keptMs = isFailure(item) ? FAILED_HISTORY_KEPT_MS : HISTORY_KEPT_MS
    tryCacheWrite("keep an Intercept history item", (database) => {
      const summary = packJson(summarizeItem(item))
      const packed = packJson(item)
      database
        .query(
          `INSERT INTO ${TABLE} (id, owner, resolved_at_ms, expires_at_ms, summary, item) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          item.id,
          this.owner,
          resolvedAtMs,
          resolvedAtMs + keptMs,
          summary,
          packed,
        )
      noteCacheWrite(summary.byteLength + packed.byteLength)
    })
  }

  list(): Array<InterceptItemSummary> {
    const rows = cacheDatabase()
      .query(
        `SELECT id, summary FROM ${TABLE} WHERE owner = ? AND expires_at_ms > ? ORDER BY resolved_at_ms DESC, rowid DESC`,
      )
      .all(this.owner, Date.now()) as Array<{ id: string; summary: Uint8Array }>
    return rows.flatMap((row) => {
      const summary = decodeRow(row.id, row.summary)
      return summary ? [summary as unknown as InterceptItemSummary] : []
    })
  }

  get(id: string): InterceptPendingItem | undefined {
    const row = cacheDatabase()
      .query(
        `SELECT item FROM ${TABLE} WHERE id = ? AND owner = ? AND expires_at_ms > ?`,
      )
      .get(id, this.owner, Date.now()) as { item: Uint8Array } | null
    const item = row ? decodeRow(id, row.item) : undefined
    return item as InterceptPendingItem | undefined
  }

  /**
   * Starts an empty history. Earlier items are hidden at once; deleting them
   * is best effort, since they expire anyway.
   */
  reset(): void {
    const retired = this.owner
    this.owner = randomUUID()
    tryCacheWrite("clear Intercept history", (database) => {
      database.query(`DELETE FROM ${TABLE} WHERE owner = ?`).run(retired)
    })
  }
}
