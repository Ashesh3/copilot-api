import { Badge } from "@astryxdesign/core/Badge"
import { Button } from "@astryxdesign/core/Button"
import { List, ListItem } from "@astryxdesign/core/List"
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@astryxdesign/core/SegmentedControl"
import { HStack } from "@astryxdesign/core/Stack"
import { StatusDot } from "@astryxdesign/core/StatusDot"
import { Text } from "@astryxdesign/core/Text"
import { memo, useEffect, useRef, useState } from "react"

import type {
  InterceptItemSummary,
  InterceptSnapshot,
} from "../../../src/lib/intercept/types"

import { PlayIcon, Trash2Icon, XIcon } from "../icons"
import {
  fmtBytes,
  formatCountdown,
  STATUS_DOT,
  STATUS_LABEL,
  useNow,
} from "../lib/intercept-view"
import { ConfirmButton, RelTime } from "./common"

export type QueueView = "pending" | "recent"

/** Rows rendered at first, and added each time the list nears its end. */
const PAGE_SIZE = 50

interface InterceptQueueRailProps {
  view: QueueView
  onViewChange: (view: QueueView) => void
  pending: Array<InterceptItemSummary>
  recent: Array<InterceptItemSummary>
  selectedId: string | undefined
  onSelect: (id: string) => void
  /** Held items with unsaved local edits. */
  draftIds: ReadonlySet<string>
  stats: InterceptSnapshot["stats"]
  isIntercepting: boolean
  isActing: boolean
  onForwardAll: () => Promise<void>
  onDropAll: () => Promise<void>
  onClearHistory: () => Promise<void>
}

const QueueRow = memo(function QueueRow({
  item,
  isSelected,
  hasDraft,
  clock,
  onSelect,
}: {
  item: InterceptItemSummary
  isSelected: boolean
  hasDraft: boolean
  /**
   * The time the row shows is as of this clock: each second for a held
   * item's countdown, each minute for a resolved item's age.
   */
  clock: number
  onSelect: (id: string) => void
}) {
  // The Autopilot status already accounts for any assistant edits; skip the extra flag.
  const statusLabel =
    item.autopilot && item.status === "forwarded" ?
      "Autopilot"
    : STATUS_LABEL[item.status]
  const flags = [
    hasDraft ? "unsaved edits" : null,
    item.modified && !item.autopilot ? "edited" : null,
    item.assistantStatus === "ready" ? "AI suggestion" : null,
    item.assistantStatus === "running" ? "AI running" : null,
  ].filter((flag) => flag !== null)

  return (
    <ListItem
      isSelected={isSelected}
      onClick={() => onSelect(item.id)}
      label={
        <span className="intercept-row-title">
          <Badge
            variant="neutral"
            label={item.phase === "request" ? "REQ" : "RES"}
          />
          <span className="intercept-mono intercept-ellipsis">
            {item.model ?? item.path}
          </span>
          <span className="intercept-row-time">
            {item.status === "pending" ?
              formatCountdown(item.expiresAtMs - clock)
            : <RelTime ts={item.createdAt} />}
          </span>
        </span>
      }
      description={
        <span className="intercept-row-body">
          <span className="intercept-row-meta">
            <span className="intercept-row-status">
              <StatusDot
                variant={STATUS_DOT[item.status]}
                label={statusLabel}
              />
              {statusLabel}
            </span>
            <span className="intercept-mono">{item.path}</span>
            <span>{fmtBytes(item.bodyBytes)}</span>
            {flags.map((flag) => (
              <span key={flag}>{flag}</span>
            ))}
            {item.assistantStatus === "error" ?
              <span
                className="intercept-row-error"
                title={item.assistantError ?? "AI Assist failed"}
              >
                AI failed
              </span>
            : null}
          </span>
          {item.preview ?
            <span className="intercept-row-preview">{item.preview}</span>
          : null}
        </span>
      }
    />
  )
})

