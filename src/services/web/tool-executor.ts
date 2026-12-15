import type { PageReadLimits } from "~/services/copilot/hosted-web-search"
import type { WebSearchResult } from "~/services/copilot/mcp-search-results"

import {
  buildWebSearchQuery,
  executeWebSearchWithSources,
  getWebSearchToolOptions,
  type WebSearchToolOptions,
} from "~/services/copilot/mcp-web-search"

import type { ManagedWebTool, WebToolsContext } from "./tool-context"

import { executeDroidWebCall } from "./droid-web-tools"
import { isRecord } from "./tool-context"

export interface ManagedToolResult extends WebSearchResult {
  isError: boolean
  /** A short outcome for clients that show gateway-run calls to the user. */
  narration?: string
}
export interface WebToolCall {
  id: string
  name: string
  input: unknown
  clientOwned?: boolean
}
export async function executeManagedWebCall(
  call: WebToolCall,
  tool: ManagedWebTool,
  options: { context: WebToolsContext; signal?: AbortSignal },
): Promise<ManagedToolResult> {
  if (tool.droid)
    return await executeDroidWebCall(
      call,
      { ...tool, droid: tool.droid },
      options,
    )
  const { context, signal } = options
  signal?.throwIfAborted()
  const used = context.uses.get(tool.kind) ?? 0
  if (used >= tool.maxUses)
    return {
      text: JSON.stringify({ error: "max_uses_exceeded", tool: tool.kind }),
      isError: true,
    }
  context.uses.set(tool.kind, used + 1)
  let input = call.input
  if (typeof input === "string") {
    try {
      input = JSON.parse(input) as unknown
    } catch {
      /* report invalid input */
    }
  }
  if (!isRecord(input))
    return {
      text: JSON.stringify({ error: "invalid_tool_input" }),
      isError: true,
    }
  if (typeof input.query !== "string" || !input.query.trim())
    return {
      text: JSON.stringify({ error: "invalid_tool_input" }),
      isError: true,
    }
  // A hosted search the gateway runs in Copilot's place keeps what its
  // declaration asked of Copilot; other routes search as they always have.
  const declared =
    tool.replacesHosted ? getWebSearchToolOptions(tool.source) : undefined
  const query = buildWebSearchQuery(
    JSON.stringify({
      ...input,
      ...tool.source,
      query: input.query,
    }),
    undefined,
    declared?.userLocation ? { userLocation: declared.userLocation } : {},
  )
  const result = await executeWebSearchWithSources(query, signal, {
    ...(declared ? { limits: pageReadLimits(tool.source, declared) } : {}),
  })
  return {
    ...result,
    isError: /^Web search (?:failed|error):/.test(result.text),
  }
}

/**
 * The declaration's own limits bind the pages a search may open: cached-only
 * access and allowed or blocked domains, as hosted search would apply them.
 */
function pageReadLimits(
  source: Record<string, unknown>,
  declared: WebSearchToolOptions,
): PageReadLimits {
  return {
    ...(source.external_web_access === false ? { liveAccess: false } : {}),
    ...(declared.allowedDomains ? { allowed: declared.allowedDomains } : {}),
    ...(declared.blockedDomains ? { blocked: declared.blockedDomains } : {}),
  }
}
