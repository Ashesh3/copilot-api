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

/** Drop the choice that forced a removed tool; the default lets the model choose. */
function choiceForced(choice: unknown, removed: ReadonlySet<string>): boolean {
  if (!isRecord(choice)) return false
  if (isUpstreamWebTool(choice)) return true
  const name = isRecord(choice.function) ? choice.function.name : choice.name
  return typeof name === "string" && removed.has(name)
}

/**
 * The request body without upstream-run web tools, or `body` itself when it
 * declares none. Chat's `web_search_options` and Responses' includes of
 * search results go with them.
 */
export function withoutUpstreamWebTools(body: string): string {
  if (!body.includes("web_search") && !body.includes("web_fetch")) return body
  let payload: unknown
  try {
    payload = JSON.parse(body)
  } catch {
    return body
  }
  if (!isRecord(payload)) return body
  let changed = false
  if (Array.isArray(payload.tools)) {
    const removed = new Set<string>()
    const tools = payload.tools.filter((tool: unknown) => {
      if (!isUpstreamWebTool(tool)) return true
      if (isRecord(tool) && typeof tool.name === "string")
        removed.add(tool.name)
      return false
    })
    if (tools.length !== payload.tools.length) {
      changed = true
      if (tools.length > 0) payload.tools = tools
      else delete payload.tools
      if (tools.length === 0 || choiceForced(payload.tool_choice, removed))
        delete payload.tool_choice
      if (Array.isArray(payload.include)) {
        payload.include = payload.include.filter(
          (entry: unknown) =>
            typeof entry !== "string" || !entry.startsWith("web_search_call."),
        )
      }
    }
  }
  if ("web_search_options" in payload) {
    delete payload.web_search_options
    changed = true
  }
  return changed ? JSON.stringify(payload) : body
}
