import { Banner } from "@astryxdesign/core/Banner"
import { useState } from "react"

import { get } from "../lib/api"
import { usePolling } from "../lib/usePolling"

interface CacheStatus {
  usedBytes: number
  maxBytes: number
  warningBytes: number
  nearLimit: boolean
  evictedRecords: number
}

const POLL_INTERVAL_MS = 60_000

function gigabytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

/** Warns on every page once the cache database nears the size where it evicts. */
export function CacheStorageWarning() {
  const [status, setStatus] = useState<CacheStatus>()

  usePolling(
    async () => {
      try {
        setStatus(await get<CacheStatus>("/dashboard/api/cache"))
      } catch {
        // Keep the last answer: each page reports its own load failures.
      }
    },
    POLL_INTERVAL_MS,
    [],
  )

  if (!status?.nearLimit) return null
  const limit = gigabytes(status.maxBytes)
  const evicted =
    status.evictedRecords > 0 ?
      ` ${status.evictedRecords.toLocaleString()} records were removed since the gateway started.`
    : ""
  return (
    <Banner
      container="section"
      status="warning"
      title="Cache database is nearly full"
      description={`It uses ${gigabytes(status.usedBytes)} of ${limit}. Above ${limit}, the oldest LLM Debug captures and Intercept records are removed automatically.${evicted}`}
    />
  )
}
