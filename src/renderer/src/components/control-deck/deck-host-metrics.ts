import { LOCAL_EXECUTION_HOST_ID } from '#shared/execution-host/execution-host'
import type { DeckHostSample, DeckProfile } from '#shared/control-deck/control-deck-contract'
import { callBotRpc } from '@/lib/bot-hosts'
import { RuntimeRpcCallError } from '@/runtime/rpc/calls/runtime-rpc-result'
import { resolveDeckBot } from './deck-orca-provider'
import type { DeckValues } from './deck-pages'

export type DeckHostMetrics = {
  refresh: (profile: DeckProfile, manual?: boolean) => void
  setLocal: (sample: DeckHostSample) => void
  switchHost: (profile: DeckProfile) => void
  reset: () => void
}

export function createDeckHostMetrics(values: DeckValues, publish: () => void): DeckHostMetrics {
  let local: DeckHostSample = null
  let timer: number | undefined
  let key: string | undefined
  let slot: 0 | 1 = 0
  let request: AbortController | undefined
  const refresh = (profile: DeckProfile, manual = false): void => {
    const ids = profile.botIds ?? []
    const [first, second] = ids.map((id) => (id ? resolveDeckBot(id) : null))
    const bot = slot === 0 ? first : second
    const source =
      ids.length === 0 || bot?.hostId === LOCAL_EXECUTION_HOST_ID
        ? 'local'
        : bot
          ? slot === 0
            ? 'bot1'
            : 'bot2'
          : 'host unavailable'
    const nextKey = `${source}:${bot?.hostId ?? ''}`
    values.switchHost = ids.length === 2 && (!first || !second || first.hostId !== second.hostId)
    if (nextKey === key && !manual) {
      return
    }
    window.clearTimeout(timer)
    request?.abort()
    key = nextKey
    values.hostSource = source
    values.host = source === 'local' ? local : null
    if (!bot || source === 'local' || source === 'host unavailable') {
      return
    }
    const attempt = new AbortController()
    request = attempt
    const poll = async (): Promise<void> => {
      let unsupported = false
      try {
        const sample = await callBotRpc(bot, 'diagnostics.hostMetrics', undefined, {
          timeoutMs: 5_000,
          background: true,
          signal: attempt.signal
        })
        if (attempt.signal.aborted) {
          return
        }
        const now = Date.now()
        values.host =
          sample &&
          Number.isSafeInteger(sample.observedAt) &&
          sample.observedAt <= now &&
          sample.observedAt + 60_000 > now &&
          Number.isFinite(sample.ramPercent) &&
          sample.ramPercent >= 0 &&
          sample.ramPercent <= 100 &&
          (sample.load === null || (Number.isFinite(sample.load) && sample.load >= 0))
            ? {
                source,
                load: sample.load,
                ramPercent: sample.ramPercent,
                expiresAt: sample.observedAt + 60_000
              }
            : null
      } catch (error) {
        if (attempt.signal.aborted) {
          return
        }
        values.host = null
        unsupported = error instanceof RuntimeRpcCallError && error.code === 'method_not_found'
      }
      if (!unsupported) {
        timer = window.setTimeout(() => void poll(), 30_000)
      }
      publish()
    }
    void poll()
  }
  return {
    refresh,
    setLocal(sample: DeckHostSample) {
      local = sample
      if (values.hostSource === 'local') {
        values.host = sample
      }
    },
    switchHost(profile: DeckProfile) {
      slot = slot === 0 ? 1 : 0
      refresh(profile)
    },
    reset() {
      window.clearTimeout(timer)
      request?.abort()
      key = undefined
      slot = 0
      local = null
      values.host = null
    }
  }
}
