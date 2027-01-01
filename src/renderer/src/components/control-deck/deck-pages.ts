import {
  D200_KEYS,
  type DeckCountMetric,
  type DeckField,
  type DeckFrame,
  type DeckKey,
  type DeckProfile,
  type DeckStatus,
  type DeckHostSample,
  type DeckTile
} from '#shared/control-deck/control-deck-contract'
import { currentDeckValue, type DeckReadings } from '#shared/control-deck/deck-telemetry'
import type { Bot } from '#shared/bot-types'
import { translate as t } from '@/i18n/i18n'
import { deckReviewFrame, type DeckReviewState } from '#shared/control-deck/control-deck-review'

export type DeckReviewEntry = {
  bot: Bot
  uid: string
  askId: string | null
  version: number
  needsYou: boolean
}

export type DeckOrcaData = {
  decisions: number | null
  running: number | null
  homes: readonly boolean[]
  entries: readonly DeckReviewEntry[]
  partial: boolean
}
export type DeckPage = 0 | 1 | 2
export type DeckValues = {
  orca: DeckOrcaData
  telemetry: DeckReadings | null
  host: DeckHostSample
  hostSource: 'local' | `bot${1 | 2}` | 'host unavailable'
  switchHost?: boolean
  motion: boolean
}

const CONTENT_KEYS = D200_KEYS.filter((key) => key !== '2_2' && key !== '4_1')
const unavailable = () => t('settings.controlDeck.tiles.unavailable', 'Unavailable')

function count(label: string, value: number | undefined): DeckTile {
  return { label, value: value?.toString() ?? unavailable() }
}

function statusTile(label: string, reading: DeckStatus | undefined): DeckTile {
  return {
    label,
    value:
      reading === 'online'
        ? t('settings.controlDeck.tiles.online', 'Online')
        : reading === 'offline'
          ? t('settings.controlDeck.tiles.offline', 'Offline')
          : reading === 'attention'
            ? t('settings.controlDeck.tiles.attention', 'Attention')
            : unavailable()
  }
}
function deckTile(field: DeckField, data: DeckValues, now: number): DeckTile {
  const status = (label: string, metric: keyof DeckReadings['statuses']): DeckTile =>
    statusTile(label, currentDeckValue(data.telemetry?.statuses[metric], now))
  const summary = (label: string, value: number | null): DeckTile => ({
    label,
    value:
      value === null
        ? unavailable()
        : data.orca.partial
          ? t('settings.controlDeck.tiles.partialCount', '{{number}} (partial)', { number: value })
          : value.toString()
  })
  const botHome = (label: string, slot: 0 | 1): DeckTile =>
    data.orca.homes[slot]
      ? {
          label,
          value: t('settings.controlDeck.tiles.open', 'Open'),
          action: slot === 0 ? 'bot1' : 'bot2'
        }
      : { label, value: unavailable() }
  const reading = (metric: DeckCountMetric) => currentDeckValue(data.telemetry?.counts[metric], now)
  switch (field) {
    case 'decisions':
      return summary(t('settings.controlDeck.tiles.decisions', 'Needs you'), data.orca.decisions)
    case 'running':
      return summary(t('settings.controlDeck.tiles.running', 'In progress'), data.orca.running)
    case 'csAttention':
      return count(
        t('settings.controlDeck.tiles.csAttention', 'CS attention'),
        reading('csAttention')
      )
    case 'bot1':
      return botHome(t('settings.controlDeck.tiles.bot1', 'Bot home 1'), 0)
    case 'bot2':
      return botHome(t('settings.controlDeck.tiles.bot2', 'Bot home 2'), 1)
    case 'inquiries':
      return count(t('settings.controlDeck.tiles.inquiries', 'Inquiries'), reading('inquiries'))
    case 'stockExposure':
      return count(
        t('settings.controlDeck.tiles.stockExposure', 'Stock exposure'),
        reading('stockExposure')
      )
    case 'soldOut':
      return count(t('settings.controlDeck.tiles.soldOut', 'Sold out'), reading('soldOut'))
    case 'settlements':
      return count(
        t('settings.controlDeck.tiles.settlements', 'Settlements'),
        reading('settlements')
      )
    case 'cancellations':
      return count(
        t('settings.controlDeck.tiles.cancellations', 'Cancellations'),
        reading('cancellations')
      )
    case 'returns':
      return count(t('settings.controlDeck.tiles.returns', 'Returns'), reading('returns'))
    case 'priceAttention':
      return count(
        t('settings.controlDeck.tiles.priceAttention', 'Price checks'),
        reading('priceAttention')
      )
    case 'activeWorkers':
      return count(
        t('settings.controlDeck.tiles.activeWorkers', 'Active workers'),
        reading('activeWorkers')
      )
    case 'load':
      return hostTile(
        t('settings.controlDeck.tiles.load', '1 min load'),
        data.host?.load?.toFixed(2),
        data
      )
    case 'ram':
      return hostTile(
        t('settings.controlDeck.tiles.ram', 'RAM used'),
        data.host ? `${data.host.ramPercent}%` : undefined,
        data
      )
    case 'phone1':
      return status(t('settings.controlDeck.tiles.phone1', 'Phone 1'), field)
    case 'phone2':
      return status(t('settings.controlDeck.tiles.phone2', 'Phone 2'), field)
    case 'phone3':
      return status(t('settings.controlDeck.tiles.phone3', 'Phone 3'), field)
    case 'phone4':
      return status(t('settings.controlDeck.tiles.phone4', 'Phone 4'), field)
    case 'messenger':
      return status(t('settings.controlDeck.tiles.messenger', 'Messenger'), field)
    case 'fleet':
      return status(t('settings.controlDeck.tiles.fleet', 'Fleet health'), field)
    case 'review':
      return { label: t('settings.controlDeck.tiles.review', 'Review in Orca'), action: field }
    case 'open':
      return { label: t('settings.controlDeck.tiles.openOrca', 'Open Orca'), action: field }
    case 'overview':
      return { label: t('settings.controlDeck.tiles.overview', 'Overview'), action: field }
    case 'check':
      return { label: t('settings.controlDeck.tiles.check', 'Check readings'), action: field }
    case 'refresh':
      return { label: t('settings.controlDeck.tiles.refresh', 'Refresh'), action: field }
    case 'motion':
      return {
        label: t('settings.controlDeck.tiles.motion', 'Motion'),
        value: data.motion
          ? t('settings.controlDeck.tiles.on', 'On')
          : t('settings.controlDeck.off', 'Off'),
        action: field
      }
  }
}

