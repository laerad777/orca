import { ipcRenderer } from 'electron'
import {
  CONTROL_DECK_CHANNEL,
  type DeckStart,
  type DeckUpdate
} from '#shared/control-deck/control-deck-contract'
import { subscribeToIpc } from './subscribe-to-ipc'
import type {
  DeckReviewPress,
  DeckReviewTarget,
  DeckReviewTicket,
  DeckReviewUpdate
} from '#shared/control-deck/control-deck-review'

export type ControlDeckApi = {
  start: () => Promise<DeckStart | null>
  stop: () => Promise<void>
  refresh: () => Promise<void>
  canNavigate: () => Promise<boolean>
  onData: (receive: (update: DeckUpdate) => void) => () => void
  onRemoved: (receive: () => void) => () => void
  startReview: (target: DeckReviewTarget) => Promise<string | null>
  pressReview: (press: DeckReviewPress) => Promise<void>
  consentReview: (ticket: DeckReviewTicket) => Promise<void>
  cancelReview: (id: string) => Promise<void>
  onReview: (receive: (update: DeckReviewUpdate) => void) => () => void
}

export const controlDeckApi: ControlDeckApi = {
  start: () => ipcRenderer.invoke(CONTROL_DECK_CHANNEL.start),
  stop: () => ipcRenderer.invoke(CONTROL_DECK_CHANNEL.stop),
  refresh: () => ipcRenderer.invoke(CONTROL_DECK_CHANNEL.refresh),
  canNavigate: () => ipcRenderer.invoke(CONTROL_DECK_CHANNEL.canNavigate),
  onData: (receive) =>
    subscribeToIpc(CONTROL_DECK_CHANNEL.data, (_event, update: DeckUpdate) => receive(update)),
  onRemoved: (receive) => subscribeToIpc(CONTROL_DECK_CHANNEL.removed, receive),
  startReview: (target) => ipcRenderer.invoke(CONTROL_DECK_CHANNEL.reviewStart, target),
  pressReview: (press) => ipcRenderer.invoke(CONTROL_DECK_CHANNEL.reviewPress, press),
  consentReview: (ticket) => ipcRenderer.invoke(CONTROL_DECK_CHANNEL.reviewConsent, ticket),
  cancelReview: (id) => ipcRenderer.invoke(CONTROL_DECK_CHANNEL.reviewCancel, id),
  onReview: (receive) =>
    subscribeToIpc(CONTROL_DECK_CHANNEL.reviewData, (_event, update: DeckReviewUpdate) =>
      receive(update)
    )
}
