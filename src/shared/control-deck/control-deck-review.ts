import type { BotItemReview, BotItemReviewTarget } from '../bots/items/bot-item-review'
import type { ExecutionHostId } from '../execution-host/execution-host'
import { D200_KEYS, type DeckKey, type DeckTile } from './control-deck-contract'

export type DeckReviewTarget = BotItemReviewTarget & { hostId: ExecutionHostId }

// Event IDs and positions within that immutable event, never a label or a current page index.
export type DeckReviewChoice = { question: number; options: readonly number[] }
export type DeckReviewCase = Omit<BotItemReview, 'target'> & {
  target: DeckReviewTarget
  botName: string
  /** The paired computer, its process and its pairing; null on this one. */
  host: { name: string; runtimeId: string; pairingRevision: number } | null
}

export type DeckReviewSelection = { choice: DeckReviewChoice; text: string }
export type DeckReviewState = {
  id: string
  revision: number
  review: DeckReviewCase
  question: number
  page: number
} & (
  | { stage: 'choosing'; selection: DeckReviewSelection | null }
  | { stage: 'requested' | 'verifying' | 'writing'; selection: DeckReviewSelection }
)

export type DeckReviewEnd =
  | 'canceled'
  | 'changed'
  | 'expired'
  | 'unavailable'
  | 'verified'
  | 'unknown'
export type DeckReviewUpdate =
  | { kind: 'review'; state: DeckReviewState }
  | { kind: 'ended'; id: string; outcome: DeckReviewEnd }
export type DeckReviewTicket = { id: string; revision: number }
export type DeckReviewPress = DeckReviewTicket & { key: DeckKey }

const OPTION_KEYS: readonly DeckKey[] = ['0_0', '1_0', '2_0', '3_0']
const NEXT_OPTIONS = '1_1'
const NEXT_QUESTION = '1_2'
const EXIT = '4_1'
const CONFIRM = '0_2'

export type DeckReviewIntent =
  | { kind: 'option'; index: number }
  | { kind: 'options' | 'question' | 'cancel' | 'request' }

export function deckReviewIntent(state: DeckReviewState, key: DeckKey): DeckReviewIntent | null {
  if (key === EXIT && state.stage !== 'writing') {
    return { kind: 'cancel' }
  }
  if (state.stage === 'verifying' || state.stage === 'writing') {
    return null
  }
  const question = state.review.questions[state.question]
  if (!question) {
    return null
  }
  if (key === NEXT_OPTIONS && question.options.length > OPTION_KEYS.length) {
    return { kind: 'options' }
  }
  if (key === NEXT_QUESTION && state.review.questions.filter((entry) => entry.open).length > 1) {
    return { kind: 'question' }
  }
  if (key === CONFIRM && state.stage === 'choosing' && state.selection) {
    return { kind: 'request' }
  }
  const slot = OPTION_KEYS.indexOf(key)
  const index = state.page * OPTION_KEYS.length + slot
  return slot !== -1 && question.options[index] ? { kind: 'option', index } : null
}

export function nextReviewOptionPage(state: DeckReviewState): number {
  const count = state.review.questions[state.question]?.options.length ?? 0
  return (state.page + 1) % Math.max(1, Math.ceil(count / OPTION_KEYS.length))
}

export function deckReviewSubject({ botName, number, title, host }: DeckReviewCase): string {
  return [...(host ? [host.name] : []), botName, `#${number}`, title].join(' · ')
}

type DeckTranslate = (key: string, fallback: string, options?: { number?: number }) => string

export function deckReviewFrame(state: DeckReviewState, t: DeckTranslate): Map<DeckKey, DeckTile> {
  const frame = new Map<DeckKey, DeckTile>()
  for (const key of D200_KEYS) {
    const intent = deckReviewIntent(state, key)
    if (intent) {
      frame.set(key, {
        ...deckReviewLabel(state, intent, t),
        action: 'review-key'
      })
    }
  }
  if (state.stage !== 'choosing') {
    frame.set(CONFIRM, { label: t('settings.controlDeck.tiles.checkOrca', 'Check Orca') })
  }
  return frame
}

function deckReviewLabel(
  state: DeckReviewState,
  intent: DeckReviewIntent,
  t: DeckTranslate
): Pick<DeckTile, 'label' | 'value'> {
  switch (intent.kind) {
    case 'option':
      return {
        label: t('settings.controlDeck.tiles.option', 'Option {{number}}', {
          number: intent.index + 1
        }),
        ...(state.selection?.choice.options.includes(intent.index)
          ? { value: t('settings.controlDeck.selected', 'Selected') }
          : {})
      }
    case 'options':
      return { label: t('settings.controlDeck.tiles.nextOptions', 'Next options') }
    case 'question':
      return { label: t('settings.controlDeck.tiles.nextQuestion', 'Next question') }
    case 'cancel':
      return { label: t('settings.controlDeck.tiles.return', 'Return') }
    case 'request':
      return { label: t('settings.controlDeck.tiles.requestConfirm', 'Request confirmation') }
  }
}

export function deckReviewDraft(
  review: Pick<DeckReviewCase, 'questions'>,
  choice: DeckReviewChoice,
  format: (labels: readonly string[]) => string
): DeckReviewSelection | null {
  const question = review.questions[choice.question]
  if (
    !question?.open ||
    (!question.multi && choice.options.length !== 1) ||
    !choice.options.length
  ) {
    return null
  }
  const labels = choice.options.flatMap((position, index) => {
    const option = question.options[position]
    return option && (index === 0 || position > choice.options[index - 1]!) ? [option.label] : []
  })
  return labels.length === choice.options.length ? { choice, text: format(labels) } : null
}
