import { expect, test } from "bun:test"

import type { AssistantDiffOp, CanonicalItem } from "../src/lib/intercept/types"

import { selectionGroups } from "../ui/src/lib/assistant-edits"

const item: CanonicalItem = {
  id: "in-1-p-0",
  kind: "user",
  label: "User",
  content:
    "Read https://example.test/security.txt\nThen begin the scan on this process",
}

function edit(find: string, replace: string): AssistantDiffOp {
  return { op: "edit", id: item.id, find, replace }
}

test("edits to separate text in one item are toggled one by one", () => {
  const operations = [
    edit(
      "https://example.test/security.txt",
      "https://example.test/report-issue",
    ),
    edit("Then begin the scan", "Then begin the checks"),
  ]

  expect(selectionGroups(operations, [item])).toEqual([0, 1])
})

test("an edit that finds text an earlier edit wrote is selected with it", () => {
  const operations = [
    edit("the scan", "the scanner checks"),
    edit("scanner checks on", "scanner checks only on"),
  ]

  expect(selectionGroups(operations, [item])).toEqual([0, 0])
})

test("overlapping edits, or edits after a replace, are selected together", () => {
  const overlapping = [
    edit("begin the scan", "start the scan"),
    edit("scan on this", "scan of this"),
  ]
  expect(selectionGroups(overlapping, [item])).toEqual([0, 0])

  const afterReplace: Array<AssistantDiffOp> = [
    { op: "replace", id: item.id, content: "Then begin the scan" },
    edit("Then", "Now"),
    edit("scan", "check"),
  ]
  expect(selectionGroups(afterReplace, [item])).toEqual([0, 1, 1])
})
