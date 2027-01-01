import { unzipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeckKey } from '#shared/control-deck/control-deck-contract'
import { attachD200, type D200Connection, type D200HidDevice } from './d200-device'

const NEXT = 12
const RETURN = 9
const REVIEW = 3

type Listener = (event: Event & { reportId: number; data: DataView }) => void

/** Parses writes the way the firmware does: a header claims its archive's reports before any other. */
class FakeD200 {
  vendorId = 0x2207
  productId = 0x0019
  collections = [{ usagePage: 0x0c, usage: 1, inputReports: [1], outputReports: [1] }]
  log: string[] = []
  overlapped = false
  reportMs = 0
  /** Rejects this many writes, starting at the given one. */
  rejectAt = Infinity
  rejectCount = Infinity
  private writes = 0
  private busy = false
  private expected = 0
  private archive: Uint8Array[] = []
  private listeners = new Set<Listener>()
  private heartbeat: ReturnType<typeof setInterval> | undefined

  addEventListener = (_type: string, listener: Listener): void => void this.listeners.add(listener)
  removeEventListener = (_type: string, listener: Listener): void =>
    void this.listeners.delete(listener)

  private emit(command: number, payload: Uint8Array, length = payload.length): void {
    const data = new DataView(new ArrayBuffer(1024))
    data.setUint16(0, 0x7c7c)
    data.setUint16(2, command)
    data.setUint32(4, length, true)
    new Uint8Array(data.buffer).set(payload, 8)
    for (const listener of this.listeners) {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: scripts cannot construct a trusted HID event.
      listener({ isTrusted: true, reportId: 0, data } as never)
    }
  }
  key(index: number, down: boolean): void {
    this.emit(0x0101, Uint8Array.of(1, index, 1, down ? 1 : 0), 1014)
  }
  tap(index: number): void {
    this.key(index, true)
    this.key(index, false)
  }
  async open(): Promise<void> {
    this.log.push('open')
    this.heartbeat = setInterval(() => this.emit(0x0103, new Uint8Array()), 1000)
  }
  async close(): Promise<void> {
    this.log.push('close')
    clearInterval(this.heartbeat)
  }
  rejectNext(count: number): void {
    this.rejectAt = this.writes
    this.rejectCount = count
  }
  async sendReport(_id: number, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    const write = this.writes++
    this.overlapped ||= this.busy
    this.busy = true
    if (this.reportMs > 0) {
      await this.delayReport()
    }
    this.busy = false
    if (write >= this.rejectAt && write < this.rejectAt + this.rejectCount) {
      throw new DOMException('Failed to write the report.', 'NotAllowedError')
    }
    this.receive(bytes)
  }
  private delayReport(): Promise<void> {
    // The suite advances this synthetic USB scheduler, not wall time.
    const { promise, resolve } = Promise.withResolvers<void>()
    setTimeout(resolve, this.reportMs)
    return promise
  }

  private receive(bytes: Uint8Array<ArrayBuffer>): void {
    if (this.expected === 0) {
      const view = new DataView(bytes.buffer)
      if (view.getUint16(0) !== 0x7c7c) {
        this.log.push('ignored')
        return
      }
      const command = view.getUint16(2)
      if (command === 0x0003) {
        this.emit(0x0303, new TextEncoder().encode('{"DeviceType":"D200"}'))
      }
      if (command !== 0x0001 && command !== 0x000d) {
        const name = { 3: 'identify', 6: 'clock', 15: 'lock', 16: 'wake' }[command]
        this.log.push(name ?? 'unknown')
        return
      }
      this.expected = view.getUint32(4, true)
      this.archive = []
    }
    const chunk = this.archive.length === 0 ? bytes.subarray(8) : bytes
    this.archive.push(chunk.slice(0, this.expected))
    this.expected -= Math.min(chunk.length, this.expected)
    if (this.expected > 0) {
      return
    }
    try {
      unzipSync(new Uint8Array(this.archive.flatMap((part) => [...part])))
      this.log.push('page')
    } catch {
      this.log.push('corrupt')
    }
  }
}

const tile = (seed: number): Uint8Array =>
  Uint8Array.from({ length: 6000 }, (_, index) => ((index * 31 + seed) % 200) + 20)
const PAGE = new Map<DeckKey, Uint8Array>([
  ['0_0', tile(1)],
  ['1_0', tile(2)],
  ['2_2', tile(3)]
])

