import { Badge } from "@astryxdesign/core/Badge"
import { Button } from "@astryxdesign/core/Button"
import { Selector } from "@astryxdesign/core/Selector"
import { HStack } from "@astryxdesign/core/Stack"
import { Text } from "@astryxdesign/core/Text"
import { TextArea } from "@astryxdesign/core/TextArea"
import { TextInput } from "@astryxdesign/core/TextInput"
import { useVirtualizer } from "@tanstack/react-virtual"
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"

import type {
  CanonicalItem,
  CanonicalItemKind,
} from "../../../src/lib/intercept/types"

import {
  ChevronDownIcon,
  ChevronUpIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
} from "../icons"
import { KIND_LABEL } from "../lib/intercept-view"
import { IconAction, RowActions } from "./common"

interface StructuredMessageEditorProps {
  items: Array<CanonicalItem>
  /**
   * Items as the server holds them. An item whose ID and kind both match one
   * of these is an original node; anything else is new to the server.
   */
  originalItems?: ReadonlyArray<CanonicalItem>
  readOnly: boolean
  editable: boolean
  /** Keeps the fields visible but inert, e.g. while a save is in flight. */
  isDisabled?: boolean
  onChange?: (next: Array<CanonicalItem>) => void
}

const EDITABLE_KINDS: Array<Exclude<CanonicalItemKind, "other">> = [
  "system",
  "developer",
  "user",
  "assistant",
  "thinking",
  "tool_call",
  "tool_result",
]

const KIND_OPTIONS = EDITABLE_KINDS.map((kind) => ({
  label: KIND_LABEL[kind],
  value: kind,
}))

/** Rows rendered beyond the visible ones, so a quick scroll shows content. */
const OVERSCAN = 4
const ROW_CHROME_PX = 64
const LINE_PX = 21
const WRAP_CHARS = 110

function roleForKind(kind: CanonicalItemKind): string {
  if (kind === "tool_call" || kind === "thinking") return "assistant"
  if (kind === "tool_result") return "tool"
  return kind
}

/** Text an item is read, edited, and found by: tool calls by their arguments. */
function itemText(item: CanonicalItem): string {
  return item.kind === "tool_call" && !item.opaque ?
      (item.toolArguments ?? item.content)
    : item.content
}

/** Newlines in `text`, counting no further than `cap`. */
function lineCount(text: string, cap: number): number {
  let lines = 1
  for (
    let at = text.indexOf("\n");
    at !== -1 && lines < cap;
    at = text.indexOf("\n", at + 1)
  )
    lines += 1
  return lines
}

/** Grow with the content, within a sensible band, so short turns stay compact. */
function rowsFor(text: string, max: number): number {
  return Math.min(max, Math.max(2, lineCount(text, max) + 1))
}

/** A first guess at a row's height; each row is measured once it renders. */
function estimateRowHeight(item: CanonicalItem, canEdit: boolean): number {
  const text = itemText(item)
  if (canEdit && !item.opaque) {
    const rows = rowsFor(text, item.kind === "tool_call" ? 14 : 18)
    const fields = item.kind === "tool_call" ? 84 : 16
    return ROW_CHROME_PX + fields + rows * LINE_PX
  }
  const lines = Math.max(
    lineCount(text, 2000),
    Math.ceil(text.length / WRAP_CHARS),
  )
  return ROW_CHROME_PX + lines * LINE_PX
}

const lowered = new WeakMap<CanonicalItem, string>()

/** Everything a search may match in an item, lowercased once per item. */
function searchText(item: CanonicalItem): string {
  let text = lowered.get(item)
  if (text === undefined) {
    text = [item.label, item.toolName, item.toolCallId, item.id, itemText(item)]
      .filter(Boolean)
      .join("\n")
      .toLowerCase()
    lowered.set(item, text)
  }
  return text
}

function MessageText({ item }: { item: CanonicalItem }) {
  const isMono =
    item.opaque === true
    || item.kind === "tool_call"
    || item.kind === "tool_result"
  // Opaque content is a short placeholder such as "[image]", never the raw node.
  const text = itemText(item)
  return (
    <pre
      className={
        isMono ? "intercept-message-text is-mono" : "intercept-message-text"
      }
    >
      {text || "(empty)"}
    </pre>
  )
}

interface MessageRowProps {
  item: CanonicalItem
  index: number
  canEdit: boolean
  /** Not an original node: the server writes it, and needs its call ID. */
  isNew: boolean
  isDisabled: boolean
  onUpdate: (index: number, patch: Partial<CanonicalItem>) => void
  onInsertAfter: (index: number) => void
  onRemove: (index: number) => void
}

