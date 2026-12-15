/**
 * Wraps raw PCM audio data (linear16, mono) in a WAV container.
 */
export function pcmToWav(pcmData: Uint8Array): Uint8Array {
  const sampleRate = 16000
  const channels = 1
  const bitsPerSample = 16
  const byteRate = (sampleRate * channels * bitsPerSample) / 8
  const blockAlign = (channels * bitsPerSample) / 8
  const dataSize = pcmData.length
  const headerSize = 44
  const fileSize = headerSize + dataSize

  const buffer = new ArrayBuffer(fileSize)
  const view = new DataView(buffer)
  const output = new Uint8Array(buffer)

  // RIFF header
  writeString(view, 0, "RIFF")
  view.setUint32(4, fileSize - 8, true)
  writeString(view, 8, "WAVE")

  // fmt sub-chunk
  writeString(view, 12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true)

  // data sub-chunk
  writeString(view, 36, "data")
  view.setUint32(40, dataSize, true)

  output.set(pcmData, headerSize)

  return output
}

function writeString(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.codePointAt(i) ?? 0)
  }
}

interface PcmFormat {
  rate: number
  frameSize: number
}

function pcmFormat(wav: Buffer, offset: number): PcmFormat | undefined {
  const channels = wav.readUInt16LE(offset + 2)
  const rate = wav.readUInt32LE(offset + 4)
  const frameSize = wav.readUInt16LE(offset + 12)
  const bits = wav.readUInt16LE(offset + 14)
  if (
    wav.readUInt16LE(offset) !== 1
    || !rate
    || !frameSize
    || frameSize !== channels * Math.ceil(bits / 8)
    || wav.readUInt32LE(offset + 8) !== rate * frameSize
  )
    return
  return { rate, frameSize }
}

// A last word offset excludes trailing silence. Count complete PCM frames in
// the RIFF data chunk instead, skipping other chunks and their padding.
export function pcmWavDuration(bytes: Uint8Array): number | undefined {
  const wav = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (
    wav.length < 12
    || wav.toString("latin1", 0, 4) !== "RIFF"
    || wav.toString("latin1", 8, 12) !== "WAVE"
    || wav.readUInt32LE(4) + 8 !== wav.length
  )
    return
  let format: PcmFormat | undefined
  let dataSize: number | undefined
  let offset = 12
  while (offset + 8 <= wav.length) {
    const chunk = wav.toString("latin1", offset, offset + 4)
    const size = wav.readUInt32LE(offset + 4)
    offset += 8
    if (offset + size > wav.length) return
    if (chunk === "fmt ") {
      if (format || size < 16) return
      format = pcmFormat(wav, offset)
      if (!format) return
    } else if (chunk === "data") {
      if (dataSize !== undefined) return
      dataSize = size
    }
    offset += size + (size % 2)
  }
  if (!format || !dataSize || dataSize % format.frameSize !== 0) return
  return dataSize / format.frameSize / format.rate
}
