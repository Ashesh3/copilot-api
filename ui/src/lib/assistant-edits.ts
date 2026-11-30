import type {
  AssistantDiffOp,
  CanonicalItem,
} from "../../../src/lib/intercept/types"

/** Text an item is reviewed and edited by: tool calls by their arguments. */
export function itemText(item: CanonicalItem): string {
  return item.kind === "tool_call" && !item.opaque ?
      (item.toolArguments ?? item.content)
    : item.content
}

/**
 * Why an edit's `find` text would be refused in `text`, mirroring the server's
 * `applyTextEdit`: it must occur exactly once, overlapping matches included.
 */
function editMatchProblem(text: string, find: string): string | undefined {
  const first = find ? text.indexOf(find) : -1
  if (first === -1) return "text not found in item"
  return text.includes(find, first + 1) ?
      "text matches more than once"
    : undefined
}

/**
 * Items whose edits depend on each other. Edits to one item apply in order,
 * each to the text the earlier ones left, so a later edit can depend on an
 * earlier one: it finds text that edit wrote, or text it overlaps. An item's
 * edits are independent when each matches exactly once in the item's current
 * text, apart from the others, and no replace rewrites the item: then any
 * subset changes the same places the whole set would, or the server refuses
 * it for a repeated match, never a different occurrence.
 */
function dependentEditTargets(
  operations: ReadonlyArray<AssistantDiffOp>,
  items: ReadonlyArray<CanonicalItem>,
): Set<string> {
  const spans = new Map<string, Array<{ start: number; end: number }>>()
  const dependent = new Set<string>()
  for (const op of operations) {
    if (op.op === "replace") dependent.add(op.id)
    if (op.op !== "edit") continue
    const item = items.find((entry) => entry.id === op.id)
    const text = item ? itemText(item) : ""
    if (!item || editMatchProblem(text, op.find) !== undefined) {
      dependent.add(op.id)
      continue
    }
    const start = text.indexOf(op.find)
    const end = start + op.find.length
    const taken = spans.get(op.id) ?? []
    if (taken.some((span) => start < span.end && span.start < end))
      dependent.add(op.id)
    taken.push({ start, end })
    spans.set(op.id, taken)
  }
  return dependent
}

/**
 * The selection group of each operation, by the index of the group's first
 * operation: toggling one toggles its whole group. Dependent edits to one
 * item form a group; every other operation is its own.
 */
export function selectionGroups(
  operations: ReadonlyArray<AssistantDiffOp>,
  items: ReadonlyArray<CanonicalItem>,
): Array<number> {
  const dependent = dependentEditTargets(operations, items)
  const first = new Map<string, number>()
  return operations.map((op, index) => {
    if (op.op !== "edit" || !dependent.has(op.id)) return index
    const group = first.get(op.id) ?? index
    first.set(op.id, group)
    return group
  })
}

/**
 * Match notes per operation, evaluated the way the server applies them: in
 * order, each edit against the text the preceding selected operations on the
 * same item left. Deselected edits are checked but do not change the text;
 * once a selected edit fails, the server rejects the set, so later edits on
 * that item are not checked further.
 */
export function editMatchNotes(
  operations: ReadonlyArray<AssistantDiffOp>,
  selected: ReadonlyArray<boolean>,
  items: ReadonlyArray<CanonicalItem>,
): Array<string> {
  // Text per item after the selected operations so far; `null` once an edit failed.
  const texts = new Map<string, string | null>()
  const textOf = (id: string): string | null | undefined => {
    if (texts.has(id)) return texts.get(id)
    const item = items.find((entry) => entry.id === id)
    return item ? itemText(item) : undefined
  }

  return operations.map((op, index) => {
    if (op.op === "replace") {
      const text = textOf(op.id)
      const item = items.find((entry) => entry.id === op.id)
      const next =
        item?.kind === "tool_call" ?
          (op.toolArguments ?? op.content)
        : op.content
      if (selected[index] && text !== null && next !== undefined) {
        texts.set(op.id, next)
      }
      return ""
    }
    if (op.op !== "edit") return ""
    const text = textOf(op.id)
    if (text === undefined) return ""
    if (text === null) return " · blocked by an earlier failing edit"
    const problem = editMatchProblem(text, op.find)
    if (selected[index]) {
      texts.set(
        op.id,
        problem === undefined ? text.replace(op.find, () => op.replace) : null,
      )
    }
    return problem === undefined ? "" : ` · ${problem}`
  })
}
