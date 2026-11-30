import { Badge } from "@astryxdesign/core/Badge"
import { Banner } from "@astryxdesign/core/Banner"
import { Button } from "@astryxdesign/core/Button"
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput"
import { HStack } from "@astryxdesign/core/Stack"
import { Text } from "@astryxdesign/core/Text"
import { useState } from "react"

import type {
  AssistantDiffOp,
  AssistantSuggestion,
  CanonicalItem,
} from "../../../src/lib/intercept/types"

import { CheckIcon, XIcon } from "../icons"
import {
  editMatchNotes,
  itemText,
  selectionGroups,
} from "../lib/assistant-edits"
import { KIND_LABEL } from "../lib/intercept-view"

/**
 * Body of `POST /items/:id/assistant/apply`. The server refuses (409) unless
 * the suggestion is still current and the item is still at its revision.
 */
export interface AssistantApplyRequest {
  suggestionId: string
  revision: number
  operations: Array<AssistantDiffOp>
}

interface InterceptDiffViewerProps {
  suggestion: AssistantSuggestion
  currentItems: ReadonlyArray<CanonicalItem>
  readOnly: boolean
  /** False while the operator has unsaved manual edits the suggestion did not see. */
  canApply: boolean
  isApplying: boolean
  /** Applies the selected operations of the suggestion this viewer shows. */
  onApply: (request: AssistantApplyRequest) => void
  onReject: () => void
}

const OP_LABEL: Record<AssistantDiffOp["op"], string> = {
  edit: "Edit",
  replace: "Replace",
  delete: "Delete",
  insert_after: "Insert",
}

/** Executable identity of a tool item; changes here alter what the client runs. */
interface ToolFacts {
  toolName?: string
  toolCallId?: string
}

function DiffSide({
  tone,
  label,
  text,
  facts,
}: {
  tone: "before" | "after"
  label: string
  text: string
  facts?: ToolFacts
}) {
  return (
    <div className={`intercept-diff-side is-${tone}`}>
      <div className="intercept-diff-label">{label}</div>
      {facts?.toolName || facts?.toolCallId ?
        <div className="intercept-diff-facts">
          {facts.toolName ?
            <span>
              tool <code>{facts.toolName}</code>
            </span>
          : null}
          {facts.toolCallId ?
            <span>
              call <code>{facts.toolCallId}</code>
            </span>
          : null}
        </div>
      : null}
      <pre>{text}</pre>
    </div>
  )
}

function OpDiff({
  op,
  target,
}: {
  op: AssistantDiffOp
  target: CanonicalItem | undefined
}) {
  const targetText = target ? itemText(target) : "(item not found)"
  if (op.op === "delete") {
    return (
      <div className="intercept-diff is-single">
        <DiffSide
          tone="before"
          label="Removed"
          text={targetText}
          facts={target}
        />
      </div>
    )
  }
  if (op.op === "edit") {
    return (
      <div className="intercept-diff">
        <DiffSide tone="before" label="Removed" text={op.find} facts={target} />
        <DiffSide tone="after" label="Added" text={op.replace} />
      </div>
    )
  }
  if (op.op === "insert_after") {
    return (
      <div className="intercept-diff is-single">
        <DiffSide
          tone="after"
          label="Added"
          text={op.toolArguments ?? op.content}
          facts={op}
        />
      </div>
    )
  }
  return (
    <div className="intercept-diff">
      <DiffSide tone="before" label="Before" text={targetText} facts={target} />
      <DiffSide
        tone="after"
        label="After"
        text={op.toolArguments ?? op.content ?? (target ? targetText : "")}
        facts={{
          toolName: op.toolName ?? target?.toolName,
          toolCallId: target?.toolCallId,
        }}
      />
    </div>
  )
}

