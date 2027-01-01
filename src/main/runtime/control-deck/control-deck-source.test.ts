import { chmod, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createListenerSet } from '#shared/collections/listener-set'
import type { DeckTelemetryEvent } from '#shared/control-deck/deck-telemetry'
import { notifyHostMemorySample } from '../../memory/host-memory-sample-tick'
import { OrcaRuntimeService } from '../orca-runtime'
import { DECK_PROFILE_FILE, DECK_TELEMETRY_FILE } from './control-deck-profile'
import { setDeckSourceProfile, subscribeDeckSource } from './control-deck-source'

// Tests deliver watch events themselves: the operating system's timing is what these cases vary.
const watching = vi.hoisted(() => new Set<(event: string, filename: string | null) => void>())
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  watch: (_path: string, _options: object, listener: (e: string, f: string | null) => void) => {
    watching.add(listener)
    return { once: () => {}, close: () => watching.delete(listener) }
  }
}))

const readWorkerCount = vi.hoisted(() =>
  vi.fn<(path: string, read: string, args: null, signal: AbortSignal) => Promise<number>>()
)
vi.mock(
  '../orchestration/db/reader-worker/orchestration-reader-client',
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    orchestrationReader: () => ({ readFile: readWorkerCount })
  })
)

const START = 1_800_000_000_000
const DEVICE = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const CONSENT = JSON.stringify({ telemetryShareWith: [DEVICE] })
let directory: string
let stops: (() => Promise<void>)[]

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(START)
  stops = []
  directory = await mkdtemp(join(tmpdir(), 'orca-deck-source-'))
  await config(CONSENT)
  await inquiries(1, 1)
})
afterEach(async () => {
  try {
    await Promise.all(stops.map((stop) => stop()))
    await rm(directory, { recursive: true, force: true })
  } finally {
    vi.useRealTimers()
    vi.restoreAllMocks()
    readWorkerCount.mockReset()
  }
})

async function replace(file: string, text: string): Promise<void> {
  await writeFile(join(directory, `${file}.tmp`), text, { mode: 0o600 })
  await rename(join(directory, `${file}.tmp`), join(directory, file))
}
const config = (text: string): Promise<void> => replace(DECK_PROFILE_FILE, text)
function inquiries(value: number, revision: number): Promise<void> {
  return replace(
    DECK_TELEMETRY_FILE,
    JSON.stringify({
      version: 2,
      revision,
      counts: { inquiries: { value, observedAt: START, expiresAt: START + 600_000 } },
      statuses: { phone1: { value: 'offline', observedAt: START, expiresAt: START + 60_000 } }
    })
  )
}
const changed = (file: string): void =>
  [...watching].forEach((listener) => listener('rename', file))

type DeckHost = {
  desktop: { screenOpen: boolean }
  setLocked: (locked: boolean) => void
  signalScreen: () => void
  nextCheck: () => Promise<void>
}

function source(dbFile?: string) {
  const runtime = new OrcaRuntimeService()
  vi.spyOn(runtime.parts.orchestration, 'orchestrationDbPath').mockReturnValue(
    dbFile ?? join(directory, 'absent.sqlite')
  )
  const locks = createListenerSet()
  const desktop: {
    locked: boolean
    screenOpen: boolean
    profile: string | null
    duringNextCheck: () => void
  } = {
    locked: false,
    screenOpen: true,
    profile: directory,
    duringNextCheck: () => {}
  }
  setDeckSourceProfile(runtime, {
    kind: 'desktop',
    directory: () => {
      const run = desktop.duringNextCheck
      desktop.duringNextCheck = () => {}
      run()
      return desktop.profile
    },
    isLocked: () => desktop.locked,
    isScreenOpen: () => desktop.screenOpen,
    onLockChange: locks.subscribe
  })
  const setLocked = (locked: boolean): void => {
    desktop.locked = locked
    locks.notify()
  }
  const subscribe = () => {
    const events: DeckTelemetryEvent[] = []
    const connection = new AbortController()
    const ended = subscribeDeckSource(runtime, DEVICE, connection.signal, (event) => {
      events.push(event)
    })
    stops.push(() => {
      connection.abort()
      return ended
    })
    const values = (from = 0): (number | undefined)[] =>
      events
        .slice(from)
        .flatMap((event) =>
          event.type === 'readings' && event.data?.counts.inquiries
            ? [event.data.counts.inquiries.value]
            : []
        )
    const shows = (value: number, from = 0): Promise<void> =>
      vi.waitFor(() => expect(values(from)).toContain(value))
    return { events, connection, ended, values, shows }
  }
  /** Resolves once the next config check has accepted and anything it released has run. */
  const nextCheck = (): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>()
    desktop.duringNextCheck = resolve
    return promise
  }
  return { desktop, setLocked, subscribe, runtime, signalScreen: locks.notify, nextCheck }
}

