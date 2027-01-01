import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import { lazyZodSchema } from '#shared/schema/lazy-zod-schema'
import { getDesktopCoreOwner } from '#shared/backend/desktop-core-owner-switch'
import { CONTROL_DECK_CHANNEL, D200_KEYS } from '#shared/control-deck/control-deck-contract'
import { botChangeConcerns } from '#shared/bots/core/bot-change-scope'
import {
  LOCAL_EXECUTION_HOST_ID,
  parseRoutableExecutionHostId,
  type ExecutionHostId
} from '#shared/execution-host/execution-host'
import { botItemsNoticeParts } from '#shared/bots/items/bot-items-notice-parts'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { DeckReviewMachine, DECK_REVIEW_TTL_MS } from './control-deck-review-machine'
import { deckOwnerAnswers } from './control-deck-owner-answer'
import { confirmDeckOwner } from './control-deck-owner-presence'

const targetSchema = lazyZodSchema(() =>
  z.strictObject({
    hostId: z.custom<ExecutionHostId>(
      (value) => typeof value === 'string' && parseRoutableExecutionHostId(value)?.id === value
    ),
    botId: z.string().min(1).max(160),
    uid: z.string().min(1).max(160),
    version: z.int().nonnegative(),
    askId: z.string().regex(/^e[1-9]\d{0,15}$/)
  })
)
const ticketShape = () => ({ id: z.uuid(), revision: z.int().nonnegative() })
const ticketSchema = lazyZodSchema(() => z.strictObject(ticketShape()))
const pressSchema = lazyZodSchema(() =>
  z.strictObject({ ...ticketShape(), key: z.enum(D200_KEYS) })
)
const idSchema = lazyZodSchema(() => z.uuid())

export function installDeckReview(
  window: BrowserWindow,
  runtime: OrcaRuntimeService,
  access: {
    inFrame: (event: IpcMainInvokeEvent) => boolean
    permitsReview: () => boolean
    permitsBot: (botId: string) => boolean
  }
) {
  const contents = window.webContents
  const { inFrame, permitsReview, permitsBot } = access
  const reviewSupported = process.platform !== 'linux' && getDesktopCoreOwner() === 'main'
  let ownedConfirmation: AbortController | null = null
  let nativePromptPending = false
  let recentClick = -Infinity
  let reviewWatch: NodeJS.Timeout | undefined
  const review = new DeckReviewMachine({
    ...deckOwnerAnswers(runtime),
    allowed: () =>
      // Electron on Linux can report "active" even when no lock service is available.
      reviewSupported &&
      permitsReview() &&
      window.isVisible() &&
      !window.isMinimized() &&
      (window.isFocused() || ownedConfirmation !== null) &&
      !contents.isDevToolsOpened(),
    verify: async (reviewed, selection) => {
      if (!window.isFocused() || contents.isDevToolsOpened() || nativePromptPending) {
        return false
      }
      const confirmation = new AbortController()
      ownedConfirmation = confirmation
      nativePromptPending = true
      try {
        return await confirmDeckOwner(window, reviewed, selection, confirmation.signal)
      } finally {
        nativePromptPending = false
        if (ownedConfirmation === confirmation) {
          ownedConfirmation = null
        }
      }
    },
    publish: (update) => {
      recentClick = -Infinity
      if (!contents.isDestroyed()) {
        contents.send(CONTROL_DECK_CHANNEL.reviewData, update)
      }
      if (update.kind === 'ended') {
        clearTimeout(reviewWatch)
        reviewWatch = undefined
        ownedConfirmation?.abort()
        ownedConfirmation = null
      } else {
        reviewWatch ??= setTimeout(() => review.invalidate('expired'), DECK_REVIEW_TTL_MS)
      }
    },
    now: () => performance.now()
  })
  const onMouse = (_event: Electron.Event, mouse: Electron.MouseInputEvent): void => {
    if (mouse.type === 'mouseDown' && mouse.button === 'left' && window.isFocused()) {
      recentClick = performance.now()
    }
  }
  const onFocusLost = (): void => {
    recentClick = -Infinity
    if (!ownedConfirmation) {
      review.invalidate('unavailable')
    }
  }
  const invalidate = (): void => {
    recentClick = -Infinity
    review.invalidate('unavailable')
  }
  const onOtherWindow = (_event: Electron.Event, focused: BrowserWindow): void => {
    if (focused !== window) {
      invalidate()
    }
  }
  const stopBotEvents = runtime.onClientEvent((event) => {
    if (event.type === 'botsChanged') {
      review.changed((target) => {
        if (
          target.hostId !== LOCAL_EXECUTION_HOST_ID ||
          !botChangeConcerns(event, { botId: target.botId, kinds: ['items'] })
        ) {
          return false
        }
        const uids = botItemsNoticeParts(event, target.botId)
        return !uids || uids.includes(target.uid)
      })
    }
  })

  ipcMain.handle(CONTROL_DECK_CHANNEL.reviewStart, async (event, raw: unknown) => {
    const target = targetSchema.safeParse(raw)
    if (
      !inFrame(event) ||
      !target.success ||
      !window.isFocused() ||
      !permitsBot(target.data.botId)
    ) {
      return null
    }
    return review.start(target.data)
  })
  ipcMain.handle(CONTROL_DECK_CHANNEL.reviewPress, (event, raw: unknown) => {
    const press = pressSchema.safeParse(raw)
    if (inFrame(event) && press.success) {
      review.press(press.data)
    }
  })
  ipcMain.handle(CONTROL_DECK_CHANNEL.reviewConsent, async (event, raw: unknown) => {
    const ticket = ticketSchema.safeParse(raw)
    if (
      inFrame(event) &&
      ticket.success &&
      window.isFocused() &&
      performance.now() - recentClick < 1_000
    ) {
      recentClick = -Infinity
      await review.consent(ticket.data)
    }
  })
  ipcMain.handle(CONTROL_DECK_CHANNEL.reviewCancel, (event, raw: unknown) => {
    const id = idSchema.safeParse(raw)
    if (inFrame(event) && id.success) {
      review.cancel(id.data)
    }
  })
  contents.on('before-mouse-event', onMouse)
  contents.on('devtools-opened', invalidate)
  window.on('blur', onFocusLost)
  window.on('hide', invalidate)
  window.on('minimize', invalidate)
  app.on('browser-window-focus', onOtherWindow)
  return {
    supported: reviewSupported,
    invalidate,
    dispose() {
      invalidate()
      if (!contents.isDestroyed()) {
        contents.off('before-mouse-event', onMouse)
        contents.off('devtools-opened', invalidate)
      }
      window.off('blur', onFocusLost)
      window.off('hide', invalidate)
      window.off('minimize', invalidate)
      app.off('browser-window-focus', onOtherWindow)
      stopBotEvents()
      ipcMain.removeHandler(CONTROL_DECK_CHANNEL.reviewStart)
      ipcMain.removeHandler(CONTROL_DECK_CHANNEL.reviewPress)
      ipcMain.removeHandler(CONTROL_DECK_CHANNEL.reviewConsent)
      ipcMain.removeHandler(CONTROL_DECK_CHANNEL.reviewCancel)
    }
  }
}
