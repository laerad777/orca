import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DeckTelemetryEvent } from '#shared/control-deck/deck-telemetry'
import type { RemoteRuntimeTransportSubscriptionCallbacks } from '#shared/remote-runtime/requests/remote-runtime-subscription-contract'
import { watchPairedDeckTelemetry } from './control-deck-paired-feed'

const peer = vi.hoisted((): { callbacks?: RemoteRuntimeTransportSubscriptionCallbacks } => ({}))
vi.mock('#shared/remote-runtime/host-store/runtime-environment-store', () => ({
  listEnvironments: async () => [
    { id: 'source', preferredEndpointId: 'loopback', endpoints: [{ id: 'loopback' }] }
  ]
}))
vi.mock('#shared/remote-runtime/host-catalog/runtime-environments', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getPreferredPairedRuntimeConnection: () => ({ endpoint: 'ws://127.0.0.1:1' })
}))
vi.mock('#shared/remote-runtime/requests/remote-runtime-subscription-transport', () => ({
  subscribeRemoteRuntimeTransport: async (
    _connection: unknown,
    _method: string,
    _params: unknown,
    _timeoutMs: number,
    callbacks: RemoteRuntimeTransportSubscriptionCallbacks
  ) => {
    peer.callbacks = callbacks
    return { close: () => {} }
  }
}))

const START = 1_800_000_000_000
let close: () => void
let states: string[]

beforeEach(async () => {
  vi.useFakeTimers()
  vi.setSystemTime(START)
  states = []
  close = watchPairedDeckTelemetry('source', (state) => states.push(state), '/synthetic')
  await vi.advanceTimersByTimeAsync(0)
})
afterEach(() => {
  close()
  vi.useRealTimers()
})

function send(result: DeckTelemetryEvent): void {
  peer.callbacks?.onResponse({
    id: 'stream',
    ok: true,
    result,
    _meta: { runtimeId: 'source-runtime' }
  })
}

it('gives up on a source that never answers', async () => {
  await vi.advanceTimersByTimeAsync(14_999)
  expect(states).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(states).toEqual(['unavailable'])
})

it('keeps the stream of a source that locked before its first reading', async () => {
  send({ type: 'paused', revision: 1 })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(states).toEqual(['paused'])
  send({ type: 'readings', revision: 2, data: null })
  expect(states).toEqual(['paused', 'paired'])
  send({ type: 'end' })
  expect(states).toEqual(['paused', 'paired', 'unavailable'])
})