it('keeps sharing through an event for a write made before the session', async () => {
  const session = source().subscribe()
  changed(DECK_PROFILE_FILE)
  await session.shows(1)
  changed(DECK_PROFILE_FILE)
  await inquiries(2, 2)
  changed(DECK_TELEMETRY_FILE)
  await session.shows(2)
  expect(session.events.map(({ type }) => type)).not.toContain('end')
})

it.each<[string, () => Promise<unknown>]>([
  ['withdrawn consent', () => config(JSON.stringify({ telemetryShareWith: [OTHER] }))],
  ['a replacement with the same text', () => config(CONSENT)],
  [
    'consent withdrawn and given back before the check',
    async () => {
      await config('{}')
      await config(CONSENT)
    }
  ],
  ['a missing file', () => rm(join(directory, DECK_PROFILE_FILE))],
  ['malformed text', () => writeFile(join(directory, DECK_PROFILE_FILE), '{"telemetryShare')],
  ...(process.platform === 'win32'
    ? []
    : ([
        ['a file others can read', () => chmod(join(directory, DECK_PROFILE_FILE), 0o644)]
      ] satisfies [string, () => Promise<unknown>][]))
])('ends for good on %s, while sharing or locked', async (_name, change) => {
  for (const locked of [false, true]) {
    await config(CONSENT)
    const host = source()
    const session = host.subscribe()
    await session.shows(1)
    host.setLocked(locked)
    await change()
    // A new reading and the config change arrive together; the reading must not get out.
    await inquiries(2, 2)
    changed(DECK_TELEMETRY_FILE)
    changed(DECK_PROFILE_FILE)
    await session.ended
    const { length } = session.events
    expect(session.events.at(-1)).toEqual({ type: 'end' })
    expect(session.values()).not.toContain(2)
    await config(CONSENT)
    host.setLocked(true)
    host.setLocked(false)
    changed(DECK_PROFILE_FILE)
    await inquiries(1, 3)
    const next = host.subscribe()
    await next.shows(1)
    expect(session.events).toHaveLength(length)
    next.connection.abort()
    await next.ended
  }
})

it('withholds readings from the lock event on, and resumes the same session with new ones', async () => {
  const host = source()
  const session = host.subscribe()
  await session.shows(1)
  // The worker count is read once here, so only the telemetry file can cause a later lock check.
  await vi.waitFor(() =>
    expect(session.events.at(-1)).toMatchObject({
      data: { counts: { activeWorkers: { value: 0 } } }
    })
  )
  // Lock in the middle of the check that would have released a reading.
  host.desktop.duringNextCheck = () => host.setLocked(true)
  await inquiries(2, 2)
  changed(DECK_TELEMETRY_FILE)
  await vi.waitFor(() => expect(session.events.at(-1)).toMatchObject({ type: 'paused' }))
  const paused = session.events.length
  expect(session.values()).not.toContain(2)
  // Lock again before the unlock's check finishes.
  const checked = Promise.withResolvers<void>()
  host.desktop.duringNextCheck = () => {
    host.setLocked(true)
    checked.resolve()
  }
  host.setLocked(false)
  await checked.promise
  await inquiries(3, 3)
  changed(DECK_TELEMETRY_FILE)
  expect(session.events).toHaveLength(paused)
  await inquiries(4, 4)
  host.setLocked(false)
  await session.shows(4, paused)
  expect(session.values(paused).every((value) => value === 4)).toBe(true)
  const revisions = session.events.flatMap((event) => ('revision' in event ? event.revision : []))
  expect(revisions).toEqual(revisions.toSorted((a, b) => a - b))
  expect(new Set(revisions).size).toBe(revisions.length)
})

