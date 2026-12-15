import { isRecord } from "~/services/web/tool-context"

export interface WebSearchResult {
  text: string
  /** Only links belong in the public Responses action, not the private evidence. */
  sources?: Array<{ type: "url"; url: string }>
}

interface Source {
  url: string
  site: string
  title?: string
  descriptions: Set<string>
  context: Set<string>
}

type RecordValue = Record<string, unknown>
type Sources = Map<string, Source>

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined
}

function sourceFor(sources: Sources, item: RecordValue): Source | undefined {
  const url = string(item.url) ?? string(item.uri)
  if (!url || !/^https?:\/\//iu.test(url)) return undefined
  let source = sources.get(url)
  if (!source) {
    const parsed = URL.parse(url)
    if (!parsed || parsed.username || parsed.password) return undefined
    if (
      /(?:^|\.)bing\.com$/iu.test(parsed.hostname)
      && /^\/search\/?$/iu.test(parsed.pathname)
    )
      return undefined
    source = {
      url,
      site: parsed.hostname,
      descriptions: new Set(),
      context: new Set(),
    }
    sources.set(url, source)
  }
  source.title ??= string(item.title) ?? string(item.name)
  collectDescriptions(source, [item.description, item.snippet, item.content])
  if (Array.isArray(item.snippets)) collectDescriptions(source, item.snippets)
  return source
}

function collectDescriptions(source: Source, values: Array<unknown>): void {
  for (const value of values) {
    if (typeof value === "string" && value.trim())
      source.descriptions.add(value)
  }
}

function addMarkdownSources(sources: Sources, text: string): void {
  for (const match of text.matchAll(
    /(?<!!)\[([^\n[\]]+)\]\((https?:\/\/(?:[^\s()<>]|\([^\s()<>]*\))+)\)/giu,
  )) {
    const [, title, url] = match
    sourceFor(sources, { title, url })
  }
}

function addResults(sources: Sources, value: unknown): boolean {
  if (!Array.isArray(value)) return false
  let found = false
  for (const item of value) {
    if (isRecord(item) && sourceFor(sources, item)) found = true
  }
  return found
}

function offset(value: unknown, length: number): number {
  return (
      typeof value === "number"
        && Number.isSafeInteger(value)
        && value >= 0
        && value <= length
    ) ?
      value
    : Number.POSITIVE_INFINITY
}

/** GitHub's UTF-16 offsets point at citation markers, not page excerpts. */
function addCitations(
  sources: Sources,
  value: string,
  annotations: unknown,
): void {
  if (!Array.isArray(annotations)) return
  const markers = annotations
    .filter((item: unknown) => isRecord(item))
    .map((annotation) => ({
      citation:
        isRecord(annotation.url_citation) ?
          annotation.url_citation
        : annotation,
      start: offset(annotation.start_index, value.length),
      end: offset(annotation.end_index, value.length),
    }))
  markers.sort((a, b) => a.start - b.start)
  let end = 0
  let context = ""
  for (const marker of markers) {
    const source = sourceFor(sources, marker.citation)
    if (marker.end > value.length || marker.end <= marker.start) continue
    const cited = value.slice(marker.start, marker.end)
    const isMarker = cited.startsWith("⟦") || cited.startsWith("【")
    // Adjacent markers cite the same passage. Flat Responses annotations
    // can instead point straight at the cited words.
    const passage = isMarker ? value.slice(end, marker.start) : cited
    context = passage.trim() || context
    if (context) source?.context.add(context)
    end = Math.max(end, marker.end)
  }
}

function collectStructured(sources: Sources, data: RecordValue): void {
  if (Array.isArray(data.search_result_groups)) {
    for (const group of data.search_result_groups)
      if (isRecord(group)) addResults(sources, group.items)
  }
  addResults(sources, data.results)
  addResults(sources, data.sources)
  addResults(sources, data.citableSources)
  if (isRecord(data.action)) addResults(sources, data.action.sources)
}

function decode(value: string): unknown {
  const first = value.trimStart()[0]
  if (first !== "{" && first !== "[") return undefined
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}

/** MCP can send structuredContent alongside its JSON-encoded text equivalent. */
function collectOutput(
  sources: Sources,
  output: RecordValue,
  summaries: Set<string>,
): boolean {
  collectStructured(sources, output)
  const text = isRecord(output.text) ? output.text : output
  const value = typeof text.value === "string" ? text.value : output.text
  if (typeof value !== "string")
    return (
      Array.isArray(output.results)
      || Array.isArray(output.sources)
      || Array.isArray(output.search_result_groups)
    )
  if (
    output.type !== "output_text"
    && !("value" in text)
    && !("annotations" in text)
  )
    return false
  addCitations(sources, value, text.annotations)
  if (text !== output && text.annotations !== output.annotations)
    addCitations(sources, value, output.annotations)
  addMarkdownSources(sources, value)
  if (value.trim()) summaries.add(value.trim())
  return true
}

function formatSource(source: Source, index: number): string {
  const lines = [
    `${index + 1}. ${source.title ?? source.site}`,
    `Site: ${source.site}`,
    `URL: ${source.url}`,
  ]
  for (const description of source.descriptions)
    lines.push(`Description: ${description}`)
  if (source.context.size > 0 && source.descriptions.size === 0)
    lines.push(
      `Cited context (Copilot summary): ${[...source.context].join(" … ")}`,
    )
  return lines.join("\n")
}

function collectBlock(
  sources: Sources,
  block: RecordValue,
  summaries: Set<string>,
): string | undefined {
  if (block.type === "resource_link") sourceFor(sources, block)
  if (block.type === "resource" && isRecord(block.resource))
    sourceFor(sources, block.resource)
  if (block.type !== "text" || typeof block.text !== "string") return undefined
  const parsed = decode(block.text)
  if (addResults(sources, parsed)) return undefined
  if (isRecord(parsed) && collectOutput(sources, parsed, summaries))
    return undefined
  addMarkdownSources(sources, block.text)
  return block.text
}

/** Leave plain MCP text and failures alone. Never treat Bing query links as hits. */
export function parseMcpSearchResult(result: unknown): WebSearchResult {
  const data = isRecord(result) ? result : {}
  const blocks =
    Array.isArray(data.content) ?
      data.content.filter((item: unknown) => isRecord(item))
    : []
  if (data.isError) {
    const message = blocks
      .map((block) => string(block.text))
      .filter(Boolean)
      .join("\n\n")
    return { text: `Web search error: ${message || "MCP search failed."}` }
  }
  const sources: Sources = new Map()
  const summaries = new Set<string>()
  const parts: Array<string> = []
  collectStructured(sources, data)
  if (isRecord(data.structuredContent))
    collectOutput(sources, data.structuredContent, summaries)
  else addResults(sources, data.structuredContent)
  for (const block of blocks) {
    const text = collectBlock(sources, block, summaries)
    if (text) parts.push(text)
  }
  if (sources.size === 0)
    return { text: parts.join("\n\n") || "No search results found." }
  const entries = [...sources.values()]
  for (const summary of summaries) parts.push(`Copilot summary:\n${summary}`)
  return {
    text: [
      "Web search results:",
      ...entries.map((source, i) => formatSource(source, i)),
      ...parts,
    ].join("\n\n"),
    sources: entries.map(({ url }) => ({ type: "url", url })),
  }
}