function hostTile(label: string, value: string | undefined, data: DeckValues): DeckTile {
  const source = data.host?.source ?? data.hostSource
  const name =
    source === 'local'
      ? t('settings.controlDeck.tiles.localHost', 'Local')
      : source === 'bot1'
        ? t('settings.controlDeck.tiles.botHost1', 'Bot host 1')
        : source === 'bot2'
          ? t('settings.controlDeck.tiles.botHost2', 'Bot host 2')
          : t('settings.controlDeck.tiles.hostUnavailable', 'Host unavailable')
  return {
    label: `${label} · ${name}`,
    value: value ?? unavailable(),
    ...(data.switchHost ? { action: 'metrics-host' } : {})
  }
}

function addNavigation(frame: Map<DeckKey, DeckTile>, page: DeckPage): DeckFrame {
  frame.set('2_2', {
    label: t('settings.controlDeck.tiles.nextPage', 'Next page'),
    value: `${page + 1} / 3`,
    action: 'page'
  })
  frame.set('4_1', { label: t('settings.controlDeck.tiles.return', 'Return'), action: 'return' })
  return frame
}

export function deckPage(
  profile: DeckProfile,
  page: DeckPage,
  data: DeckValues,
  now: number
): DeckFrame {
  const readings = {
    ...data,
    host: data.host && data.host.expiresAt > now ? data.host : null
  }
  const frame = new Map<DeckKey, DeckTile>()
  profile.layout[page].forEach((field, position) => {
    const key = CONTENT_KEYS[position]
    if (key) {
      frame.set(key, deckTile(field, readings, now))
    }
  })
  return addNavigation(frame, page)
}

export const REVIEW_ENTRIES_PER_PAGE = 4

export function deckInboxPage(data: DeckOrcaData, inboxPage: number, page: DeckPage): DeckFrame {
  const frame = new Map<DeckKey, DeckTile>()
  const { entries } = data
  const incomplete = data.partial || data.decisions === null
  const first = inboxPage * REVIEW_ENTRIES_PER_PAGE
  entries.slice(first, first + REVIEW_ENTRIES_PER_PAGE).forEach((entry, index) => {
    const key = CONTENT_KEYS[index]!
    const number = first + index + 1
    frame.set(key, {
      label: entry.askId
        ? t('settings.controlDeck.tiles.question', 'Question {{number}}', { number })
        : t('settings.controlDeck.tiles.reviewItem', 'Review item {{number}}', { number }),
      action: 'review-entry',
      entryIndex: first + index
    })
  })
  if (!entries.length) {
    frame.set('0_0', {
      label: incomplete
        ? unavailable()
        : t('settings.controlDeck.tiles.noItems', 'No items to review')
    })
  } else if (incomplete) {
    frame.set('4_0', { label: t('settings.controlDeck.tiles.partialList', 'Partial list') })
  }
  if (entries.length > REVIEW_ENTRIES_PER_PAGE) {
    frame.set('1_1', {
      label: t('settings.controlDeck.tiles.nextItems', 'Next items'),
      action: 'review-page'
    })
  }
  return addNavigation(frame, page)
}

export function deckReviewPage(review: DeckReviewState, page: DeckPage): DeckFrame {
  return addNavigation(deckReviewFrame(review, t), page)
}

export function nextDeckPage(page: DeckPage): DeckPage {
  return page === 0 ? 1 : page === 1 ? 2 : 0
}
