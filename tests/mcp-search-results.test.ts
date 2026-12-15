import { expect, test } from "bun:test"

import { parseMcpSearchResult } from "~/services/copilot/mcp-search-results"

function textBlock(payload: unknown) {
  return { type: "text", text: JSON.stringify(payload) }
}

test("orders nested citations by UTF-16 marker, shares adjacent context and groups repeated exact URLs", () => {
  const value = "𐐀 One ⟦1⟧⟦2⟧ Two ⟦3⟧ Unmarked tail."
  const first = "https://docs.example/a?b=1#c"
  const second = "https://docs.example/a?b=1#d"
  const citation = (index: number, url: string, title?: string) => {
    const start = value.indexOf(`⟦${index}⟧`)
    return {
      start_index: start,
      end_index: start + 3,
      url_citation: { url, title },
    }
  }
  const result = parseMcpSearchResult({
    content: [
      textBlock({
        type: "output_text",
        text: {
          value,
          annotations: [
            citation(3, first),
            citation(2, second, "Two sources"),
            citation(1, first, "Changelog"),
          ],
        },
      }),
    ],
  })
  expect(result.sources).toEqual([
    { type: "url", url: first },
    { type: "url", url: second },
  ])
  expect(result.text).toContain(
    `1. Changelog\nSite: docs.example\nURL: ${first}\nCited context (Copilot summary): 𐐀 One … Two`,
  )
  expect(result.text).toContain(
    `2. Two sources\nSite: docs.example\nURL: ${second}\nCited context (Copilot summary): 𐐀 One`,
  )
  expect(result.text).toContain("Unmarked tail.")
})

test("retains structured-only hits, exact descriptions and links beyond the annotated subset", () => {
  const url = "https://example.org/path?lang=en&v=2"
  const result = parseMcpSearchResult({
    structuredContent: {
      results: [
        { url, title: "Release notes", snippet: "Actual snippet" },
        { url: "https://second.test", description: "Second description" },
      ],
    },
    content: [
      textBlock({
        type: "output_text",
        text: "Generated summary",
        annotations: [
          { type: "url_citation", url, start_index: 0, end_index: 9 },
        ],
      }),
      {
        type: "resource_link",
        uri: "https://third.test",
        name: "Third result",
      },
      { type: "text", text: "Additional plain text" },
    ],
  })
  expect(result.text).toContain(
    `1. Release notes\nSite: example.org\nURL: ${url}\nDescription: Actual snippet`,
  )
  expect(result.text).toContain("Description: Second description")
  expect(result.text).toContain("3. Third result")
  expect(result.text).toContain("Generated summary")
  expect(result.text).not.toContain("Cited context")
  expect(result.text).toContain("Additional plain text")
  expect(
    parseMcpSearchResult({ structuredContent: { sources: [{ url }] } }).text,
  ).toContain(url)
})

test("flat annotations preserve cited words without inventing passages for missing offsets", () => {
  const output = {
    value: "The version is v3.",
    annotations: [
      {
        type: "url_citation",
        url: "https://a.test",
        start_index: 15,
        end_index: 17,
      },
      { url_citation: { url: "https://b.test", title: "Index" } },
      { url_citation: { url: "javascript:ignored" } },
      { url_citation: { url: "https://user:pass@bad.test" } },
    ],
  }
  const result = parseMcpSearchResult({ content: [textBlock(output)] })
  expect(result.text).toContain("Cited context (Copilot summary): v3")
  expect(result.text).toContain(
    "2. Index\nSite: b.test\nURL: https://b.test\n\nCopilot summary:",
  )
  expect(result.text).not.toContain("bad.test")
  expect(result.text).not.toContain("javascript:")
})

test("does not pass off an uncited generated answer or the Bing search URL as evidence", () => {
  const content = [
    textBlock({
      type: "output_text",
      text: { value: "Unsupported claim", annotations: null },
      bing_searches: [{ url: "https://www.bing.com/search?q=unrelated" }],
    }),
  ]
  expect(parseMcpSearchResult({ content })).toEqual({
    text: "No search results found.",
  })
  expect(
    parseMcpSearchResult({ content: [{ type: "text", text: "{partial" }] }),
  ).toEqual({ text: "{partial" })
  expect(
    parseMcpSearchResult({
      isError: true,
      content: [{ type: "text", text: "Not available" }],
      structuredContent: { results: [{ url: "https://ignore.test" }] },
    }),
  ).toEqual({ text: "Web search error: Not available" })
})
