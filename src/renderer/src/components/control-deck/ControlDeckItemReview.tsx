import { useLayoutEffect, useSyncExternalStore } from 'react'
import { BOTS_ITEM_REVIEWED_ANSWER_RUNTIME_CAPABILITY } from '#shared/bot-runtime-capabilities'
import { deckReviewSubject } from '#shared/control-deck/control-deck-review'
import type { Bot } from '#shared/bot-types'
import type { BotItem } from '#shared/bots/items/bot-items'
import { Button } from '@/components/ui/button'
import { DialogCancel } from '@/components/ui/dialog-parts'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { botHostHasCapability } from '@/lib/bot-host-capability'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useTranslate } from '@/i18n/use-translate'
import {
  cancelDeckReview,
  readDeckSession,
  startDeckReview,
  subscribeDeckSession
} from './control-deck-session'
import { activeDeckAsk, resolveDeckBot } from './deck-orca-provider'

export function ControlDeckItemReview({
  bot,
  item
}: {
  bot: Bot
  item: BotItem
}): React.JSX.Element | null {
  const t = useTranslate()
  const hostSupportsReview = useAppStoreKey('runtimeStatusByEnvironmentId', (statuses) =>
    botHostHasCapability(bot.hostId, BOTS_ITEM_REVIEWED_ANSWER_RUNTIME_CAPABILITY, statuses)
  )
  const { status, review, reviewOutcome, reviewTarget, reviewSupported, reviewReady } =
    useSyncExternalStore(subscribeDeckSession, readDeckSession)
  const mine =
    reviewTarget?.uid === item.uid &&
    reviewTarget.botId === bot.id &&
    reviewTarget.hostId === bot.hostId
  const version = item.version
  const askId = activeDeckAsk(item)
  const current =
    mine && review?.review.target.version === version && review.review.target.askId === askId
      ? review
      : null
  useLayoutEffect(() => {
    if (!mine) {
      return
    }
    if (reviewTarget.version !== version || reviewTarget.askId !== askId) {
      if (!reviewOutcome) {
        cancelDeckReview()
      }
      return
    }
    if (reviewOutcome) {
      return
    }
    return () => {
      const session = readDeckSession()
      if (
        session.reviewTarget === reviewTarget &&
        !session.reviewOutcome &&
        session.review?.stage !== 'writing'
      ) {
        cancelDeckReview()
      }
    }
  }, [mine, reviewTarget, version, askId, reviewOutcome])
  if (status !== 'connected' || !reviewSupported) {
    return null
  }
  const question = current?.review.questions[current.question]
  const requested = current?.stage === 'requested'
  return (
    <>
      {askId &&
      resolveDeckBot(bot.id)?.hostId === bot.hostId &&
      hostSupportsReview &&
      (!mine || reviewOutcome !== 'unknown') ? (
        <Button
          size="xs"
          variant="outline"
          className="self-start"
          disabled={!!current}
          onClick={(event) => {
            if (event.nativeEvent.isTrusted) {
              startDeckReview(bot, item)
            }
          }}
        >
          {t('settings.controlDeck.arm', 'Review options with D200')}
        </Button>
      ) : null}
      {mine && reviewOutcome ? (
        <p role="status" className="text-xs text-muted-foreground">
          {reviewOutcome === 'verified'
            ? t(
                'settings.controlDeck.recorded',
                'Answer recorded and read back. This does not verify delivery or a downstream action.'
              )
            : reviewOutcome === 'unknown'
              ? t(
                  'settings.controlDeck.unknown',
                  'Orca could not verify the answer. Inspect Activity. Do not submit it again until you know whether it was recorded.'
                )
              : t(
                  'settings.controlDeck.ended',
                  'Deck review ended without recording an answer. Review the current item in Orca.'
                )}
        </p>
      ) : null}
      {current && question ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) {
              cancelDeckReview()
            }
          }}
        >
          <DialogContent
            surface="security"
            size="form"
            scrollable
            initialFocus="cancel"
            busy={current.stage === 'writing'}
          >
            <DialogHeader>
              <DialogTitle>
                {t('settings.controlDeck.reviewTitle', 'Review item answer')}
              </DialogTitle>
              <DialogDescription>
                {t(
                  'settings.controlDeck.reviewHelp',
                  'The D200 selects numbered options. Request confirmation on the deck, then confirm here. No option is selected automatically.'
                )}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
              <p className="font-medium">{deckReviewSubject(current.review)}</p>
              <p className="text-muted-foreground">
                {current.review.host
                  ? t(
                      'settings.controlDeck.pairedTargetChat',
                      'Answer goes to a chat on {{host}}:',
                      { host: current.review.host.name }
                    )
                  : t('settings.controlDeck.targetChat', 'Answer goes to local chat:')}{' '}
                {current.review.answerChatId}
              </p>
              {current.review.description ? <p>{current.review.description}</p> : null}
              {current.review.doneMeans ? (
                <p>
                  {t('bots.items.field.doneMeans', 'Done means')}: {current.review.doneMeans}
                </p>
              ) : null}
              <p>{current.review.questionText}</p>
              <p className="font-medium">
                {current.question + 1}. {question.prompt}
              </p>
              <ol className="list-decimal space-y-1 pl-5">
                {question.options.map((option, index) => (
                  <li
                    key={`${current.id}:${current.question}:${option.label}:${index}`}
                    className={
                      current.selection?.choice.options.includes(index)
                        ? 'font-semibold'
                        : undefined
                    }
                  >
                    {option.label}
                    {option.detail ? ` — ${option.detail}` : ''}
                    {current.selection?.choice.options.includes(index)
                      ? ` · ${t('settings.controlDeck.selected', 'Selected')}`
                      : ''}
                  </li>
                ))}
              </ol>
              {current.selection ? (
                <section className="rounded-md border border-border p-3">
                  <h3 className="font-medium">
                    {t('settings.controlDeck.draft', 'Exact answer Orca will record')}
                  </h3>
                  <p>{current.selection.text}</p>
                </section>
              ) : null}
            </div>
            <DialogFooter>
              <DialogCancel>{t('common.cancel', 'Cancel')}</DialogCancel>
              {requested ? (
                <Button
                  disabled={!reviewReady}
                  onClick={(event) => {
                    // A keyboard-emulating device cannot activate the screen confirmation.
                    const live = readDeckSession()
                    if (
                      event.nativeEvent.isTrusted &&
                      event.detail > 0 &&
                      live.reviewReady &&
                      live.review === current
                    ) {
                      void window.api.controlDeck
                        ?.consentReview({ id: current.id, revision: current.revision })
                        .catch(cancelDeckReview)
                    }
                  }}
                >
                  {t('settings.controlDeck.confirm', 'Verify and record answer')}
                </Button>
              ) : null}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  )
}
