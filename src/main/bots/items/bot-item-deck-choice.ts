import { createHash } from 'node:crypto'
import type { BotItemReview, BotItemReviewTarget } from '#shared/bots/items/bot-item-review'
import { botItemAnswersText } from '#shared/bots/items/bot-item-answer-lines'
import {
  botItemEventId,
  isOpenBotItemStatus,
  parseBotItemEventId
} from '#shared/bots/items/bot-items'
import {
  deckReviewDraft,
  type DeckReviewChoice,
  type DeckReviewSelection
} from '#shared/control-deck/control-deck-review'
import type SyncDatabase from '../../sqlite/sync-database'
import { BotItemError } from './bot-item-error'
import { askOnceAnswered } from './bot-item-waiting-ask-keep'
import type { BotItemEventRecord, BotItemRecord } from './bot-items-schema'

export type BotItemDeckGuard = {
  target: BotItemReviewTarget
  digest: string
  choice: DeckReviewChoice
}

export function botItemDeckReview(
  db: SyncDatabase,
  item: BotItemRecord,
  ask: BotItemEventRecord | null
): BotItemReview | null {
  if (
    !ask ||
    ask.itemUid !== item.uid ||
    ask.kind !== 'commented' ||
    ask.actor.kind !== 'bot' ||
    ask.actor.botId !== item.ownerBotId ||
    // A sibling-chat answer can fall back to a different chat after confirmation.
    ask.actor.chatId !== item.chatId ||
    !isOpenBotItemStatus(item.status) ||
    item.actsForAccounts !== null ||
    (item.snoozedUntil !== null && item.snoozedUntil > Date.now()) ||
    Object.hasOwn(ask.data, 'images') ||
    typeof ask.data.text !== 'string'
  ) {
    return null
  }
  const paired = askOnceAnswered(db, item.uid, ask.id)
  if (!paired?.waiting || !paired.shape.decisions.length) {
    return null
  }
  const review = {
    target: {
      uid: item.uid,
      botId: item.ownerBotId,
      version: item.version,
      askId: botItemEventId(ask.id)
    },
    number: item.number,
    title: item.title,
    description: item.description,
    doneMeans: item.doneMeans,
    answerChatId: ask.actor.chatId,
    questionText: ask.data.text,
    questions: paired.shape.decisions.map((decision, index) => ({
      prompt: decision.question,
      options: decision.replies.map(({ label, detail }) => ({
        label,
        ...(detail ? { detail } : {})
      })),
      multi: decision.multi === true,
      open: paired.answers[index] === null && decision.replies.length > 0
    }))
  }
  return {
    ...review,
    digest: createHash('sha256').update(JSON.stringify(review)).digest('hex')
  }
}

export function botItemDeckDraft(
  review: Pick<BotItemReview, 'questions'>,
  choice: DeckReviewChoice
): DeckReviewSelection | null {
  return deckReviewDraft(review, choice, (labels) =>
    review.questions.length === 1
      ? labels.join(', ')
      : botItemAnswersText(
          {
            body: '',
            decisions: review.questions.map(({ prompt, options }) => ({
              question: prompt,
              replies: options.map((option) => ({ ...option, recommended: false }))
            }))
          },
          review.questions.map((_, index) => (choice.question === index ? labels.join(', ') : null))
        )
  )
}

/** At the same transaction boundary as the canonical manual owner comment. */
export function assertBotItemDeckChoice(
  db: SyncDatabase,
  item: BotItemRecord,
  ask: BotItemEventRecord | null,
  waitingAsk: number | null,
  guard: BotItemDeckGuard,
  text: string
): void {
  if (
    item.uid !== guard.target.uid ||
    item.ownerBotId !== guard.target.botId ||
    item.version !== guard.target.version ||
    waitingAsk !== parseBotItemEventId(guard.target.askId)
  ) {
    throw new BotItemError('item_changed', 'The review is no longer current.')
  }
  const live = botItemDeckReview(db, item, ask)
  const current = live && botItemDeckDraft(live, guard.choice)
  if (!live || live.digest !== guard.digest || !current || current.text !== text) {
    throw new BotItemError('item_changed', 'The reviewed choice is no longer current.')
  }
}
