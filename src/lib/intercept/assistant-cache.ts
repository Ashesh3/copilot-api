import type { Database } from "bun:sqlite"

import { createHash, randomUUID } from "node:crypto"

import {
  cacheDatabase,
  defineCacheTable,
  noteCacheWrite,
  packJson,
  tryCacheWrite,
  unpackJson,
} from "~/lib/cache-database"

import type { AssistantDiffOp, CanonicalItem } from "./types"

const TABLE = "intercept_assist_cache"

/**
 * One row per generation and `scope:key` entry: the operations remembered
 * for it (compressed; null when none), whether they were seeded from an
 * accepted response rather than decided by a model run, and whether the
 * entry was shown to the model as read-only context.
 */
defineCacheTable({
  name: TABLE,
  schema: [
    `CREATE TABLE ${TABLE} (generation TEXT NOT NULL, entry TEXT NOT NULL, written_at_ms INTEGER NOT NULL, operations BLOB, seeded INTEGER NOT NULL DEFAULT 0, shown INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (generation, entry))`,
    `CREATE INDEX ${TABLE}_age ON ${TABLE} (written_at_ms)`,
  ],
  idColumn: "entry",
  ageColumn: "written_at_ms",
  // Every generation belongs to an Intercept session, which a restart ends.
  onOpen: (database) => {
    database.run(`DELETE FROM ${TABLE}`)
  },
})

/** Stands for the item an operation belongs to while it sits in the cache. */
const SELF = ""

/** The cache key of operations inserted at the very start of an item list. */
export const START_KEY = "start"

function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url")
}

/**
 * Each item's identity across held items: its content, plus which repeat of
 * that content it is, so a second identical message is not mistaken for the
 * first. A conversation that grows keeps the keys of its earlier items.
 */
export function itemCacheKeys(
  items: ReadonlyArray<CanonicalItem>,
): Array<string> {
  const seen = new Map<string, number>()
  return items.map((item) => {
    const fingerprint = digest(
      JSON.stringify([
        item.kind,
        item.messageType ?? item.kind,
        item.role ?? "",
        item.toolName ?? "",
        item.toolCallId ?? "",
        item.opaque ? item.label : "",
        item.toolArguments ?? "",
        item.content,
      ]),
    )
    const occurrence = seen.get(fingerprint) ?? 0
    seen.set(fingerprint, occurrence + 1)
    return `${fingerprint}#${occurrence}`
  })
}

/**
 * Everything that changes what the assistant would answer for an item, and
 * where the answer may be reused: one client conversation, one direction, one
 * wire protocol. Results never cross conversations, so one client's edits
 * cannot reach another client's identical message.
 */
export function assistantCacheScope(settings: {
  model: string
  reasoningEffort: string
  systemPrompt: string
  instruction: string
  messageKinds: ReadonlyArray<string>
  messageTypes?: ReadonlyArray<string>
  conversation: string
  phase: string
  protocol: string
}): string {
  return digest(
    JSON.stringify([
      settings.model,
      settings.reasoningEffort,
      settings.systemPrompt,
      settings.instruction,
      [...settings.messageKinds].sort(),
      settings.messageTypes === undefined ?
        null
      : [...settings.messageTypes].sort(),
      settings.conversation,
      settings.phase,
      settings.protocol,
    ]),
  )
}

/** `operations` with `itemId` replaced by a placeholder, or the reverse. */
function readdress(
  operations: ReadonlyArray<AssistantDiffOp>,
  from: string,
  to: string,
): Array<AssistantDiffOp> {
  return operations.map((op) => {
    if (op.op === "insert_after") {
      return op.afterId === from ? { ...op, afterId: to } : { ...op }
    }
    return op.id === from ? { ...op, id: to } : { ...op }
  })
}

export interface RememberedDecision {
  operations: Array<AssistantDiffOp>
  /**
   * Seeded from a response the operator accepted, not decided by a model
   * run, so no start insertions were decided with it.
   */
  seeded: boolean
}

/**
 * What AI Assist already decided for items during one Intercept session, so a
 * conversation that grows sends only its new items to the model. Results are
 * kept per item and scope (settings plus conversation, phase and protocol)
 * in the cache database, under this instance's generation. The engine
 * discards the cache and starts a new one when Intercept turns off or the
 * assistant settings change, so a run still in flight that writes into the
 * old one creates nothing.
 */
export class AssistantSessionCache {
  private readonly generation = randomUUID()
  private discarded = false

