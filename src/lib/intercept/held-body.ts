import { shouldRedactDebugHeader } from "~/lib/request-logger"

/** Held items are shown to operators; credentials never leave the transport. */
export function redactHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      shouldRedactDebugHeader(name) ? "[REDACTED]" : value,
    ]),
  )
}

/**
 * Read a copy of the body so an unheld or unchanged response can be returned
 * as the original object, bytes intact. Returns undefined when the body cannot
 * be held: the read fails, the body is not UTF-8 text, or `signal` aborts
 * first (Intercept turned off, client gone, or the hold deadline passed).
 */
export async function readResponseCopy(
  response: Response,
  signal: AbortSignal,
): Promise<string | undefined> {
  // Read through a function: the signal can abort during any await below.
  const aborted = () => signal.aborted
  // An abort listener never fires for a signal that is already aborted.
  if (aborted()) return undefined
  const body = response.clone().body
  if (!body) return ""
  const reader = body.getReader() as ReadableStreamDefaultReader<Uint8Array>
  // Cancelling a branch of a cloned body never blocks the other branch; do
  // not wait for it, or a stalled upstream would stall the caller too.
  const cancel = () => void reader.cancel().catch(() => undefined)
  signal.addEventListener("abort", cancel, { once: true })
  const chunks: Array<Uint8Array> = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (aborted()) return undefined
      if (done) break
      chunks.push(value)
    }
    return new TextDecoder(undefined, { fatal: true }).decode(
      Buffer.concat(chunks),
    )
  } catch {
    // A read failure surfaces to the caller through the original body.
    return undefined
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}