/** Remount with `key={suggestion.id}` so the selection resets per suggestion. */
export function InterceptDiffViewer({
  suggestion,
  currentItems,
  readOnly,
  canApply,
  isApplying,
  onApply,
  onReject,
}: InterceptDiffViewerProps) {
  const [selected, setSelected] = useState<Array<boolean>>(() =>
    suggestion.operations.map(() => true),
  )
  const selectedOps = suggestion.operations.filter(
    (_, index) => selected[index],
  )
  const matchNotes = editMatchNotes(
    suggestion.operations,
    selected,
    currentItems,
  )
  const groups = selectionGroups(suggestion.operations, currentItems)
  const groupSizes = new Map<number, number>()
  for (const group of groups) {
    groupSizes.set(group, (groupSizes.get(group) ?? 0) + 1)
  }
  const opCount = suggestion.operations.length
  const reusedItems = suggestion.reusedItemCount

  return (
    <section className="intercept-suggestion" aria-label="AI suggestion">
      <div className="intercept-suggestion-head">
        <div className="intercept-detail-title">
          <Text weight="semibold">{suggestion.summary}</Text>
          <Text type="supporting">
            <span className="intercept-mono">{suggestion.model}</span> ·{" "}
            {suggestion.durationMs} ms · {opCount} change
            {opCount === 1 ? "" : "s"}
          </Text>
          {reusedItems > 0 ?
            <Text type="supporting">
              Reused results for {reusedItems} item
              {reusedItems === 1 ? "" : "s"} handled earlier in this session
            </Text>
          : null}
        </div>
        {readOnly ? null : (
          <HStack gap={2}>
            <Button
              label={opCount === 0 ? "Dismiss" : "Reject"}
              size="sm"
              variant="ghost"
              icon={<XIcon />}
              isDisabled={isApplying}
              onClick={onReject}
            />
            {opCount > 0 ?
              <Button
                label={
                  selectedOps.length === opCount ?
                    "Apply changes"
                  : `Apply ${selectedOps.length} of ${opCount}`
                }
                size="sm"
                variant="secondary"
                icon={<CheckIcon />}
                isLoading={isApplying}
                isDisabled={!canApply || selectedOps.length === 0}
                onClick={() =>
                  onApply({
                    suggestionId: suggestion.id,
                    revision: suggestion.revision,
                    operations: selectedOps,
                  })
                }
              />
            : null}
          </HStack>
        )}
      </div>

      {!readOnly && !canApply ?
        <Banner
          status="info"
          title="You have unsaved edits"
          description="Discard or forward them first. The suggestion targets the payload as the assistant read it."
        />
      : null}

      {opCount === 0 ?
        <Banner
          status="info"
          title="No changes suggested"
          description="The assistant found nothing to change for your scenario."
        />
      : <ol className="intercept-ops">
          {suggestion.operations.map((op, index) => {
            const target =
              op.op === "insert_after" ?
                undefined
              : currentItems.find((entry) => entry.id === op.id)
            return (
              // Operations have no ids and never reorder; the viewer remounts per suggestion.
              // eslint-disable-next-line @eslint-react/no-array-index-key
              <li key={`${op.op}-${index}`} className="intercept-op">
                <div className="intercept-op-head">
                  {readOnly ? null : (
                    <CheckboxInput
                      label={`Apply change ${index + 1}`}
                      isLabelHidden
                      value={selected[index]}
                      onChange={(checked) =>
                        setSelected((prev) =>
                          prev.map((value, i) =>
                            groups[i] === groups[index] ? checked : value,
                          ),
                        )
                      }
                    />
                  )}
                  <Text weight="semibold">{OP_LABEL[op.op]}</Text>
                  {index < suggestion.reusedOperationCount ?
                    <Badge variant="neutral" label="Reused" />
                  : null}
                  {op.op === "insert_after" ?
                    <Text type="supporting">
                      {KIND_LABEL[op.kind]}{" "}
                      {op.afterId ?
                        <>
                          after <code>{op.afterId}</code>
                        </>
                      : "at start"}
                    </Text>
                  : <Text type="supporting">
                      <code>{op.id}</code>
                      {target ?
                        ` · ${target.label || KIND_LABEL[target.kind]}`
                      : " · not found"}
                      {matchNotes[index]}
                      {(groupSizes.get(groups[index]) ?? 0) > 1 ?
                        " · selected together with this item's other edits"
                      : null}
                      {(
                        op.op === "replace"
                        && op.toolName !== undefined
                        && op.toolName !== target?.toolName
                      ) ?
                        <>
                          {" · renames "}
                          <code>{target?.toolName ?? "(none)"}</code>
                          {" → "}
                          <code>{op.toolName}</code>
                        </>
                      : null}
                    </Text>
                  }
                  {op.reason ?
                    <span className="intercept-op-reason">{op.reason}</span>
                  : null}
                </div>
                <OpDiff op={op} target={target} />
              </li>
            )
          })}
        </ol>
      }
    </section>
  )
}