it('revalidates producer order and absolute expiry from disk on the same subscription', async () => {
  // Keep the DB read pending so the first resumed frame is the file validation result.
  const dbFile = join(directory, 'fixture.sqlite')
  await writeFile(dbFile, '')
  const pending = Promise.withResolvers<number>()
  readWorkerCount.mockReturnValue(pending.promise)
  try {
    await inquiries(41, 1)
    const host = source(dbFile)
    const session = host.subscribe()
    await session.shows(41)
    await inquiries(42, 2)
    changed(DECK_TELEMETRY_FILE)
    await session.shows(42)

    host.setLocked(true)
    vi.setSystemTime(START + 60_000)
    const unchanged = session.events.length
    host.setLocked(false)
    await session.shows(42, unchanged)
    expect(session.events[unchanged]).toEqual({
      type: 'readings',
      revision: expect.any(Number),
      data: {
        counts: { inquiries: { value: 42, observedAt: START, expiresAt: START + 600_000 } },
        statuses: {}
      }
    })
    for (const write of [
      () => inquiries(41, 1),
      () => inquiries(99, 2),
      () =>
        replace(
          DECK_TELEMETRY_FILE,
          JSON.stringify({
            observedAt: START,
            expiresAt: START + 300_000,
            counts: { inquiries: 99 },
            statuses: {}
          })
        ),
      () => rm(join(directory, DECK_TELEMETRY_FILE)),
      () => replace(DECK_TELEMETRY_FILE, '{')
    ]) {
      host.setLocked(true)
      const paused = session.events.length
      await write()
      host.setLocked(false)
      await vi.waitFor(() =>
        expect(session.events[paused]).toMatchObject({ type: 'readings', data: null })
      )
    }
    host.setLocked(true)
    const resumed = session.events.length
    await inquiries(43, 3)
    host.setLocked(false)
    await session.shows(43, resumed)
  } finally {
    pending.resolve(0)
  }
})

it('pauses on the first memory sample that sees a missed lock and resumes from a file signal', async () => {
  const host = source()
  const session = host.subscribe()
  await session.shows(1)
  const before = session.events.length
  host.desktop.screenOpen = false
  notifyHostMemorySample()
  expect(session.events.slice(before)).toEqual([{ type: 'paused', revision: expect.any(Number) }])

  await inquiries(2, 2)
  const checked = host.nextCheck()
  changed(DECK_TELEMETRY_FILE)
  await checked
  expect(session.values(before)).toEqual([])
  host.desktop.screenOpen = true
  changed(DECK_TELEMETRY_FILE)
  await session.shows(2, before)
})

it('pauses when a deferred file refresh sees a lock after the file signal', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const host = source()
  const session = host.subscribe()
  await session.shows(1)
  await inquiries(2, 2)
  changed(DECK_TELEMETRY_FILE)
  const before = session.events.length
  host.desktop.screenOpen = false
  vi.advanceTimersByTime(40)
  expect(session.events.slice(before)).toEqual([{ type: 'paused', revision: expect.any(Number) }])
})

it('cancels a busy worker read when a worker event detects a missed lock', async () => {
  const dbFile = join(directory, 'fixture.sqlite')
  await writeFile(dbFile, '')
  const first = Promise.withResolvers<AbortSignal>()
  const stale = Promise.withResolvers<number>()
  const running = Promise.withResolvers<AbortSignal>()
  const fresh = Promise.withResolvers<number>()
  readWorkerCount
    .mockImplementationOnce((_path, _read, _args, signal) => {
      first.resolve(signal)
      return stale.promise
    })
    .mockImplementation((_path, _read, _args, signal) => {
      running.resolve(signal)
      return fresh.promise
    })
  const host = source(dbFile)
  const session = host.subscribe()
  try {
    await session.shows(1)
    const oldSignal = await first.promise
    host.desktop.screenOpen = false
    host.runtime.parts.events.emitClientEvent({ type: 'agentOrchestrationChanged' })
    expect(oldSignal.aborted).toBe(true)
    expect(session.events.at(-1)).toMatchObject({ type: 'paused' })
    const paused = session.events.length
    host.runtime.parts.events.emitClientEvent({ type: 'agentOrchestrationChanged' })
    notifyHostMemorySample()
    host.desktop.screenOpen = true
    host.signalScreen()
    const newSignal = await running.promise
    stale.resolve(97)
    fresh.resolve(13)
    await vi.waitFor(() =>
      expect(session.events.at(-1)).toMatchObject({
        type: 'readings',
        data: { counts: { activeWorkers: { value: 13 } } }
      })
    )
    expect(
      session.events
        .slice(paused)
        .map((event) =>
          event.type === 'readings' ? event.data?.counts.activeWorkers?.value : undefined
        )
    ).not.toContain(97)
    session.connection.abort()
    expect(newSignal.aborted).toBe(true)
    await session.ended
  } finally {
    stale.resolve(97)
    fresh.resolve(13)
  }
})