  get size(): number {
    const row = cacheDatabase()
      .query(
        `SELECT COUNT(*) AS count FROM ${TABLE} WHERE generation = ? AND operations IS NOT NULL`,
      )
      .get(this.generation) as { count: number }
    return row.count
  }

  /**
   * The decision remembered for an item, its operations addressed to
   * `itemId`. Undefined when nothing is remembered; no operations is a
   * decision to change nothing.
   */
  lookup(
    scope: string,
    key: string,
    itemId: string | null,
  ): RememberedDecision | undefined {
    const row = cacheDatabase()
      .query(
        `SELECT operations, seeded FROM ${TABLE} WHERE generation = ? AND entry = ? AND operations IS NOT NULL`,
      )
      .get(this.generation, `${scope}:${key}`) as {
      operations: Uint8Array
      seeded: number
    } | null
    if (!row) return undefined
    const operations = unpackJson(row.operations) as Array<AssistantDiffOp>
    return {
      operations:
        itemId === null ? operations : readdress(operations, SELF, itemId),
      seeded: row.seeded === 1,
    }
  }

  /** Remember the operations a model run decided for an item (none is a decision too). */
  remember(
    scope: string,
    key: string,
    decision: {
      itemId: string | null
      operations: ReadonlyArray<AssistantDiffOp>
    },
  ): void {
    const { itemId, operations } = decision
    const packed = packJson(
      itemId === null ? operations : readdress(operations, itemId, SELF),
    )
    this.write("remember an AI Assist result", (database) => {
      database
        .query(
          `INSERT INTO ${TABLE} (generation, entry, written_at_ms, operations) VALUES (?, ?, ?, ?) ON CONFLICT (generation, entry) DO UPDATE SET operations = excluded.operations, seeded = 0, written_at_ms = excluded.written_at_ms`,
        )
        .run(this.generation, `${scope}:${key}`, Date.now(), packed)
      noteCacheWrite(packed.byteLength)
    })
  }

  /**
   * Seed `items` that `settled` picks as handled with nothing left to
   * change, unless they already have a result. Keys count repeats across the
   * whole list, as a later held item's keys will.
   */
  rememberSettled(
    scope: string,
    items: ReadonlyArray<CanonicalItem>,
    settled: (item: CanonicalItem, key: string) => boolean,
  ): void {
    const keys = itemCacheKeys(items)
    const none = packJson([])
    this.write("remember settled AI Assist items", (database) => {
      const statement = database.query(
        `INSERT INTO ${TABLE} (generation, entry, written_at_ms, operations, seeded) VALUES (?, ?, ?, ?, 1) ON CONFLICT (generation, entry) DO UPDATE SET operations = excluded.operations, seeded = 1, written_at_ms = excluded.written_at_ms WHERE ${TABLE}.operations IS NULL`,
      )
      const now = Date.now()
      database.transaction(() => {
        for (const [index, item] of items.entries()) {
          const key = keys[index]
          if (settled(item, key)) {
            statement.run(this.generation, `${scope}:${key}`, now, none)
          }
        }
      })()
    })
  }

  wasShown(scope: string, key: string): boolean {
    const row = cacheDatabase()
      .query(
        `SELECT 1 AS shown FROM ${TABLE} WHERE generation = ? AND entry = ? AND shown = 1`,
      )
      .get(this.generation, `${scope}:${key}`)
    return row !== null
  }

  markShown(scope: string, keys: ReadonlyArray<string>): void {
    if (keys.length === 0) return
    this.write("remember AI Assist context", (database) => {
      const statement = database.query(
        `INSERT INTO ${TABLE} (generation, entry, written_at_ms, shown) VALUES (?, ?, ?, 1) ON CONFLICT (generation, entry) DO UPDATE SET shown = 1`,
      )
      const now = Date.now()
      database.transaction(() => {
        for (const key of keys) {
          statement.run(this.generation, `${scope}:${key}`, now)
        }
      })()
    })
  }

  /** End this generation: its records are deleted and later writes create none. */
  discard(): void {
    this.discarded = true
    tryCacheWrite("discard AI Assist results", (database) => {
      database
        .query(`DELETE FROM ${TABLE} WHERE generation = ?`)
        .run(this.generation)
    })
  }

  private write(label: string, write: (database: Database) => void): void {
    if (this.discarded) return
    tryCacheWrite(label, write)
  }
}