/** One message. Rows keep their identity across edits, so only a changed row re-renders. */
const MessageRow = memo(function MessageRow({
  item,
  index,
  canEdit,
  isNew,
  isDisabled,
  onUpdate,
  onInsertAfter,
  onRemove,
}: MessageRowProps) {
  const isEditable = canEdit && !item.opaque

  const renderContent = () => {
    // Opaque nodes are preserved verbatim; they can be removed, never rewritten.
    if (!isEditable) return <MessageText item={item} />
    // Original nodes keep the call ID they were sent with. The server writes
    // inserted ones (and ones whose kind changed) as new nodes, which need it.
    if (item.kind === "tool_call") {
      return (
        <>
          <HStack gap={2} wrap="wrap">
            <TextInput
              className="intercept-mono-field"
              label="Tool name"
              size="sm"
              width={280}
              isRequired
              isDisabled={isDisabled}
              value={item.toolName ?? ""}
              onChange={(toolName) =>
                onUpdate(index, { toolName, label: `Tool call: ${toolName}` })
              }
            />
            {isNew ?
              <TextInput
                className="intercept-mono-field"
                label="Call ID"
                description="Leave empty to generate one."
                size="sm"
                width={280}
                isOptional
                isDisabled={isDisabled}
                value={item.toolCallId ?? ""}
                onChange={(toolCallId) => onUpdate(index, { toolCallId })}
              />
            : null}
          </HStack>
          <TextArea
            className="intercept-mono-field"
            label="Arguments (JSON)"
            rows={rowsFor(item.toolArguments ?? item.content, 14)}
            isDisabled={isDisabled}
            value={item.toolArguments ?? item.content}
            onChange={(value) =>
              onUpdate(index, { toolArguments: value, content: value })
            }
          />
        </>
      )
    }
    const contentField = (
      <TextArea
        className={
          item.kind === "tool_result" ? "intercept-mono-field" : undefined
        }
        label={`${KIND_LABEL[item.kind]} content`}
        isLabelHidden
        rows={rowsFor(item.content, 18)}
        isDisabled={isDisabled}
        value={item.content}
        onChange={(content) => onUpdate(index, { content })}
      />
    )
    if (item.kind !== "tool_result" || !isNew) return contentField
    return (
      <>
        <TextInput
          className="intercept-mono-field"
          label="Tool call ID"
          description="The ID of the tool call this result answers."
          size="sm"
          width={280}
          isRequired
          isDisabled={isDisabled}
          value={item.toolCallId ?? ""}
          onChange={(toolCallId) => onUpdate(index, { toolCallId })}
        />
        {contentField}
      </>
    )
  }

  return (
    <>
      <div className="intercept-message-head">
        <div className="intercept-message-id">
          {isEditable ?
            <Selector
              label="Message kind"
              isLabelHidden
              size="sm"
              width={140}
              isDisabled={isDisabled}
              value={item.kind}
              options={KIND_OPTIONS}
              onChange={(value) => {
                const kind = value as CanonicalItemKind
                onUpdate(index, {
                  kind,
                  role: roleForKind(kind),
                  label: KIND_LABEL[kind],
                })
              }}
            />
          : <Badge variant="neutral" label={KIND_LABEL[item.kind]} />}
          {item.kind === "tool_call" && item.toolName ?
            <code>{item.toolName}</code>
          : null}
          <code>{item.id}</code>
          {item.toolCallId ?
            <span>
              call <code>{item.toolCallId}</code>
            </span>
          : null}
          {item.opaque ?
            <span>read-only, kept as sent</span>
          : null}
        </div>
        {canEdit ?
          <RowActions>
            <IconAction
              label="Insert message below"
              icon={<PlusIcon />}
              isDisabled={isDisabled}
              onClick={() => onInsertAfter(index)}
            />
            <IconAction
              label="Remove message"
              icon={<Trash2Icon />}
              isDisabled={isDisabled}
              onClick={() => onRemove(index)}
            />
          </RowActions>
        : null}
      </div>
      {renderContent()}
    </>
  )
})

/**
 * The messages of a held or resolved item. Payloads can hold thousands of
 * messages, so only the rows in and near view are rendered, measured as they
 * appear; scrolling renders the rest. Browser find cannot see unrendered rows,
 * so the list has its own find.
 */
