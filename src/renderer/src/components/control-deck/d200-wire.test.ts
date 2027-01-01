import { unzipSync, strFromU8 } from 'fflate'
import { describe, expect, it } from 'vitest'
import { D200_KEYS } from '#shared/control-deck/control-deck-contract'
import { d200PageReports, readD200Report } from './d200-wire'

const report = (...bytes: number[]): DataView => {
  const data = new Uint8Array(1024)
  data.set(bytes)
  return new DataView(data.buffer)
}

function reassemble(reports: Uint8Array<ArrayBuffer>[]): Uint8Array {
  const payload = new Uint8Array(new DataView(reports[0]!.buffer).getUint32(4, true))
  payload.set(reports[0]!.subarray(8, 8 + payload.length), 0)
  let offset = 1016
  for (const continuation of reports.slice(1)) {
    payload.set(continuation.subarray(0, payload.length - offset), offset)
    offset += 1024
  }
  expect(offset).toBeGreaterThanOrEqual(payload.length)
  return payload
}

describe('D200 wire boundary', () => {
  it('admits only complete reports for the 13 keypad keys, never wide-window or malformed input', () => {
    expect(readD200Report(report(124, 124, 1, 1, 4, 0, 0, 0, 1, 12, 1, 1))).toEqual({
      kind: 'key',
      index: 12,
      down: true
    })
    expect(readD200Report(report(124, 124, 1, 1, 4, 0, 0, 0, 1, 9, 1, 0))).toEqual({
      kind: 'key',
      index: 9,
      down: false
    })
    // Published D200H capture: the declared length spans the rest of the report.
    expect(readD200Report(report(124, 124, 1, 1, 0xf6, 3, 0, 0, 1, 12, 1, 1))).toEqual({
      kind: 'key',
      index: 12,
      down: true
    })
    expect(readD200Report(report(124, 124, 1, 1, 3, 0, 0, 0, 1, 12, 1, 1))).toBeNull()
    expect(readD200Report(report(124, 124, 1, 1, 4, 0, 0, 0, 0, 13, 1, 1))).toBeNull()
    expect(readD200Report(report(124, 124, 1, 1, 4, 0, 0, 0, 1, 9, 1, 2))).toBeNull()
    expect(readD200Report(report(124, 124, 1, 1, 0, 0, 0, 4, 1, 9, 1, 1))).toBeNull()
    expect(readD200Report(new DataView(new ArrayBuffer(4)))).toBeNull()
  })

  it('frames an additive update that cannot overwrite the other cells', () => {
    const jpeg = new Uint8Array(1600).fill(82)
    jpeg.set([0xff, 0xd8])
    const [first, ...tail] = [...d200PageReports(new Map([['4_1', jpeg]]), false, 'test')]
    const frame = new DataView(first!.buffer)
    expect([frame.getUint16(0), frame.getUint16(2)]).toEqual([0x7c7c, 13])
    const contents = unzipSync(reassemble([first!, ...tail]))
    expect(JSON.parse(strFromU8(contents['manifest.json']!))).toEqual({
      '4_1': {
        State: 0,
        ViewParam: [{ Icon: 'Images/4_1-test.jpg', Text: '', Font: { ShowTitle: false } }]
      }
    })
    expect(contents['Images/4_1-test.jpg']).toEqual(jpeg)
  })
  it('never starts a headerless report on a byte the firmware can mistake for framing', () => {
    // Same share of 0x00/0x7c as Orca's rendered tiles, where one shift for the page cannot work.
    let seed = 609
    const next = (): number => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16
    const images = new Map(
      D200_KEYS.map((key) => {
        const image = Uint8Array.from({ length: 2200 + (next() % 1600) }, () => {
          const byte = next() % 256
          return next() % 4 === 0 ? (byte < 128 ? 0 : 0x7c) : byte
        })
        return [key, image] as const
      })
    )
    for (const [full, nonce] of [
      [true, 'a'],
      [false, 'b'],
      [true, 'c-10'],
      [false, 'd-100']
    ] as const) {
      const reports = [...d200PageReports(images, full, nonce)]
      expect(reports.length).toBeGreaterThan(30)
      expect(reports.slice(1).filter((frame) => frame[0] === 0 || frame[0] === 0x7c)).toEqual([])
      const contents = unzipSync(reassemble(reports))
      for (const [key, image] of images) {
        expect(contents[`Images/${key}-${nonce}.jpg`]).toEqual(image)
      }
    }
  })

  it('refuses an image that no alignment can frame safely', () => {
    const images = new Map([['0_0', new Uint8Array(4096)]] as const)
    expect(() => [...d200PageReports(images, false, 'x')]).toThrow('cannot be framed safely')
  })
})
