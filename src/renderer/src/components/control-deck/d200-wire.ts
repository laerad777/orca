import { strToU8, zipSync, type Zippable } from 'fflate'
import type { DeckKey } from '#shared/control-deck/control-deck-contract'

// Independently implemented from D200 wire observations in ulanzi-linux/docs/protocol.md
// and the cross-firmware manifest documented by DeckBridge's ulanzi-zip.ts (both MIT).
const REPORT_BYTES = 1024
const HEADER_BYTES = 8
const FIRST_BYTES = REPORT_BYTES - HEADER_BYTES
const MAX_ARCHIVE = 190 * 1024
const ZIP_HEADER_BYTES = 30
const FILLER = 46
const EMPTY = new Uint8Array()

export type D200Input =
  | { kind: 'key'; index: number; down: boolean }
  | { kind: 'heartbeat' }
  | { kind: 'identity'; d200: boolean }

export function readD200Report(data: DataView): D200Input | null {
  if (data.byteLength !== REPORT_BYTES || data.getUint16(0) !== 0x7c7c) {
    return null
  }
  const length = data.getUint32(4, true)
  switch (data.getUint16(2)) {
    case 0x0101: {
      const index = data.getUint8(9)
      const state = data.getUint8(11)
      // Captured firmware declares the rest of the report (1014), not just these four bytes.
      return length >= 4 &&
        length <= FIRST_BYTES &&
        index < 13 &&
        data.getUint8(10) === 1 &&
        state <= 1
        ? { kind: 'key', index, down: state === 1 }
        : null
    }
    case 0x0103:
      return { kind: 'heartbeat' }
    case 0x0303: {
      if (length < 2 || length > FIRST_BYTES) {
        return null
      }
      try {
        const bytes = new Uint8Array(data.buffer, data.byteOffset + HEADER_BYTES, length)
        const end = bytes.indexOf(0)
        const info: unknown = JSON.parse(
          new TextDecoder().decode(bytes.subarray(0, end === -1 ? length : end))
        )
        return {
          kind: 'identity',
          d200:
            info !== null &&
            typeof info === 'object' &&
            'DeviceType' in info &&
            info.DeviceType === 'D200'
        }
      } catch {
        return null
      }
    }
    default:
      return null
  }
}

function report(opcode: number, payload: Uint8Array, offset = 0): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(REPORT_BYTES)
  if (offset === 0) {
    const view = new DataView(bytes.buffer)
    view.setUint16(0, 0x7c7c)
    view.setUint16(2, opcode)
    view.setUint32(4, payload.length, true)
    bytes.set(payload.subarray(0, FIRST_BYTES), HEADER_BYTES)
  } else {
    bytes.set(payload.subarray(offset, offset + REPORT_BYTES))
  }
  return bytes
}

const localTime = (now: Date): string =>
  [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((part) => String(part).padStart(2, '0'))
    .join(':')

/** Completes an interrupted archive's declared length without resembling a frame or its content. */
export const d200Filler = (): Uint8Array<ArrayBuffer> => new Uint8Array(REPORT_BYTES).fill(FILLER)

export function d200Command(
  command: 'clock' | 'identify' | 'wake' | 'lock'
): Uint8Array<ArrayBuffer> {
  switch (command) {
    case 'clock':
      return report(0x0006, strToU8(`203|0|0|${localTime(new Date())}|0|24H|`))
    case 'identify':
      return report(0x0003, new Uint8Array())
    case 'wake':
      return report(0x0010, new Uint8Array())
    case 'lock':
      return report(0x000f, new Uint8Array())
  }
}

const nextBoundary = (offset: number): number =>
  offset + ((((FIRST_BYTES - offset) % REPORT_BYTES) + REPORT_BYTES) % REPORT_BYTES)

const isSafeReportStart = (byte: number | undefined): boolean => byte !== 0 && byte !== 0x7c

function isArchiveSafe(archive: Uint8Array): boolean {
  if (archive.length > FIRST_BYTES && nextBoundary(archive.length) === archive.length) {
    return false
  }
  for (let at = FIRST_BYTES; at < archive.length; at += REPORT_BYTES) {
    if (!isSafeReportStart(archive[at])) {
      return false
    }
  }
  return true
}

/** End offset of an entry stored at `at`, or null if a report would start on an unsafe byte. */
function placeEntry(at: number, name: string, data: Uint8Array): number | null {
  const body = at + ZIP_HEADER_BYTES + name.length
  const end = body + data.length
  // Fixed ZIP headers are mostly zeros. Reserve the next one too, so filler can always follow.
  if (nextBoundary(at) - at < ZIP_HEADER_BYTES || nextBoundary(end) - end < ZIP_HEADER_BYTES) {
    return null
  }
  for (let offset = nextBoundary(at); offset < end; offset += REPORT_BYTES) {
    if (offset >= body && !isSafeReportStart(data[offset - body])) {
      return null
    }
  }
  return end
}

/**
 * Several D200 projects report hangs or torn images when a headerless report starts with 0x00 or
 * 0x7c; one attributes that to a missing hidraw report ID. Firmware behavior is unpublished, so an
 * unsafe archive is never returned. One shift can't align every image: each gets its own filler.
 */
function packArchive(entries: readonly (readonly [name: string, data: Uint8Array])[]): Uint8Array {
  const files: Zippable = {}
  let at = 0
  let fillers = 0
  for (const [name, data] of entries) {
    let end = placeEntry(at, name, data)
    if (end === null) {
      const filler = `pad${fillers++}.txt`
      const start = at + ZIP_HEADER_BYTES + filler.length
      let size = 0
      while (size < REPORT_BYTES && end === null) {
        end = placeEntry(start + size, name, data)
        size += end === null ? 1 : 0
      }
      if (end === null) {
        throw new Error('D200 image cannot be framed safely')
      }
      files[filler] = new Uint8Array(size).fill(FILLER)
    }
    files[name] = data
    at = end
  }
  // The central directory only exists once assembled, so its alignment is tested on real bytes.
  for (let size = 0; size < REPORT_BYTES; size += 1) {
    const archive = zipSync(
      { ...files, 'padding.txt': new Uint8Array(size).fill(FILLER), 'end.txt': EMPTY },
      { level: 0, mtime: '1980-01-01T00:00:00' }
    )
    if (archive.length > MAX_ARCHIVE) {
      throw new Error('D200 display update exceeds the firmware archive limit')
    }
    if (isArchiveSafe(archive)) {
      return archive
    }
  }
  throw new Error('D200 display update cannot be framed safely')
}

export function* d200PageReports(
  images: ReadonlyMap<DeckKey, Uint8Array>,
  full: boolean,
  nonce: string
): Generator<Uint8Array<ArrayBuffer>> {
  const manifest: Record<string, unknown> = {}
  const files: [string, Uint8Array][] = []
  for (const [key, image] of images) {
    const path = `Images/${key}-${nonce}.jpg`
    files.push([path, image])
    manifest[key] = {
      State: 0,
      ViewParam: [{ Icon: path, Text: '', Font: { ShowTitle: false } }]
    }
  }
  if (full) {
    manifest['3_2'] = {
      State: 0,
      SmallViewMode: 203,
      ViewParam: [{ Text: '', Font: { ShowTitle: false } }]
    }
  }
  const archive = packArchive([['manifest.json', strToU8(JSON.stringify(manifest))], ...files])
  const opcode = full ? 0x0001 : 0x000d
  yield report(opcode, archive)
  for (let offset = FIRST_BYTES; offset < archive.length; offset += REPORT_BYTES) {
    yield report(opcode, archive, offset)
  }
}