export function StructuredMessageEditor({
  items,
  originalItems,
  readOnly,
  editable,
  isDisabled = false,
  onChange,
}: StructuredMessageEditorProps) {
  const canEdit = !readOnly && editable && onChange !== undefined
  const originalKinds = useMemo(
    () => new Map(originalItems?.map((item) => [item.id, item.kind])),
    [originalItems],
  )

  // Row callbacks read the latest list, so they keep one identity and an edit
  // re-renders only the row it changed.
  const latest = useRef({ items, onChange })
  useLayoutEffect(() => {
    latest.current = { items, onChange }
  })
  const update = useCallback((index: number, patch: Partial<CanonicalItem>) => {
    const { items: current, onChange: emit } = latest.current
    emit?.(
      current.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    )
  }, [])
  const insertAfter = useCallback((index: number) => {
    const { items: current, onChange: emit } = latest.current
    const next = [...current]
    next.splice(index + 1, 0, {
      id: crypto.randomUUID(),
      kind: "user",
      role: "user",
      label: KIND_LABEL.user,
      content: "",
    })
    emit?.(next)
  }, [])
  const remove = useCallback((index: number) => {
    const { items: current, onChange: emit } = latest.current
    emit?.(current.filter((_, i) => i !== index))
  }, [])

  const scrollRef = useRef<HTMLDivElement>(null)
  const getItemKey = useCallback((index: number) => items[index].id, [items])
  const estimateSize = useCallback(
    (index: number) => estimateRowHeight(items[index], canEdit),
    [items, canEdit],
  )
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize,
    getItemKey,
    overscan: OVERSCAN,
  })

  const [query, setQuery] = useState("")
  const [cursor, setCursor] = useState(0)
  const needle = query.trim().toLowerCase()
  const matches = useMemo(
    () =>
      needle ?
        items.flatMap((item, index) =>
          searchText(item).includes(needle) ? [index] : [],
        )
      : [],
    [items, needle],
  )
  const matchIndex =
    matches.length > 0 ? Math.min(cursor, matches.length - 1) : -1
  const currentMatch = matchIndex === -1 ? undefined : matches[matchIndex]

  // Scroll only after the operator searches or steps through matches, never
  // because an edit moved the matches.
  const pendingJump = useRef(false)
  useEffect(() => {
    if (!pendingJump.current) return
    pendingJump.current = false
    if (currentMatch !== undefined)
      virtualizer.scrollToIndex(currentMatch, { align: "start" })
  })
  const step = (delta: number) => {
    if (matches.length === 0) return
    pendingJump.current = true
    setCursor((matchIndex + delta + matches.length) % matches.length)
  }

  if (items.length === 0) {
    return (
      <div className="intercept-messages-empty">
        <Text type="supporting">This payload has no messages.</Text>
        {canEdit ?
          <Button
            label="Add message"
            size="sm"
            variant="secondary"
            icon={<PlusIcon />}
            isDisabled={isDisabled}
            onClick={() => insertAfter(-1)}
          />
        : null}
      </div>
    )
  }

  let countText = `${items.length} message${items.length === 1 ? "" : "s"}`
  if (needle) {
    countText =
      matches.length > 0 ?
        `${matchIndex + 1} of ${matches.length}`
      : "No matches"
  }

  return (
    <>
      <div className="intercept-messages-tools">
        <TextInput
          label="Find in messages"
          isLabelHidden
          placeholder="Find in messages"
          size="sm"
          width={260}
          startIcon={SearchIcon}
          hasClear
          value={query}
          onChange={(value) => {
            pendingJump.current = true
            setQuery(value)
            setCursor(0)
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return
            event.preventDefault()
            step(event.shiftKey ? -1 : 1)
          }}
        />
        <span className="intercept-messages-count" aria-live="polite">
          {countText}
        </span>
        {needle ?
          <RowActions>
            <IconAction
              label="Previous match"
              icon={<ChevronUpIcon />}
              isDisabled={matches.length === 0}
              onClick={() => step(-1)}
            />
            <IconAction
              label="Next match"
              icon={<ChevronDownIcon />}
              isDisabled={matches.length === 0}
              onClick={() => step(1)}
            />
          </RowActions>
        : null}
      </div>
      <div ref={scrollRef} className="intercept-messages-scroll">
        <div
          className="intercept-messages"
          role="list"
          aria-label="Messages"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {virtualizer.getVirtualItems().map((row) => {
            const item = items[row.index]
            let className = "intercept-message"
            if (row.index === items.length - 1) className += " is-last"
            if (row.index === currentMatch) className += " is-match"
            return (
              <div
                key={row.key}
                ref={virtualizer.measureElement}
                data-index={row.index}
                role="listitem"
                aria-posinset={row.index + 1}
                aria-setsize={items.length}
                className={className}
                style={{ transform: `translateY(${row.start}px)` }}
              >
                <MessageRow
                  item={item}
                  index={row.index}
                  canEdit={canEdit}
                  isNew={originalKinds.get(item.id) !== item.kind}
                  isDisabled={isDisabled}
                  onUpdate={update}
                  onInsertAfter={insertAfter}
                  onRemove={remove}
                />
              </div>
            )
          })}
        </div>
      </div>
    </>
  )
}
