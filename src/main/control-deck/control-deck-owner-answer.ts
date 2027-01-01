import { parseBotItemEventId } from '#shared/bots/items/bot-items'
import { LOCAL_EXECUTION_HOST_ID } from '#shared/execution-host/execution-host'
import { botItemDeckDraft } from '../bots/items/bot-item-deck-choice'
import { BotItemError } from '../bots/items/bot-item-error'
import { readHostedBotItemReview } from '../bots/items/bot-item-hosted-review'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { isDeckAnswerReceipt } from './control-deck-answer-receipt'
import { pairedDeckAnswers } from './control-deck-paired-answer'
import type { DeckReviewPorts } from './control-deck-review-machine'

type AnswerPorts = Pick<DeckReviewPorts, 'load' | 'write'>

/** Answers an item where its bot runs: this computer's store, or the paired host's own owner comment. */
export function deckOwnerAnswers(
  runtime: OrcaRuntimeService
): AnswerPorts & Pick<DeckReviewPorts, 'draft'> {
  const local = localDeckAnswers(runtime)
  const answersOn = (hostId: string): AnswerPorts =>
    hostId === LOCAL_EXECUTION_HOST_ID ? local : pairedDeckAnswers
  return {
    load: (target) => answersOn(target.hostId).load(target),
    draft: botItemDeckDraft,
    write: (review, ...rest) => answersOn(review.target.hostId).write(review, ...rest)
  }
}

function localDeckAnswers(runtime: OrcaRuntimeService): AnswerPorts {
  return {
    async load(target) {
      const hosted = await readHostedBotItemReview(runtime, target.botId, target.uid)
      if (hosted?.target.version !== target.version || hosted.target.askId !== target.askId) {
        return null
      }
      const { runtimeId: _here, ...review } = hosted
      return { ...review, target, host: null }
    },
    async write({ target, digest, botName }, selection, requestId) {
      runtime.parts.bots.records.assertEnabled()
      const bot = runtime.parts.bots.records.list().find((entry) => entry.id === target.botId)
      const question = parseBotItemEventId(target.askId)
      if (!bot || bot.paused || bot.name !== botName || question === null) {
        return 'changed'
      }
      const store = runtime.botItems.store()
      try {
        const result = await store.ownerComment(
          target.uid,
          selection.text,
          { kind: 'owner' },
          [],
          undefined,
          requestId,
          question,
          false,
          [],
          [],
          undefined,
          { target, digest, choice: selection.choice }
        )
        if (result.eventId !== null) {
          runtime.botItems.changed([{ uid: target.uid, ownerBotId: target.botId }])
          void runtime.botItems.sendOwedMail().catch(() => {
            // This verifies recording the answer, not delivery or the bot's downstream action.
          })
        }
      } catch (error) {
        if (
          error instanceof BotItemError &&
          ['item_changed', 'item_closed', 'not_found'].includes(error.code)
        ) {
          return 'changed'
        }
        // A transport error can follow a commit. Read the unique receipt, never submit again.
      }
      const id = await store.ownerCommentByRequest(target.uid, requestId)
      const [event] = id === null ? [] : await store.events(target.uid, id - 1, 1)
      return event?.id === id && isDeckAnswerReceipt(event, target.askId, selection, requestId)
        ? 'verified'
        : 'unknown'
    }
  }
}
