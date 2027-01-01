import {
  D200_KEYS,
  D200_USB,
  isD200Interface,
  type D200Interface,
  type DeckKey
} from '#shared/control-deck/control-deck-contract'
import { d200Command, d200Filler, d200PageReports, readD200Report } from './d200-wire'
import { createNonSecureContextUuid } from '#shared/identifiers/non-secure-context-uuid'

// The narrow subset used here; keep WebHID out of the web client's trusted API.
type HidInput = Event & { reportId: number; data: DataView }
export type D200HidDevice = EventTarget &
  D200Interface & {
    open(): Promise<void>
    close(): Promise<void>
    sendReport(id: number, data: Uint8Array<ArrayBuffer>): Promise<void>
    addEventListener(type: 'inputreport', listener: (event: HidInput) => void): void
    removeEventListener(type: 'inputreport', listener: (event: HidInput) => void): void
  }
export type HidConnectionEvent = Event & { device: D200HidDevice }
export type D200Hid = EventTarget & {
  requestDevice(options: { filters: (typeof D200_USB)[] }): Promise<D200HidDevice[]>
  addEventListener(
    type: 'connect' | 'disconnect',
    listener: (event: HidConnectionEvent) => void
  ): void
  removeEventListener(
    type: 'connect' | 'disconnect',
    listener: (event: HidConnectionEvent) => void
  ): void
}

export type D200Connection = {
  draw: (images: ReadonlyMap<DeckKey, Uint8Array>, full: boolean) => Promise<void>
  dispose: () => void
}

export function desktopHid(): D200Hid | null {
  // Chromium provides this optional binding; the DOM types do not include WebHID.
  const navigatorWithHid: Navigator & { hid?: D200Hid } = navigator
  return navigatorWithHid.hid ?? null
}

export async function pairD200(hid: D200Hid): Promise<D200HidDevice | null> {
  const devices = (await hid.requestDevice({ filters: [D200_USB] })).filter(isD200Interface)
  return devices.length === 1 ? devices[0]! : null
}

const FIRMWARE_TIMEOUT_MS = 4500
const CLOCK_PERIOD_MS = 2000
const REPORT_TIMEOUT_MS = 1500
const PAGE_TIMEOUT_MS = 4500
// One pending report, the rest of an interrupted archive, then the lock.
const RETIRE_TIMEOUT_MS = 8000
// Unplugging rejects writes before Chromium dispatches `disconnect`.
const UNPLUG_GRACE_MS = 2000
const MAX_QUEUED_NAVIGATION = 32
const NAVIGATION_KEYS = new Set([D200_KEYS.indexOf('2_2'), D200_KEYS.indexOf('4_1')])
type OnKey = (index: number, down: boolean) => void | Promise<void>

// WebHID reuses the device object, so a new session must not overlap the old one's lock and close.
const retiring = new WeakMap<D200HidDevice, Promise<void>>()

class D200Timeout extends Error {}

