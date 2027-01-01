import type { Bot } from '#shared/bot-types'
import type { BotItem } from '#shared/bots/items/bot-items'
import type { DeckProfile } from '#shared/control-deck/control-deck-contract'
import type {
  DeckReviewEnd,
  DeckReviewState,
  DeckReviewTarget,
  DeckReviewUpdate
} from '#shared/control-deck/control-deck-review'
import type { ControlDeckApi } from '../../../../preload/api/control-deck-bridge'
import { activeDeckAsk, resolveDeckBot } from './deck-orca-provider'

export type DeckItemReviewSnapshot = {
  review: DeckReviewState | null
  reviewTarget: DeckReviewTarget | null
  reviewOutcome: DeckReviewEnd | null
  reviewSupported: boolean
}

export const EMPTY_DECK_REVIEW: DeckItemReviewSnapshot = {
  review: null,
  reviewTarget: null,
  reviewOutcome: null,
  reviewSupported: false
}

export type DeckItemReviewSession = {
  value: DeckItemReviewSnapshot
  readonly presented: DeckReviewState | null
  reset: () => void
  cancel: () => void
  disarm: () => boolean
  start: (bot: Bot, item: BotItem, profile: DeckProfile, transport: AbortSignal) => void
  receive: (update: DeckReviewUpdate) => void
}

export function createDeckItemReviewSession(
  api: ControlDeckApi,
  publish: () => void
): DeckItemReviewSession {
  const value = { ...EMPTY_DECK_REVIEW }
  let opening = false
  let writingHidden = false
  let disarmed: { id: string; target: DeckReviewTarget } | undefined
  const disarm = (): boolean => {
    if (value.review?.stage === 'writing') {
      if (!writingHidden) {
        writingHidden = true
        publish()
        return true
      }
      return false
    }
    if (!value.review && (!value.reviewTarget || value.reviewOutcome)) {
      return false
    }
    const review = value.review
    if (review) {
      disarmed = { id: review.id, target: review.review.target }
    }
    value.review = null
    value.reviewTarget = null
    value.reviewOutcome = null
    if (review) {
      void api.cancelReview(review.id).catch(() => {})
    }
    publish()
    return true
  }
  return {
    value,
    get presented() {
      return writingHidden ? null : value.review
    },
    disarm,
    reset() {
      writingHidden = false
      disarmed = undefined
      Object.assign(value, EMPTY_DECK_REVIEW)
    },
    cancel() {
      if (value.review?.stage !== 'writing' && !disarm() && value.reviewOutcome !== 'unknown') {
        value.reviewTarget = null
        value.reviewOutcome = null
        publish()
      }
    },
    start(bot: Bot, item: BotItem, profile: DeckProfile, transport: AbortSignal) {
      const askId = activeDeckAsk(item)
      if (
        !value.reviewSupported ||
        opening ||
        value.review ||
        resolveDeckBot(bot.id)?.hostId !== bot.hostId ||
        !profile.botIds?.includes(bot.id) ||
        !askId ||
        !document.hasFocus() ||
        transport.aborted
      ) {
        return
      }
      const target = {
        hostId: bot.hostId,
        botId: bot.id,
        uid: item.uid,
        version: item.version,
        askId
      }
      opening = true
      value.reviewTarget = target
      value.reviewOutcome = null
      publish()
      void api
        .startReview(target)
        .then((id) => {
          if (transport.aborted || value.reviewTarget !== target) {
            if (id) {
              void api.cancelReview(id).catch(() => {})
            }
          } else if (!id) {
            value.reviewOutcome = 'unavailable'
          }
        })
        .catch(() => {
          if (value.reviewTarget === target) {
            value.reviewOutcome = 'unavailable'
          }
        })
        .finally(() => {
          opening = false
          if (!transport.aborted) {
            publish()
          }
        })
    },
    receive(update: DeckReviewUpdate) {
      if (update.kind === 'review') {
        const presented = value.reviewTarget
        const { target } = update.state.review
        if (
          (!opening && !value.review) ||
          presented?.uid !== target.uid ||
          presented.hostId !== target.hostId ||
          presented.botId !== target.botId ||
          presented.version !== target.version ||
          presented.askId !== target.askId
        ) {
          void api.cancelReview(update.state.id).catch(() => {})
          return
        }
        if (
          value.review &&
          (value.review.id !== update.state.id || value.review.revision >= update.state.revision)
        ) {
          return
        }
        value.review = update.state
      } else if (value.review?.id === update.id) {
        writingHidden = false
        value.review = null
        value.reviewOutcome = update.outcome
      } else if (disarmed?.id === update.id) {
        const target = disarmed.target
        disarmed = undefined
        if (!value.reviewTarget && update.outcome === 'unknown') {
          value.reviewTarget = target
          value.reviewOutcome = 'unknown'
        }
      }
      publish()
    }
  }
}
