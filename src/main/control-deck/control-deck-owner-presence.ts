import { dialog, systemPreferences, type BrowserWindow } from 'electron'
import {
  deckReviewSubject,
  type DeckReviewCase,
  type DeckReviewSelection
} from '#shared/control-deck/control-deck-review'
import { runProcess } from '@orca/process-host'
import { translateMain } from '../i18n/main-i18n'

export async function confirmDeckOwner(
  window: BrowserWindow,
  review: DeckReviewCase,
  selection: DeckReviewSelection,
  signal: AbortSignal
): Promise<boolean> {
  // A failed enrollment probe is not proof that a Mac has no enrolled Touch ID.
  const method =
    process.platform !== 'darwin'
      ? 'none'
      : systemPreferences.canPromptTouchID()
        ? 'touch-id'
        : await runProcess({ program: '/usr/bin/bioutil', args: ['-c'], timeoutMs: 5_000 })
            .then((result) =>
              result.code === 0 && /\b0 biometric templates?\b/.test(result.stdout)
                ? 'none'
                : 'unavailable'
            )
            .catch(() => 'unavailable')
  if (signal.aborted || window.isDestroyed() || !window.isFocused()) {
    return false
  }
  const question = review.questions[selection.choice.question]!
  const options = selection.choice.options.map((index) => question.options[index]!.label)
  const target = deckReviewSubject(review)
  if (method === 'touch-id') {
    // The exact immutable draft and case stay visible in Orca; this is the OS reason, not a second draft.
    await systemPreferences.promptTouchID(
      translateMain(
        'settings.controlDeck.touchReason',
        'record option {{options}} for question {{question}} on {{target}}',
        {
          options: selection.choice.options.map((index) => index + 1).join(', '),
          question: selection.choice.question + 1,
          target
        }
      )
    )
    return !signal.aborted
  }
  if (method !== 'none') {
    return false
  }
  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    title: translateMain('settings.controlDeck.nativeTitle', 'Orca · Confirm item answer'),
    message: translateMain('settings.controlDeck.nativeMessage', 'Record this answer?'),
    detail: `${target}\n${review.host ? translateMain('settings.controlDeck.pairedTargetChat', 'Answer goes to a chat on {{host}}:', { host: review.host.name }) : translateMain('settings.controlDeck.targetChat', 'Answer goes to local chat:')} ${review.answerChatId}\n\n${question.prompt}\n${options.join('\n')}\n\n${translateMain('settings.controlDeck.draft', 'Exact answer Orca will record')}\n${selection.text}`,
    buttons: [
      translateMain('common.cancel', 'Cancel'),
      translateMain('settings.controlDeck.nativeRecord', 'Record answer')
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    signal
  })
  return response === 1 && !signal.aborted
}
