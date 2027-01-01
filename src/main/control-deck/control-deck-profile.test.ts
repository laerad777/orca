import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { currentDeckValue, nextDeckReadingsChange } from '#shared/control-deck/deck-telemetry'
import { DeckPublicationOrder } from '../runtime/control-deck/control-deck-telemetry-feed'
import {
  DECK_PROFILE_FILE,
  DECK_TELEMETRY_FILE,
  readDeckProfile,
  readDeckTelemetry
} from '../runtime/control-deck/control-deck-profile'

it('admits explicitly observed zero or offline, not stale, untyped or privately unrelated data', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orca-deck-test-'))
  const path = join(directory, DECK_TELEMETRY_FILE)
  const now = 1_800_000_000_000
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  const sample = {
    observedAt: now - 1000,
    expiresAt: now + 30_000,
    counts: { inquiries: 0 },
    statuses: { phone2: 'offline' }
  }
  try {
    await writeFile(path, JSON.stringify(sample), { mode: 0o600 })
    expect((await readDeckTelemetry(directory))?.readings).toEqual({
      counts: {
        inquiries: { value: 0, observedAt: sample.observedAt, expiresAt: sample.expiresAt }
      },
      statuses: {
        phone2: { value: 'offline', observedAt: sample.observedAt, expiresAt: sample.expiresAt }
      }
    })
    const future = { ...sample, observedAt: now + 4_000 }
    await writeFile(path, JSON.stringify(future))
    const ahead = (await readDeckTelemetry(directory))?.readings.counts.inquiries
    expect(currentDeckValue(ahead, now)).toBeUndefined()
    expect(currentDeckValue(ahead, future.observedAt)).toBe(0)
    await writeFile(path, JSON.stringify({ ...sample, expiresAt: now - 1 }))
    expect(await readDeckTelemetry(directory)).toBeNull()
    await writeFile(path, JSON.stringify({ ...sample, counts: { inquiries: '0' } }))
    expect(await readDeckTelemetry(directory)).toBeNull()
    if (process.platform !== 'win32') {
      await writeFile(path, JSON.stringify(sample))
      await chmod(path, 0o644)
      expect(await readDeckTelemetry(directory)).toBeNull()
      await chmod(path, 0o600)
    }
    await writeFile(path, `${JSON.stringify(sample)}${' '.repeat(8192)}`)
    expect(await readDeckTelemetry(directory)).toBeNull()
    await writeFile(
      join(directory, DECK_PROFILE_FILE),
      JSON.stringify({ layout: [['open'], ['anything'], ['refresh']] }),
      { mode: 0o600 }
    )
    await expect(readDeckProfile(directory)).rejects.toThrow(
      'Unable to read private control deck configuration'
    )
  } finally {
    vi.useRealTimers()
    await rm(directory, { recursive: true, force: true })
  }
})

it('keeps independent observations over 1800 seconds and fences delayed revisions and future supersession', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orca-deck-sources-'))
  const base = 1_800_000_000_000
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(base + 2_000_000)
  const time = (seconds: number): number => base + seconds * 1000
  const order = new DeckPublicationOrder()
  const publish = async (revision: number, counts: object, statuses: object): Promise<void> => {
    await writeFile(
      join(directory, DECK_TELEMETRY_FILE),
      JSON.stringify({ version: 2, revision, counts, statuses }),
      { mode: 0o600 }
    )
    order.accept(await readDeckTelemetry(directory))
  }
  const observe = <T>(value: T, start: number, end: number) => ({
    value,
    observedAt: time(start),
    expiresAt: time(end)
  })
  const counts = {
    inquiries: observe(0, 180, 240),
    cancellations: observe(12, 0, 300),
    returns: observe(2, 0, 900)
  }
  const statuses = { phone1: observe('offline', 200, 320) }
  try {
    await publish(1, counts, statuses)
    expect(currentDeckValue(order.readings()?.counts.inquiries, time(200))).toBe(0)
    expect(currentDeckValue(order.readings()?.counts.soldOut, time(200))).toBeUndefined()
    expect(nextDeckReadingsChange(order.readings(), time(200))).toBe(time(240))
    expect(currentDeckValue(order.readings()?.counts.cancellations, time(300))).toBeUndefined()
    expect(currentDeckValue(order.readings()?.statuses.phone1, time(300))).toBe('offline')
    expect(currentDeckValue(order.readings()?.statuses.phone1, time(320))).toBeUndefined()
    expect(currentDeckValue(order.readings()?.counts.returns, time(899))).toBe(2)
    expect(currentDeckValue(order.readings()?.counts.returns, time(900))).toBeUndefined()
    const late = { returns: observe(9, 900, 1800) }
    await publish(3, late, { phone1: observe('attention', 902, 1022) })
    expect(currentDeckValue(order.readings()?.statuses.phone1, time(901))).toBeUndefined()
    expect(currentDeckValue(order.readings()?.statuses.phone1, time(902))).toBe('attention')
    expect(currentDeckValue(order.readings()?.statuses.phone1, time(1022))).toBeUndefined()
    await publish(4, { returns: observe(10, 900, 1800) }, {})
    await publish(2, late, { phone1: observe('online', 903, 1023) })
    expect(currentDeckValue(order.readings()?.statuses.phone1, time(903))).toBeUndefined()
    expect(currentDeckValue(order.readings()?.counts.returns, time(1799))).toBe(10)
    expect(currentDeckValue(order.readings()?.counts.returns, time(1800))).toBeUndefined()
    order.accept(null)
    await publish(4, late, statuses)
    expect(order.readings()).toBeNull()
  } finally {
    vi.useRealTimers()
    await rm(directory, { recursive: true, force: true })
  }
})
