// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- UI has a separate JSX TS project.
// @ts-nocheck -- Runtime coverage imports the separately configured UI project.
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- walks the actual React element tree and callbacks. */
import { expect, test } from "bun:test"

import { ASSISTANT_MESSAGE_TYPE_OPTIONS } from "~/lib/intercept/message-types"
import { DEFAULT_INTERCEPT_CONFIG } from "~/lib/intercept/types"

import { renderToStaticMarkup } from "../ui/node_modules/react-dom/server.bun.js"
import { createElement } from "../ui/node_modules/react/index.js"
import {
  assistantSettingsError,
  InterceptAssistantPanel,
} from "../ui/src/components/InterceptAssistantPanel"

function assistant(overrides = {}) {
  return {
    ...DEFAULT_INTERCEPT_CONFIG.assistant,
    messageKinds: ["tool_call"],
    ...overrides,
  }
}

function props(config, onChange = () => {}) {
  return {
    assistant: config,
    assistantDefaults: {
      systemPrompt: "Default",
      responseFormat: "Fixed contract",
    },
    availableModels: [],
    onChange,
  }
}

function group(tree, label) {
  if (!tree || typeof tree !== "object") return undefined
  if (Array.isArray(tree))
    return tree.map((child) => group(child, label)).find(Boolean)
  if (tree.props?.label === label && Array.isArray(tree.props.value))
    return tree.props
  return group(tree.props?.children, label)
}

test("every discovered message type has a separate grouped checkbox", () => {
  const markup = renderToStaticMarkup(
    createElement(InterceptAssistantPanel, props(assistant())),
  )
  expect(
    ASSISTANT_MESSAGE_TYPE_OPTIONS.filter(
      (option) => !markup.includes(option.label),
    ).map((option) => option.label),
  ).toEqual([])
  for (const label of [
    "Messages",
    "Tool calls",
    "Tool results",
    "Other content",
  ])
    expect(markup).toContain(label)
})

test("legacy display does not migrate until a granular checkbox changes", () => {
  const config = assistant()
  let saved
  const tree = InterceptAssistantPanel(
    props(config, (next) => {
      saved = next
    }),
  )
  const calls = group(tree, "Tool calls")
  expect(calls).toBeDefined()
  expect(calls.value).toContain("web_search_call")
  expect(calls.value).toContain("mcp_call")
  expect(config.messageTypes).toBeUndefined()
  calls.onChange(["web_fetch_call"])
  expect(saved.messageTypes).toEqual(["web_fetch_call"])
  expect(saved.messageKinds).toEqual(["tool_call"])
})

test("changing one group preserves explicit selections from other groups", () => {
  let saved
  const config = assistant({ messageTypes: ["web_search_result", "mcp_call"] })
  const tree = InterceptAssistantPanel(
    props(config, (next) => {
      saved = next
    }),
  )
  expect(group(tree, "Messages")).toBeDefined()
  expect(group(tree, "Messages").value).toEqual([])
  expect(group(tree, "Tool calls").value).toEqual(["mcp_call"])
  const results = group(tree, "Tool results")
  expect(results.value).toEqual(["web_search_result"])
  results.onChange(["web_fetch_result", "not-a-real-type"])
  expect(saved.messageTypes).toEqual(["web_fetch_result", "mcp_call"])
  expect(saved.messageKinds).toEqual(["tool_call"])
})

test("empty explicit selection never displays or validates legacy fallback", () => {
  const config = assistant({ messageTypes: [] })
  expect(assistantSettingsError(config)).toBeUndefined()
  const markup = renderToStaticMarkup(
    createElement(InterceptAssistantPanel, props(config)),
  )
  expect(markup).toContain("No message types selected")
  const tree = InterceptAssistantPanel(props(config))
  for (const label of [
    "Messages",
    "Tool calls",
    "Tool results",
    "Other content",
  ])
    expect(group(tree, label).value).toEqual([])
  expect(
    assistantSettingsError(
      assistant({ messageKinds: [], messageTypes: ["mcp_result"] }),
    ),
  ).toBeUndefined()
  expect(assistantSettingsError(assistant({ messageKinds: [] }))).toBe(
    "Choose at least one message type for AI Assist",
  )
})
