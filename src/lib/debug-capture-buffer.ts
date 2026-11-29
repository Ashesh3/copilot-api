import { randomUUID } from "node:crypto"
import { open, unlink, type FileHandle } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const SPOOL_THRESHOLD = 1024 * 1024
const READ_CHUNK_BYTES = 64 * 1024

export class DebugCaptureEncodingError extends Error {}

function decodeText(
  decoder: TextDecoder,
  bytes?: Uint8Array,
  stream = false,
): string {
  try {
    return decoder.decode(bytes, { stream })
  } catch (cause) {
    throw new DebugCaptureEncodingError("Captured body is not valid UTF-8", {
      cause,
    })
  }
}

/** Per-capture scratch while a body is read; large bodies spill to an anonymous temporary file. */
export class DebugCaptureBuffer {
  private chunks: Array<Uint8Array> = []
  private bufferedBytes = 0
  private file: FileHandle | undefined
  private fileBytes = 0
  private path: string | undefined

  async append(chunk: Uint8Array): Promise<void> {
    if (
      !this.file
      && this.bufferedBytes + chunk.byteLength <= SPOOL_THRESHOLD
    ) {
      this.bufferedBytes += chunk.byteLength
      this.chunks.push(chunk.slice())
      return
    }
    if (!this.file) {
      const path = join(tmpdir(), `copilot-api-debug-${randomUUID()}`)
      this.file = await open(path, "wx+", 0o600)
      this.path = path
      // Delete-on-close on Windows, anonymous inode on Unix. A process crash
      // cannot leave a raw transcript on disk after the handle is released.
      await unlink(this.path)
      this.path = undefined
      for (const buffered of this.chunks) await this.write(buffered)
      this.chunks.length = 0
      this.bufferedBytes = 0
    }
    await this.write(chunk)
  }

  private async write(chunk: Uint8Array): Promise<void> {
    if (!this.file) throw new Error("Debug capture file is unavailable")
    let offset = 0
    while (offset < chunk.byteLength) {
      const { bytesWritten } = await this.file.write(
        chunk,
        offset,
        chunk.byteLength - offset,
        this.fileBytes,
      )
      if (!bytesWritten) throw new Error("Debug capture write made no progress")
      offset += bytesWritten
      this.fileBytes += bytesWritten
    }
  }

  async text(): Promise<string> {
    const decoder = new TextDecoder(undefined, { fatal: true, ignoreBOM: true })
    if (!this.file) return decodeText(decoder, Buffer.concat(this.chunks))
    const parts: Array<string> = []
    const chunk = new Uint8Array(READ_CHUNK_BYTES)
    let position = 0
    while (position < this.fileBytes) {
      const { bytesRead } = await this.file.read(
        chunk,
        0,
        Math.min(chunk.byteLength, this.fileBytes - position),
        position,
      )
      if (!bytesRead) throw new Error("Debug capture read ended early")
      position += bytesRead
      parts.push(decodeText(decoder, chunk.subarray(0, bytesRead), true))
    }
    parts.push(decodeText(decoder))
    return parts.join("")
  }

  async close(): Promise<void> {
    this.chunks.length = 0
    try {
      await this.file?.close()
    } finally {
      if (this.path) await unlink(this.path)
    }
  }
}
