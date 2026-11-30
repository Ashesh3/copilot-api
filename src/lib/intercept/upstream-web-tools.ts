/**
 * Server-side web tools an upstream runs inside one call: Responses hosted
 * `web_search` (and its dated variants) and Anthropic `web_search_*` and
 * `web_fetch_*` server tools. Their searches and page reads never pass
 * through the gateway, so Intercept could not hold them.
 */
const UPSTREAM_WEB_TOOL = /^(?:web_search|web_fetch)(?:_[a-z\d]+)*$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function isUpstreamWebTool(value: unknown): boolean {
  return (
    isRecord(value)
    && typeof value.type === "string"
    && UPSTREAM_WEB_TOOL.test(value.type)
  )
}

function isRemoved(value: unknown, removed: ReadonlySet<string>): boolean {
  if (!isRecord(value)) return false
  if (isUpstreamWebTool(value)) return true
  const name = isRecord(value.function) ? value.function.name : value.name
  return typeof name === "string" && removed.has(name)
}

/**
 * The tool choice left once removed tools are gone: a choice that forced one
 * is dropped (the default lets the model choose), and an `allowed_tools`
 * list loses them, or is dropped when nothing it allowed remains.
 */
function remainingChoice(
  choice: unknown,
  removed: ReadonlySet<string>,
): unknown {
  if (isRemoved(choice, removed)) return undefined
  if (
    !isRecord(choice)
    || choice.type !== "allowed_tools"
    || !Array.isArray(choice.tools)
  )
    return choice
  const tools = choice.tools.filter(
    (tool: unknown) => !isRemoved(tool, removed),
  )
  return tools.length > 0 ? { ...choice, tools } : undefined
}

/** Responses input items that declare tools of their own. */
export const TOOL_CONTAINER_ITEMS: ReadonlySet<string> = new Set([
  "additional_tools",
  "tool_search_output",
])

/** `tools` without upstream web tools, naming each removed one in `removed`. */
function withoutWebToolsIn(
  tools: Array<unknown>,
  removed: Set<string>,
): Array<unknown> {
  return tools.filter((tool) => {
    if (!isUpstreamWebTool(tool)) return true
    if (isRecord(tool) && typeof tool.name === "string") removed.add(tool.name)
    return false
  })
}

/** Strips upstream web tools from input items that declare tools. */
function stripNestedWebTools(
  payload: Record<string, unknown>,
  removed: Set<string>,
): boolean {
  if (!Array.isArray(payload.input)) return false
  let changed = false
  payload.input = payload.input.map((item: unknown) => {
    if (
      !isRecord(item)
      || !TOOL_CONTAINER_ITEMS.has(String(item.type))
      || !Array.isArray(item.tools)
    )
      return item
    const tools = withoutWebToolsIn(item.tools, removed)
    if (tools.length === item.tools.length) return item
    changed = true
    return { ...item, tools }
  })
  return changed
}

/**
 * The request body without upstream-run web tools, or `body` itself when it
 * declares none. Tools declared inside input items go too, and so do Chat's
 * `web_search_options` and Responses' includes of search results.
 */
export function withoutUpstreamWebTools(body: string): string {
  // A JSON escape can spell a tool type without its literal text.
  if (
    !body.includes(String.raw`\u`)
    && !body.includes("web_search")
    && !body.includes("web_fetch")
  )
    return body
  let payload: unknown
  try {
    payload = JSON.parse(body)
  } catch {
    return body
  }
  if (!isRecord(payload)) return body
  const removed = new Set<string>()
  let changed = stripNestedWebTools(payload, removed)
  let toolsLeft = true
  if (Array.isArray(payload.tools)) {
    const tools = withoutWebToolsIn(payload.tools, removed)
    if (tools.length !== payload.tools.length) {
      changed = true
      toolsLeft = tools.length > 0
      if (toolsLeft) payload.tools = tools
      else delete payload.tools
    }
  }
  if (changed) {
    const choice =
      toolsLeft ? remainingChoice(payload.tool_choice, removed) : undefined
    if (choice === undefined) delete payload.tool_choice
    else payload.tool_choice = choice
    if (Array.isArray(payload.include)) {
      payload.include = payload.include.filter(
        (entry: unknown) =>
          typeof entry !== "string" || !entry.startsWith("web_search_call."),
      )
    }
  }
  if ("web_search_options" in payload) {
    delete payload.web_search_options
    changed = true
  }
  return changed ? JSON.stringify(payload) : body
}