async function within<T>(pending: Promise<T>, ms: number): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>()
  const timer = setTimeout(() => reject(new D200Timeout('D200 report timed out')), ms)
  try {
    return await Promise.race([pending, promise])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Delivers keys only against the view on the device. The two fixed navigation cells pressed during
 * a draw wait for it, one per view; any other press made then is dropped, never replayed.
 */
function createKeyGate(onKey: OnKey, onNavigationQueued: () => void) {
  let ready = false
  let draws = 0
  let navigating = false
  let settle: ReturnType<typeof setTimeout> | undefined
  const held = new Set<number>()
  const delivered = new Set<number>()
  const navigation: { index: number; released: boolean }[] = []
  const navigate = (): void => {
    settle = undefined
    if (!ready || draws || navigating) {
      return
    }
    const next = navigation.shift()
    if (!next) {
      return
    }
    navigating = true
    if (!next.released) {
      delivered.add(next.index)
    }
    void Promise.resolve(onKey(next.index, true))
      .catch(() => {})
      .finally(() => {
        navigating = false
        if (ready && !draws && navigation.length && settle === undefined) {
          settle = setTimeout(navigate, 0)
        }
      })
    if (next.released) {
      void onKey(next.index, false)
    }
  }
  const press = (index: number): void => {
    if (held.has(index)) {
      return
    }
    held.add(index)
    if (!ready) {
      return
    }
    if (!NAVIGATION_KEYS.has(index)) {
      if (!draws && !navigating && !navigation.length) {
        delivered.add(index)
        void onKey(index, true)
      }
      return
    }
    if (navigation.length < MAX_QUEUED_NAVIGATION) {
      navigation.push({ index, released: false })
      onNavigationQueued()
    }
    if (!draws && !navigating && settle === undefined) {
      navigate()
    }
  }
  const release = (index: number): void => {
    held.delete(index)
    const queued = navigation.find((entry) => entry.index === index && !entry.released)
    if (queued) {
      queued.released = true
    } else if (delivered.delete(index)) {
      void onKey(index, false)
    }
  }
  const stop = (): void => {
    ready = false
    clearTimeout(settle)
    held.clear()
    delivered.clear()
    navigation.length = 0
  }
  return {
    press,
    release,
    stop,
    isDrawing: (): boolean => draws > 0,
    beginDraw: (): void => {
      draws += 1
      clearTimeout(settle)
      settle = undefined
    },
    showView: (): void => {
      ready = true
    },
    endDraw: (): void => {
      draws -= 1
      if (ready && !draws && navigation.length) {
        // The owner commits the drawn view after its draw promise settles.
        settle = setTimeout(navigate, 0)
      }
    }
  }
}

/**
 * One writer owns the interface at a time: a frame inside an archive, or an archive left short,
 * corrupts whatever is sent next.
 */
function createReportWriter(device: D200HidDevice) {
  let queue: Promise<unknown> = Promise.resolve()
  let last: 'ok' | 'rejected' | 'timeout' = 'ok'
  // Reports the firmware still expects before it will read a new frame.
  let owed = 0
  const settle = async (pending: Promise<void>): Promise<void> => {
    try {
      await within(pending, REPORT_TIMEOUT_MS)
      last = 'ok'
    } catch (error) {
      last = error instanceof D200Timeout ? 'timeout' : 'rejected'
      throw error
    }
  }
  const write = (frame: Uint8Array<ArrayBuffer>): Promise<void> =>
    settle(device.sendReport(0, frame))
  return {
    settle,
    write,
    lastWrite: () => last,
    isMidArchive: (): boolean => owed > 0,
    exclusive: (work: () => Promise<void>): Promise<void> => {
      const run = queue.then(work)
      queue = run.catch(() => {})
      return run
    },
    writeArchive: async (
      frames: readonly Uint8Array<ArrayBuffer>[],
      assertLive: () => void
    ): Promise<void> => {
      for (const [index, frame] of frames.entries()) {
        assertLive()
        owed = frames.length - index
        await write(frame)
        owed -= 1
      }
    },
    finishArchive: async (deadline: number): Promise<void> => {
      while (owed > 0) {
        if (performance.now() > deadline) {
          throw new Error('D200 resync timed out')
        }
        await write(d200Filler())
        owed -= 1
      }
    }
  }
}

function createD200Clock(send: () => Promise<void>, busy: () => boolean, fault: () => void) {
  let lastSent = 0
  let pending = false
  let deadline: ReturnType<typeof setTimeout> | undefined
  let next: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const schedule = (): void => {
    if (stopped || pending || next !== undefined) {
      return
    }
    next = setTimeout(
      async () => {
        next = undefined
        if (stopped || busy()) {
          return
        }
        pending = true
        lastSent = performance.now()
        try {
          await send()
        } finally {
          pending = false
        }
      },
      Math.max(0, lastSent + CLOCK_PERIOD_MS - performance.now())
    )
  }
  const heartbeat = (): void => {
    clearTimeout(deadline)
    deadline = setTimeout(fault, FIRMWARE_TIMEOUT_MS)
    schedule()
  }
  return {
    start() {
      lastSent = performance.now()
      heartbeat()
    },
    heartbeat,
    schedule,
    stop() {
      stopped = true
      clearTimeout(deadline)
      clearTimeout(next)
    }
  }
}

export async function attachD200(
  device: D200HidDevice,
  signal: AbortSignal,
  onKey: OnKey,
  onFault: () => void,
  onHeartbeat: () => void,
  onNavigationQueued: () => void = () => {}
): Promise<D200Connection> {
  let closed = false
  let woke = false
  let identity: ((match: boolean) => void) | undefined
  let opened: Promise<void> | undefined
  const keys = createKeyGate(onKey, onNavigationQueued)
  const writer = createReportWriter(device)

  const listen = (event: HidInput): void => {
    if (closed || !event.isTrusted || event.reportId !== 0) {
      return
    }
    const input = readD200Report(event.data)
    if (input?.kind === 'identity') {
      identity?.(input.d200)
    } else if (input?.kind === 'heartbeat') {
      if (woke) {
        clock.heartbeat()
      }
      onHeartbeat()
    } else if (input?.kind === 'key') {
      if (input.down) {
        keys.press(input.index)
      } else {
        keys.release(input.index)
      }
    }
  }
  const assertLive = (deadline = Infinity): void => {
    signal.throwIfAborted()
    if (closed) {
      throw new Error('D200 disconnected')
    }
    if (performance.now() > deadline) {
      throw new Error('D200 page timed out')
    }
  }
  const command = (name: Parameters<typeof d200Command>[0]): Promise<void> =>
    writer.exclusive(async () => {
      assertLive()
      await writer.write(d200Command(name))
    })
  /** After a rejected write, lets a pending `disconnect` end this connection before it is a fault. */
  const awaitUnplug = async (): Promise<void> => {
    if (closed || writer.lastWrite() !== 'rejected') {
      return
    }
    const { promise, resolve } = Promise.withResolvers<void>()
    const stop = (): void => resolve()
    const timer = setTimeout(stop, UNPLUG_GRACE_MS)
    signal.addEventListener('abort', stop, { once: true })
    await promise
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }

  const retire = async (handle: Promise<void>): Promise<void> => {
    // An open timed out in Chromium can still complete. Close that handle if/when it does.
    await handle
    try {
      await writer.exclusive(async () => {
        // A timed-out report may still land, so nothing can safely follow it.
        if (woke && writer.lastWrite() !== 'timeout') {
          await writer.finishArchive(performance.now() + PAGE_TIMEOUT_MS)
          await writer.write(d200Command('lock'))
        }
      })
    } finally {
      await device.close()
    }
  }
  const dispose = (): void => {
    if (closed) {
      return
    }
    closed = true
    identity?.(false)
    device.removeEventListener('inputreport', listen)
    signal.removeEventListener('abort', dispose)
    clock.stop()
    keys.stop()
    if (opened) {
      retiring.set(
        device,
        retire(opened).catch(() => {})
      )
    }
  }
  const fault = (): void => {
    if (!closed) {
      dispose()
      onFault()
    }
  }

  const clock = createD200Clock(
    async () => {
      try {
        await command('clock')
      } catch {
        await awaitUnplug()
        if (writer.lastWrite() !== 'ok') {
          fault()
        }
      }
    },
    keys.isDrawing,
    fault
  )

  signal.throwIfAborted()
  signal.addEventListener('abort', dispose, { once: true })
  device.addEventListener('inputreport', listen)
  try {
    const previous = retiring.get(device)
    if (previous) {
      await within(previous, RETIRE_TIMEOUT_MS)
      assertLive()
    }
    opened = device.open()
    await writer.settle(opened)
    await command('clock')
    const match = Promise.withResolvers<boolean>()
    identity = match.resolve
    await command('identify')
    if (!(await within(match.promise, REPORT_TIMEOUT_MS))) {
      throw new Error('Unsupported D200 firmware')
    }
    identity = undefined
    woke = true
    await command('wake')
    clock.start()
    const epoch = createNonSecureContextUuid()
    let revision = 0
    const upload = (
      images: ReadonlyMap<DeckKey, Uint8Array>,
      full: boolean,
      deadline: number
    ): Promise<void> =>
      writer.writeArchive([...d200PageReports(images, full, `${epoch}-${++revision}`)], () =>
        assertLive(deadline)
      )
    return {
      draw: async (images, full) => {
        keys.beginDraw()
        try {
          await writer.exclusive(async () => {
            assertLive()
            const deadline = performance.now() + PAGE_TIMEOUT_MS
            try {
              await upload(images, full, deadline)
            } catch (error) {
              if (closed || !writer.isMidArchive() || writer.lastWrite() !== 'rejected') {
                throw error
              }
              await writer.finishArchive(deadline)
              await upload(images, full, deadline)
            }
          })
          if (!closed) {
            keys.showView()
          }
        } catch (error) {
          await awaitUnplug()
          throw error
        } finally {
          keys.endDraw()
          if (!closed && !keys.isDrawing()) {
            clock.schedule()
          }
        }
      },
      dispose
    }
  } catch (error) {
    await awaitUnplug()
    dispose()
    throw error
  }
}
