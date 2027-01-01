import type { BotItemEvent } from '#shared/bots/items/bot-items'
import type { DeckReviewSelection } from '#shared/control-deck/control-deck-review'

/** Whether the stored event is this exact answer, by its unique request id and everything it says. */
export function isDeckAnswerReceipt(
  { kind, actor, data }: Pick<BotItemEvent, 'actor' | 'data'> & { kind: string },
  askId: string,
  { text, choice }: DeckReviewSelection,
  requestId: string
): boolean {
  const decisions = Array.from({ length: choice.question + 1 }, (_, index) =>
    index === choice.question ? { picks: choice.options } : null
  )
  return (
    kind === 'commented' &&
    actor.kind === 'owner' &&
    actor.person === undefined &&
    data.requestId === requestId &&
    data.answers === askId &&
    data.text === text &&
    JSON.stringify(data.decisions) === JSON.stringify(decisions)
  )
}