it.each<[string, (host: DeckHost) => Promise<void>]>([
  [
    'closed only while the unlock event is delivered',
    async (host) => {
      host.setLocked(true)
      host.desktop.screenOpen = false
      host.setLocked(false)
      host.desktop.screenOpen = true
    }
  ],
  [
    'closed until after the unlock event',
    async (host) => {
      host.setLocked(true)
      host.desktop.screenOpen = false
      const checked = host.nextCheck()
      host.setLocked(false)
      await checked
      expect(watching.size).toBe(1)
      host.desktop.screenOpen = true
      host.signalScreen()
    }
  ],
  [
    'closed and open again with no lock event',
    async (host) => {
      host.desktop.screenOpen = false
      host.signalScreen()
      const checked = host.nextCheck()
      changed(DECK_TELEMETRY_FILE)
      await checked
      expect(watching.size).toBe(1)
      host.desktop.screenOpen = true
      changed(DECK_TELEMETRY_FILE)
    }
  ]
])('resumes the same session when the screen reads %s', async (_name, reopen) => {
  const host = source()
  const session = host.subscribe()
  await session.shows(1)
  const before = session.events.length
  await reopen(host)
  await session.shows(1, before)
  const types = session.events.slice(before).map(({ type }) => type)
  expect(types.filter((type) => type === 'paused')).toHaveLength(1)
  expect(types).not.toContain('end')
  expect(watching.size).toBe(2)
})

it('settles rapid lock changes on the last one with one set of readers', async () => {
  const host = source()
  const session = host.subscribe()
  await session.shows(1)
  const churn = (): void => {
    for (let index = 0; index < 20; index++) {
      host.setLocked(true)
      host.desktop.screenOpen = index % 2 === 0
      host.setLocked(false)
      host.signalScreen()
    }
    host.desktop.screenOpen = true
  }
  churn()
  host.setLocked(true)
  const paused = session.events.length
  // The last lock withdrew every earlier unlock, so this check has nothing to release.
  const checked = host.nextCheck()
  changed(DECK_PROFILE_FILE)
  await checked
  expect(session.events).toHaveLength(paused)
  expect(session.events.at(-1)).toMatchObject({ type: 'paused' })
  expect(watching.size).toBe(1)
  churn()
  await session.shows(1, paused)
  expect(watching.size).toBe(2)
})

it.each<[string, (unlock: () => void, connection: AbortController) => Promise<void>]>([
  [
    'consent is withdrawn',
    async (unlock) => {
      await config('{}')
      unlock()
    }
  ],
  [
    'the device disconnects',
    async (unlock, connection) => {
      unlock()
      connection.abort()
    }
  ]
])('never resumes when %s before the unlock is checked', async (_name, revoke) => {
  const host = source()
  const session = host.subscribe()
  await session.shows(1)
  host.setLocked(true)
  const paused = session.events.length
  await revoke(() => host.setLocked(false), session.connection)
  host.signalScreen()
  await session.ended
  await config(CONSENT)
  host.signalScreen()
  changed(DECK_TELEMETRY_FILE)
  const next = host.subscribe()
  await next.shows(1)
  expect(session.values(paused)).toEqual([])
})

it('pauses before its first reading when startup discovers a missed lock', async () => {
  const host = source()
  vi.spyOn(host.runtime.parts.orchestration, 'orchestrationDbPath').mockImplementationOnce(() => {
    host.desktop.screenOpen = false
    return join(directory, 'absent.sqlite')
  })
  const session = host.subscribe()
  await vi.waitFor(() => expect(session.events).toEqual([{ type: 'paused', revision: 1 }]))
  expect(watching.size).toBe(1)
  host.desktop.screenOpen = true
  host.signalScreen()
  await session.shows(1)
})

it('never starts a session without consent, or one that was not sharing before the lock', async () => {
  const host = source()
  await config(JSON.stringify({ telemetryShareWith: [OTHER] }))
  const refused = host.subscribe()
  await refused.ended
  await config(CONSENT)
  const early = host.subscribe()
  host.setLocked(true)
  await early.ended
  const late = host.subscribe()
  await late.ended
  host.setLocked(false)
  host.desktop.screenOpen = false
  const covered = host.subscribe()
  await covered.ended
  for (const { events } of [refused, early, late, covered]) {
    expect(events).toEqual([{ type: 'end' }])
  }
})

it('ends a locked session when its device is revoked or the profile is switched', async () => {
  const host = source()
  const revoked = host.subscribe()
  await revoked.shows(1)
  host.setLocked(true)
  const { length } = revoked.events
  revoked.connection.abort()
  await revoked.ended
  host.setLocked(false)
  const switched = host.subscribe()
  await switched.shows(1)
  host.setLocked(true)
  host.desktop.profile = null
  host.setLocked(false)
  await switched.ended
  expect(switched.events.at(-1)).toEqual({ type: 'end' })
  expect(revoked.events).toHaveLength(length)
})