describe('D200 transport concurrency', () => {
  let device: FakeD200
  let owner: AbortController
  let connection: D200Connection
  let keys: string[]
  let faults: number

  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: FakeD200 implements every member the transport uses.
  const hid = (): D200HidDevice => device as unknown as D200HidDevice
  type KeyHandler = (index: number, down: boolean) => void | Promise<void>
  const attach = (onKey: KeyHandler): Promise<D200Connection> =>
    attachD200(
      hid(),
      owner.signal,
      (index, down) => {
        keys.push(`${index}${down ? '+' : '-'}`)
        return onKey(index, down)
      },
      () => {
        faults += 1
      },
      () => {}
    )
  const connect = async (onKey: KeyHandler = () => {}) => {
    connection = await attach(onKey)
    await connection.draw(PAGE, true)
    await vi.advanceTimersByTimeAsync(1)
    device.log = []
    keys = []
  }

  beforeEach(() => {
    vi.useFakeTimers()
    device = new FakeD200()
    owner = new AbortController()
    keys = []
    faults = 0
  })
  afterEach(async () => {
    owner.abort()
    await vi.advanceTimersByTimeAsync(10_000)
    vi.useRealTimers()
  })

  it('delivers rapid navigation in order, each against the page the previous one drew', async () => {
    let page = 1
    const pressedOn: number[] = []
    await connect((index, down) => {
      if (down) {
        pressedOn.push(page)
        page = index === NEXT ? (page % 3) + 1 : 1
        void connection.draw(PAGE, false)
      }
    })
    device.reportMs = 4
    device.tap(NEXT)
    await vi.advanceTimersByTimeAsync(40)
    device.tap(NEXT)
    device.tap(RETURN)
    device.tap(NEXT)
    await vi.advanceTimersByTimeAsync(2000)
    expect(keys).toEqual(['12+', '12-', '12+', '12-', '9+', '9-', '12+', '12-'])
    expect(pressedOn).toEqual([1, 2, 3, 1])
    expect(page).toBe(2)
  })

  it('does not deliver another fixed key or replay a contextual press while navigation awaits permission', async () => {
    const permission = Promise.withResolvers<void>()
    let page = 1
    await connect(async (index, down) => {
      if (down) {
        if (index === NEXT) {
          await permission.promise
          page = (page % 3) + 1
        } else {
          page = 1
        }
      }
    })
    device.tap(NEXT)
    await vi.advanceTimersByTimeAsync(120)
    device.tap(NEXT)
    device.tap(REVIEW)
    const telemetryDraw = connection.draw(PAGE, false)
    await vi.advanceTimersByTimeAsync(600)
    await telemetryDraw
    expect(page).toBe(1)
    expect(keys).toEqual(['12+', '12-'])
    permission.resolve()
    await vi.advanceTimersByTimeAsync(10)
    expect(page).toBe(3)
    expect(keys).toEqual(['12+', '12-', '12+', '12-'])
  })

  it('drops a contextual press made during a draw and never repeats a held key', async () => {
    await connect()
    device.reportMs = 4
    const drawing = connection.draw(PAGE, false)
    await vi.advanceTimersByTimeAsync(8)
    device.key(REVIEW, true)
    device.key(NEXT, true)
    device.key(NEXT, true)
    await vi.advanceTimersByTimeAsync(1000)
    await drawing
    device.key(REVIEW, true)
    device.key(NEXT, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(keys).toEqual(['12+'])
    device.key(NEXT, false)
    expect(keys).toEqual(['12+', '12-'])
  })

  it('accepts a press during a keepalive, which does not change the view', async () => {
    await connect()
    device.reportMs = 50
    await vi.advanceTimersByTimeAsync(2010)
    device.tap(REVIEW)
    expect(keys).toEqual(['3+', '3-'])
  })

  it('never interleaves keepalives, concurrent draws or a teardown with an archive', async () => {
    await connect()
    device.reportMs = 120
    await vi.advanceTimersByTimeAsync(1990)
    const draws = [connection.draw(PAGE, false), connection.draw(PAGE, false)]
    const settled = Promise.allSettled(draws)
    await vi.advanceTimersByTimeAsync(3000)
    owner.abort()
    await vi.advanceTimersByTimeAsync(5000)
    await settled
    expect(device.overlapped).toBe(false)
    // The interrupted archive is completed as garbage before the lock, so the lock is still a frame.
    expect(device.log).toEqual(['page', 'corrupt', 'lock', 'close'])
  })

  it('leaves the owner its replug path when a write rejects before the disconnect event', async () => {
    await connect()
    device.reportMs = 4
    let failed = false
    const drawing = connection.draw(PAGE, false).catch(() => {
      failed = true
    })
    device.tap(NEXT)
    device.rejectNext(Infinity)
    await vi.advanceTimersByTimeAsync(1000)
    expect([failed, faults]).toEqual([false, 0])
    owner.abort()
    await drawing
    await vi.advanceTimersByTimeAsync(5000)
    expect(keys).toEqual([])
    expect(faults).toBe(0)

    device = new FakeD200()
    owner = new AbortController()
    connection = await attach(() => {})
    device.tap(NEXT)
    expect(keys).toEqual([])
    await connection.draw(PAGE, true)
    expect(device.log).toEqual(['open', 'clock', 'identify', 'wake', 'page'])
  })

  it('reports a keepalive failure only when no disconnect follows it', async () => {
    await connect()
    device.rejectNext(Infinity)
    await vi.advanceTimersByTimeAsync(3000)
    expect(faults).toBe(0)
    await vi.advanceTimersByTimeAsync(2000)
    expect(faults).toBe(1)
  })

  it('resyncs once after a partial write, then fails instead of retrying forever', async () => {
    await connect()
    device.reportMs = 1
    const recovered = connection.draw(PAGE, false)
    await vi.advanceTimersByTimeAsync(5)
    device.rejectNext(1)
    await vi.advanceTimersByTimeAsync(500)
    await recovered
    expect(device.log).toEqual(['corrupt', 'page'])

    const outcome = expect(connection.draw(PAGE, false)).rejects.toThrow('Failed to write')
    device.rejectNext(Infinity)
    await vi.advanceTimersByTimeAsync(3000)
    await outcome
  })

  it('finishes locking and closing before the same device is opened again', async () => {
    await connect()
    device.reportMs = 20
    owner.abort()
    owner = new AbortController()
    const next = attach(() => {})
    await vi.advanceTimersByTimeAsync(500)
    await next
    expect(device.log).toEqual(['lock', 'close', 'open', 'clock', 'identify', 'wake'])
  })

  it('discards queued navigation when the desktop locks', async () => {
    await connect()
    device.reportMs = 4
    const drawing = connection.draw(PAGE, false).catch(() => {})
    await vi.advanceTimersByTimeAsync(8)
    device.tap(NEXT)
    owner.abort()
    await vi.advanceTimersByTimeAsync(3000)
    await drawing
    expect(keys).toEqual([])
  })
})
