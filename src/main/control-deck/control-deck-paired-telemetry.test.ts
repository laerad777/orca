import '#shared/remote-runtime/host-store/environment-store-worker-test-fixture'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createListenerSet } from '#shared/collections/listener-set'
import { addEnvironmentFromPairingCode } from '#shared/remote-runtime/host-store/runtime-environment-store'
import type { DeckReadings } from '#shared/control-deck/deck-telemetry'
import { watchPairedDeckTelemetry } from './control-deck-paired-feed'
import { setDeckSourceProfile } from '../runtime/control-deck/control-deck-source'
import {
  DECK_PROFILE_FILE,
  DECK_TELEMETRY_FILE
} from '../runtime/control-deck/control-deck-profile'
import { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OrcaRuntimeRpcServer } from '../runtime/rpc/server/runtime-rpc'
import { readRuntimeMetadata } from '../runtime/rpc/server/runtime-metadata'
import { sendRequest } from '../runtime/rpc/server/runtime-rpc-test-harness'

// Real loopback pairing, stream setup and a file-watcher deadline share this test's time budget.
it('shares only the opted-in host’s counts and clears them on consent and device revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orca-deck-pair-'))
  const sourceRoot = join(root, 'source')
  const consumerRoot = join(root, 'consumer')
  const sourceProfile = join(sourceRoot, 'profiles', 'source')
  const consumerProfile = join(consumerRoot, 'profiles', 'consumer')
  await Promise.all([
    mkdir(sourceProfile, { recursive: true }),
    mkdir(consumerProfile, { recursive: true })
  ])
  const source = new OrcaRuntimeService()
  const consumer = new OrcaRuntimeService()
  const sourceLocks = createListenerSet()
  let sourceLocked = false
  const lockSource = (locked: boolean): void => {
    sourceLocked = locked
    sourceLocks.notify()
  }
  setDeckSourceProfile(source, {
    kind: 'desktop',
    directory: () => sourceProfile,
    isLocked: () => sourceLocked,
    isScreenOpen: () => true,
    onLockChange: sourceLocks.subscribe
  })
  const host = new OrcaRuntimeRpcServer({
    runtime: source,
    userDataPath: sourceRoot,
    enableWebSocket: true,
    pinnedBindHost: '127.0.0.1',
    wsPort: 0
  })
  const desk = new OrcaRuntimeRpcServer({ runtime: consumer, userDataPath: consumerRoot })
  const cleanups: (() => void)[] = []
  const write = async (dir: string, file: string, value: unknown): Promise<void> => {
    const temp = join(dir, `${file}.tmp`)
    await writeFile(temp, JSON.stringify(value), { mode: 0o600 })
    await rename(temp, join(dir, file))
  }
  try {
    await Promise.all([host.start(), desk.start()])
    const offer = host.createPairingOffer({
      scope: 'runtime',
      address: '127.0.0.1',
      name: 'Synthetic deck'
    })
    if (!offer.available) {
      throw new Error('Synthetic loopback pairing unavailable')
    }
    const environment = await addEnvironmentFromPairingCode(consumerRoot, {
      name: 'Synthetic source',
      pairingCode: offer.pairingUrl
    })
    const observedAt = 1_800_000_000_000
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(observedAt)
    const reading = (value: number | string, at = observedAt) => ({
      value,
      observedAt: at,
      expiresAt: at + 60_000
    })
    await write(sourceProfile, DECK_TELEMETRY_FILE, {
      version: 2,
      revision: 1,
      counts: { inquiries: reading(0) },
      statuses: {}
    })
    await write(consumerProfile, DECK_TELEMETRY_FILE, {
      version: 2,
      revision: 1,
      counts: { inquiries: reading(99) },
      statuses: {}
    })
    let receive: (state: string, data: DeckReadings | null) => void
    const subscribe = (): (() => void) => {
      const close = watchPairedDeckTelemetry(
        environment.id,
        (state, data) => receive(state, data),
        consumerRoot
      )
      cleanups.push(close)
      return close
    }
    const next = (match: (state: string, data: DeckReadings | null) => boolean) => {
      const result = Promise.withResolvers<DeckReadings | null>()
      receive = (state, data) => {
        if (match(state, data)) {
          result.resolve(data)
        }
      }
      return result.promise
    }
    const refused = next((state) => state === 'unavailable')
    subscribe()
    await expect(refused).resolves.toBeNull()
    await write(sourceProfile, DECK_PROFILE_FILE, { telemetryShareWith: [offer.deviceId] })
    const initial = next(
      (state, data) =>
        state === 'paired' &&
        data?.counts.inquiries !== undefined &&
        data.counts.activeWorkers !== undefined
    )
    const close = subscribe()
    await expect(initial).resolves.toMatchObject({
      counts: { inquiries: { value: 0 }, activeWorkers: { value: 0 } }
    })
    const liveUpdate = next(
      (state, data) => state === 'paired' && data?.counts.inquiries?.value === 1
    )
    await write(sourceProfile, DECK_TELEMETRY_FILE, {
      version: 2,
      revision: 2,
      counts: { inquiries: reading(1) },
      statuses: {}
    })
    await expect(liveUpdate).resolves.toMatchObject({ counts: { inquiries: reading(1) } })
    const clear = next((state) => state === 'unavailable')
    await write(sourceProfile, DECK_PROFILE_FILE, { telemetryShareWith: [] })
    await expect(clear).resolves.toBeNull()
    close()
    await write(sourceProfile, DECK_PROFILE_FILE, { telemetryShareWith: [offer.deviceId] })
    const dueAt = observedAt + 2_100
    const waitingForDue = next(
      (state, data) => state === 'paired' && data?.counts.inquiries?.value === 2
    )
    await write(sourceProfile, DECK_TELEMETRY_FILE, {
      version: 2,
      revision: 3,
      counts: { inquiries: reading(2) },
      statuses: { phone1: reading('offline', dueAt) }
    })
    const closeDuringOutage = subscribe()
    expect((await waitingForDue)?.statuses).toEqual({})
    const atDeadline = next((_, data) => !!data?.statuses.phone1)
    vi.setSystemTime(dueAt)
    const due = await atDeadline
    expect(due?.statuses).toEqual({ phone1: reading('offline', dueAt) })
    closeDuringOutage()
    const pendingAt = dueAt + 3000
    const pending = next((state, data) => state === 'paired' && data?.counts.inquiries?.value === 3)
    await write(sourceProfile, DECK_TELEMETRY_FILE, {
      version: 2,
      revision: 4,
      counts: { inquiries: reading(3) },
      statuses: { phone1: reading('offline', pendingAt) }
    })
    subscribe()
    expect((await pending)?.statuses).toEqual({})
    const superseded = next(
      (state, data) => state === 'paired' && data?.counts.inquiries?.value === 4
    )
    await write(sourceProfile, DECK_TELEMETRY_FILE, {
      version: 2,
      revision: 5,
      counts: { inquiries: reading(4) },
      statuses: {}
    })
    expect((await superseded)?.statuses).toEqual({})
    const locked = next((state) => state === 'paused')
    lockSource(true)
    await expect(locked).resolves.toBeNull()
    // The same subscription resumes; nothing subscribes again.
    const reopened = next(
      (state, data) => state === 'paired' && data?.counts.inquiries?.value === 4
    )
    lockSource(false)
    expect((await reopened)?.statuses).toEqual({})
    const disconnected = next((state) => state === 'unavailable')
    const metadata = readRuntimeMetadata(sourceRoot)!
    await expect(
      sendRequest(metadata.transports[0]!.endpoint, {
        id: 'revoke',
        authToken: metadata.authToken,
        method: 'pairing.revokeDevice',
        params: { deviceId: offer.deviceId }
      })
    ).resolves.toMatchObject({ ok: true, result: { status: 'revoked' } })
    await expect(disconnected).resolves.toBeNull()
  } finally {
    vi.useRealTimers()
    for (const close of cleanups) {
      close()
    }
    await Promise.all([host.stop(), desk.stop()])
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)
