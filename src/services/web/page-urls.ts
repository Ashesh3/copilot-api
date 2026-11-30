/** An absolute HTTP(S) URL without credentials or fragment, or undefined. */
export function pageUrl(value: string): string | undefined {
  try {
    const url = new URL(value)
    if (
      !["http:", "https:"].includes(url.protocol)
      || url.username
      || url.password
    )
      return undefined
    url.hash = ""
    return url.href
  } catch {
    return undefined
  }
}

function unquotePageUrl(
  value: string,
  before: string | undefined,
  after: string | undefined,
): string | undefined {
  if ((before === '"' && after === '"') || (before === "<" && after === ">"))
    return value
  if (before !== "'" && before !== "`") return undefined
  const closing = value.lastIndexOf(before)
  if (closing === -1 || !/^[.,;!?\])}]*$/u.test(value.slice(closing + 1)))
    return undefined
  return value.slice(0, closing)
}

/** A URL in a web tool query is a request for hosted page reading, never local I/O. */
export function requestedWebPages(query: string): Array<string> {
  const urls = new Set<string>()
  for (const match of query.matchAll(/https?:\/\/[^\s<>"\\]+/giu)) {
    let value = match[0]
    const quoted = unquotePageUrl(
      value,
      query[match.index - 1],
      query[match.index + value.length],
    )
    if (quoted !== undefined) value = quoted
    else {
      value = value.replace(/[.,;]+$/u, "")
      for (const [open, close] of [
        ["(", ")"],
        ["[", "]"],
        ["{", "}"],
      ] as const) {
        while (
          value.endsWith(close)
          && value.split(close).length > value.split(open).length
        )
          value = value.slice(0, -1)
      }
    }
    const normalized = pageUrl(value)
    if (normalized) urls.add(normalized)
  }
  return [...urls]
}

/**
 * A host as the URL parser writes it (lowercase ASCII, Unicode names in
 * punycode) without the optional DNS root dot, or "" when it is not a host.
 */
function canonicalHost(host: string): string {
  try {
    return new URL(`http://${host}`).hostname.replace(/\.$/u, "")
  } catch {
    return ""
  }
}

/** A domain restriction entry as a canonical host suffix. */
function domainOf(entry: string): string {
  const host = entry
    .trim()
    .replace(/^[a-z][\d+.a-z-]*:\/\//iu, "")
    .replace(/[/?#].*$/u, "")
    .replace(/:\d+$/u, "")
    .replace(/^\*?\./u, "")
  return host ? canonicalHost(host) : ""
}

function inDomain(host: string, entry: string): boolean {
  const domain = domainOf(entry)
  return domain !== "" && (host === domain || host.endsWith(`.${domain}`))
}

/** The domains a search declaration lets a page read open. */
export interface PageDomains {
  allowed?: ReadonlyArray<string>
  blocked?: ReadonlyArray<string>
}

/** The first page `domains` do not let a read open, if any. */
export function forbiddenPage(
  urls: ReadonlyArray<string>,
  domains: PageDomains,
): string | undefined {
  return urls.find((url) => {
    const host = canonicalHost(new URL(url).hostname)
    if (
      domains.allowed?.length
      && !domains.allowed.some((entry) => inDomain(host, entry))
    )
      return true
    return domains.blocked?.some((entry) => inDomain(host, entry)) ?? false
  })
}