export function InterceptQueueRail({
  view,
  onViewChange,
  pending,
  recent,
  selectedId,
  onSelect,
  draftIds,
  stats,
  isIntercepting,
  isActing,
  onForwardAll,
  onDropAll,
  onClearHistory,
}: InterceptQueueRailProps) {
  const now = useNow()
  const items = view === "pending" ? pending : recent
  const draftCount = pending.filter((item) => draftIds.has(item.id)).length
  const minute = Math.floor(now / 60_000) * 60_000

  // Long lists render a page at a time; nearing the end renders the next.
  // A selected row beyond the page renders on its own after it, never the
  // rows between.
  const [page, setPage] = useState({ view, count: PAGE_SIZE })
  const pageCount = page.view === view ? page.count : PAGE_SIZE
  const shownCount = Math.min(items.length, pageCount)
  const shown = items.slice(0, shownCount)
  const selectedIndex = items.findIndex((item) => item.id === selectedId)
  if (selectedIndex >= shownCount) shown.push(items[selectedIndex])
  const hasMore = shownCount < items.length
  const listRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLDivElement>(null)
  // `hasMore` too: a live list that grows past a page mounts the sentinel
  // without changing `shownCount`.
  useEffect(() => {
    const more = moreRef.current
    if (!more) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting))
          setPage({ view, count: shownCount + PAGE_SIZE })
      },
      { root: listRef.current, rootMargin: "240px 0px" },
    )
    observer.observe(more)
    return () => observer.disconnect()
  }, [hasMore, shownCount, view])

  let emptyText = "Nothing has been intercepted yet."
  if (view === "pending") {
    emptyText =
      isIntercepting ?
        "Waiting for matching traffic."
      : "Intercept is off. Traffic flows straight through."
  }

  return (
    <aside className="intercept-rail" aria-label="Intercepted traffic">
      <div className="intercept-rail-head">
        <SegmentedControl
          label="Traffic list"
          size="sm"
          layout="fill"
          value={view}
          onChange={(next) =>
            onViewChange(next === "recent" ? "recent" : "pending")
          }
        >
          <SegmentedControlItem
            value="pending"
            label={`Queue (${pending.length})`}
          />
          <SegmentedControlItem
            value="recent"
            label={`History (${recent.length})`}
          />
        </SegmentedControl>
      </div>

      <div ref={listRef} className="intercept-rail-list">
        {items.length === 0 ?
          <div className="intercept-rail-empty">
            <Text type="supporting">{emptyText}</Text>
          </div>
        : <List density="compact" hasDividers>
            {shown.map((item) => (
              <QueueRow
                key={item.id}
                item={item}
                isSelected={item.id === selectedId}
                hasDraft={draftIds.has(item.id)}
                clock={item.status === "pending" ? now : minute}
                onSelect={onSelect}
              />
            ))}
          </List>
        }
        {hasMore ?
          <div ref={moreRef} className="intercept-rail-more">
            <Text type="supporting">
              Showing {shown.length} of {items.length}
            </Text>
          </div>
        : null}
      </div>

      <div className="intercept-rail-foot">
        <div className="intercept-stats">
          <strong>{stats.forwardedCount}</strong> forwarded ·{" "}
          <strong>{stats.modifiedCount}</strong> edited ·{" "}
          <strong>{stats.droppedCount}</strong> dropped
        </div>
        {view === "pending" && pending.length > 0 ?
          <HStack gap={2}>
            {draftCount > 0 ?
              <ConfirmButton
                label="Forward all"
                size="sm"
                variant="secondary"
                icon={<PlayIcon />}
                isDisabled={isActing}
                confirmTitle={`Discard unsaved edits on ${draftCount} item${draftCount === 1 ? "" : "s"}?`}
                confirmDescription="Forward all sends each held item as the server has it. Your unsaved edits are not included."
                confirmActionLabel="Forward all"
                onConfirm={onForwardAll}
              />
            : <Button
                label="Forward all"
                size="sm"
                variant="secondary"
                icon={<PlayIcon />}
                isDisabled={isActing}
                onClick={() => void onForwardAll()}
              />
            }
            <ConfirmButton
              label="Drop all"
              size="sm"
              icon={<XIcon />}
              isDisabled={isActing}
              confirmTitle={`Drop ${pending.length} held item${pending.length === 1 ? "" : "s"}?`}
              confirmDescription="Each client receives an error instead of the upstream response. This can't be undone."
              confirmActionLabel="Drop all"
              onConfirm={onDropAll}
            />
          </HStack>
        : null}
        {view === "recent" && recent.length > 0 ?
          <HStack gap={2}>
            <ConfirmButton
              label="Clear history"
              size="sm"
              variant="secondary"
              icon={<Trash2Icon />}
              confirmTitle="Clear intercept history?"
              confirmDescription="Removes resolved items from this list now. They are otherwise kept for 10 minutes (failures for 1 hour) and cleared when Intercept is turned off. Held items are not affected."
              confirmActionLabel="Clear history"
              onConfirm={onClearHistory}
            />
          </HStack>
        : null}
      </div>
    </aside>
  )
}
