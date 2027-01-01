import type { Bot } from '#shared/bot-types'
import { botChangeConcerns } from '#shared/bots/core/bot-change-scope'
import type { BotItemsListRead } from '#shared/bots/items/bot-item-schema'
import { isBotItemSnoozed, type BotItem } from '#shared/bots/items/bot-items'
import type { DeckProfile } from '#shared/control-deck/control-deck-contract'
import {
  readBotHostIds,
  readBotHostListed,
  readBotHostState,
  readHostBots,
  subscribeToBotChanges
} from '@/lib/bot-catalog-snapshot'
import { botRefKey, callBotRpc } from '@/lib/bot-hosts'
import { onBotsChanged } from '@/lib/bots-changed-window-event'
import { useAppStore } from '@/store'
import { subscribeAppStoreKeys } from '@/store/use-app-store-keys'
import { selectBotsEnabled } from '@/lib/bots-enabled'
import type { DeckOrcaData, DeckReviewEntry } from './deck-pages'

export const EMPTY_DECK_ORCA: DeckOrcaData = {
  decisions: null,
  running: null,
  homes: [],
  entries: [],
  partial: false
}

export const activeDeckAsk = (item: BotItem): string | null =>
  item.waitingAsk ?? item.question?.eventId ?? null

export function resolveDeckBot(id: string): Bot | null {
  // Keep offline catalog entries in the collision check; a duplicate must not silently change host.
  const matches = readBotHostIds().flatMap((host) =>
    readHostBots(host).filter((bot) => bot.id === id)
  )
  const bot = matches[0]
  return matches.length === 1 &&
    bot &&
    readBotHostListed(bot.hostId) &&
    readBotHostState(bot.hostId) === 'live'
    ? bot
    : null
}

export function watchDeckOrca(
  profile: DeckProfile,
  publish: (data: DeckOrcaData) => void
): () => void {
  const ids = profile.botIds ?? []
  let active = true
  let revision = 0
  let bots: (Bot | null)[] = []
  let wake: number | undefined
  let pending: number | undefined
  let previous: DeckOrcaData | undefined
  const reads = new Map<string, BotItemsListRead>()
  const tickets = new Map<string, number>()
  const inFlight = new Map<string, number>()
  const dirty = new Set<string>()
  const send = (): void => {
    window.clearTimeout(wake)
    const now = Date.now()
    const entries: DeckReviewEntry[] = []
    let deadline = Infinity
    let answered = 0
    let running = 0
    for (const bot of bots) {
      const key = bot && botRefKey(bot)
      const read = key && !dirty.has(key) && reads.get(key)
      if (!bot || !read) {
        continue
      }
      answered += 1
      running += read.counts.working ?? 0
      for (const item of read.items) {
        if (item.status === 'needs_you' && isBotItemSnoozed(item, now)) {
          deadline = Math.min(deadline, item.snoozedUntil!)
        } else if (
          item.status === 'needs_you' ||
          (item.status === 'working' && item.waitingAsk && !isBotItemSnoozed(item, now))
        ) {
          entries.push({
            bot,
            uid: item.uid,
            askId: activeDeckAsk(item),
            version: item.version,
            needsYou: item.status === 'needs_you'
          })
        }
      }
    }
    const needsYou = entries.filter((entry) => entry.needsYou).length
    const partial = answered > 0 && answered < ids.length
    const homes = bots.map((bot) => bot !== null)
    const next = {
      decisions: answered > 0 ? needsYou : null,
      running: answered > 0 ? running : null,
      homes,
      entries,
      partial
    }
    if (
      !previous ||
      previous.decisions !== next.decisions ||
      previous.running !== next.running ||
      previous.partial !== partial ||
      homes.some((present, i) => present !== previous?.homes[i]) ||
      previous.entries.length !== entries.length ||
      entries.some((entry, i) => {
        const prior = previous?.entries[i]
        return (
          entry.uid !== prior?.uid ||
          entry.version !== prior.version ||
          entry.askId !== prior.askId ||
          botRefKey(entry.bot) !== botRefKey(prior.bot)
        )
      })
    ) {
      previous = next
      publish(next)
    }
    if (deadline < Infinity) {
      wake = window.setTimeout(send, Math.max(1, deadline - now))
    }
  }
  const flush = (): void => {
    pending = undefined
    for (const bot of bots) {
      if (!bot) {
        continue
      }
      const key = botRefKey(bot)
      if (inFlight.has(key) || !dirty.delete(key)) {
        continue
      }
      const ticket = tickets.get(key)!
      inFlight.set(key, ticket)
      void callBotRpc(
        bot,
        'bots.items.owner.list',
        { botId: bot.id, summary: true, closedLimit: 1 },
        { background: true, timeoutMs: 5_000 }
      )
        .then((result) => {
          if (active && ticket === tickets.get(key)) {
            reads.set(key, result)
            send()
          }
        })
        .catch(() => {
          if (active && ticket === tickets.get(key)) {
            reads.delete(key)
            send()
          }
        })
        .finally(() => {
          if (inFlight.get(key) === ticket) {
            inFlight.delete(key)
          }
          if (active && dirty.has(key)) {
            pending ??= window.setTimeout(flush, 80)
          }
        })
    }
  }
  const mark = (key: string): void => {
    reads.delete(key)
    tickets.set(key, ++revision)
    dirty.add(key)
    pending ??= window.setTimeout(flush, 80)
  }
  const catalog = (): void => {
    const next = ids.map((id) =>
      id && selectBotsEnabled(useAppStore.getState()) ? resolveDeckBot(id) : null
    )
    const retained = new Set(next.flatMap((bot) => (bot ? [botRefKey(bot)] : [])))
    for (const key of tickets.keys()) {
      if (!retained.has(key)) {
        tickets.delete(key)
        inFlight.delete(key)
        reads.delete(key)
        dirty.delete(key)
      }
    }
    for (const key of retained) {
      if (!tickets.has(key)) {
        mark(key)
      }
    }
    bots = next
    send()
  }
  const stops = [
    subscribeToBotChanges(catalog),
    subscribeAppStoreKeys(['settings'], catalog),
    onBotsChanged(
      (host, scope) => {
        for (const bot of bots) {
          if (
            bot?.hostId === host &&
            botChangeConcerns(scope, { botId: bot.id, kinds: ['items'] })
          ) {
            mark(botRefKey(bot))
          }
        }
        send()
      },
      undefined,
      { kinds: ['items'] }
    )
  ]
  catalog()
  return () => {
    active = false
    window.clearTimeout(wake)
    window.clearTimeout(pending)
    stops.forEach((stop) => stop())
  }
}
