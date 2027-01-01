import type { ControlDeckApi } from '../../../../preload/api/control-deck-bridge'
import { createListenerSet } from '#shared/collections/listener-set'
import {
  D200_KEYS,
  type DeckFrame,
  type DeckProfile,
  type DeckTelemetryState,
  type DeckUpdate
} from '#shared/control-deck/control-deck-contract'
import { subscribeAppStoreKeys } from '@/store/use-app-store-keys'
import { useAppStore } from '@/store'
import { subscribeTranslationScope } from '@/i18n/i18n'
import type { Bot } from '#shared/bot-types'
import type { BotItem } from '#shared/bots/items/bot-items'
import {
  createDeckItemReviewSession,
  EMPTY_DECK_REVIEW,
  type DeckItemReviewSnapshot,
  type DeckItemReviewSession
} from './deck-item-review-session'
import {
  attachD200,
  desktopHid,
  pairD200,
  type D200HidDevice,
  type HidConnectionEvent,
  type D200Hid
} from './d200-device'
import { DeckDisplay, renderDeckTile } from './deck-display'
import { resolveDeckBot, watchDeckOrca } from './deck-orca-provider'
import { DeckReadingsBuffer } from './deck-readings-buffer'
import { DeckSessionView, type DeckItemOpener } from './deck-session-view'

export type DeckSessionStatus =
  | 'off'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'no-device'
  | 'config'
  | 'failed'
  | 'locked'
export type DeckSessionSnapshot = DeckItemReviewSnapshot & {
  status: DeckSessionStatus
  frame: DeckFrame | null
  motion: boolean
  reviewReady: boolean
  telemetryState: DeckTelemetryState | null
}
const OFF: DeckSessionSnapshot = {
  status: 'off',
  frame: null,
  motion: false,
  reviewReady: false,
  telemetryState: null,
  ...EMPTY_DECK_REVIEW
}
let snapshot = OFF
const changes = createListenerSet()
export const subscribeDeckSession = changes.subscribe
export const readDeckSession = (): DeckSessionSnapshot => snapshot
let active: ActiveDeck | null = null

export const startDeckReview = (bot: Bot, item: BotItem): void => active?.startReview(bot, item)
export const cancelDeckReview = (): void => active?.review.cancel()
export function disableControlDeck(): void {
  if (active) {
    active.finish('off')
  } else if (snapshot !== OFF) {
    snapshot = OFF
    changes.notify()
  }
}
export const reconnectControlDeck = (): void => active?.reconnect()

export function enableControlDeck(api: ControlDeckApi, openItem: DeckItemOpener): void {
  if (active) {
    return
  }
  const hid = desktopHid()
  if (!hid) {
    snapshot = { ...OFF, status: 'failed' }
    changes.notify()
    return
  }
  active = new ActiveDeck(api, hid, openItem)
  void active.start()
}

class ActiveDeck {
  readonly review: DeckItemReviewSession
  private readonly view: DeckSessionView
  private readonly disposeListeners: (() => void)[] = []
  private device: D200HidDevice | null = null
  private transport: AbortController | null = null
  private display: DeckDisplay | null = null
  private stopOrca: (() => void) | undefined
  private profile: DeckProfile | undefined
  private readings = new DeckReadingsBuffer()
  private status: DeckSessionStatus = 'connecting'
  private action: AbortController | null = null
  private checkingLock = false
  private pendingNavigation = 0

  constructor(
    private readonly api: ControlDeckApi,
    private readonly hid: D200Hid,
    private readonly openItem: DeckItemOpener
  ) {
    this.view = new DeckSessionView(api, this.publish, openItem)
    this.review = createDeckItemReviewSession(api, this.publish)
  }

  async start(): Promise<void> {
    this.listen()
    this.publish()
    try {
      const started = await this.api.start()
      if (active !== this) {
        return
      }
      if (!started || 'error' in started) {
        this.finish(started ? 'config' : 'locked')
        return
      }
      this.profile = started.profile
      this.review.value.reviewSupported = started.reviewSupported
      this.consume(started.initial)
      if (active !== this) {
        return
      }
      const device = await pairD200(this.hid)
      if (active !== this) {
        return
      }
      if (!device) {
        this.finish('no-device')
        return
      }
      this.device = device
      await this.attach(device, started.profile)
    } catch {
      this.finish('failed')
    }
  }

  startReview(bot: Bot, item: BotItem): void {
    if (this.status === 'connected' && this.profile && this.transport && !this.pendingNavigation) {
      this.review.start(bot, item, this.profile, this.transport.signal)
    }
  }

  reconnect(): void {
    if (this.status === 'disconnected') {
      this.finish('off')
      enableControlDeck(this.api, this.openItem)
    }
  }

  finish(status: DeckSessionStatus): void {
    if (active !== this) {
      return
    }
    active = null
    for (const dispose of this.disposeListeners) {
      dispose()
    }
    this.invalidate()
    this.status = status
    void this.api.stop().catch(() => {})
    this.publish()
  }

  private listen(): void {
    const initialAuth = useAppStore.getState().orcaProfileAuthStatus
    const leave = (): void => this.finish('off')
    this.hid.addEventListener('disconnect', this.disconnect)
    window.addEventListener('pagehide', leave)
    this.disposeListeners.push(
      () => this.hid.removeEventListener('disconnect', this.disconnect),
      () => window.removeEventListener('pagehide', leave),
      subscribeAppStoreKeys(['orcaProfileAuthStatus'], () => {
        const auth = useAppStore.getState().orcaProfileAuthStatus
        if (
          initialAuth &&
          (auth?.activeProfileId !== initialAuth.activeProfileId ||
            auth.state !== initialAuth.state)
        ) {
          this.finish('off')
        }
      }),
      subscribeTranslationScope(() => {
        if (!this.review.disarm()) {
          this.publish()
        }
      }),
      this.api.onData(this.consume),
      this.api.onRemoved(() => {
        if (this.transport) {
          this.transportLost(this.transport.signal)
        } else if (this.status === 'connecting') {
          this.finish('no-device')
        }
      }),
      this.api.onReview((update) => {
        if (this.status === 'connected') {
          this.review.receive(update)
        }
      })
    )
  }

  private async attach(device: D200HidDevice, profile: DeckProfile): Promise<void> {
    const attempt = new AbortController()
    this.transport = attempt
    const { signal } = attempt
    try {
      const connection = await attachD200(
        device,
        signal,
        (index, pressed) => (pressed ? this.press(index, signal) : undefined),
        () => this.transportLost(signal),
        () => this.heartbeat(signal),
        () => {
          this.pendingNavigation += 1
          this.action?.abort()
          this.review.disarm()
        }
      )
      if (signal.aborted || !(await this.api.canNavigate()) || signal.aborted) {
        connection.dispose()
        if (!signal.aborted) {
          this.finish('locked')
        }
        return
      }
      this.display = new DeckDisplay(
        connection,
        renderDeckTile,
        () => this.transportLost(signal),
        this.commitFrame
      )
      this.status = 'connected'
      this.applyReadings()
      this.stopOrca = watchDeckOrca(profile, (data) => {
        if (signal.aborted) {
          return
        }
        this.view.setOrca(profile, data)
        const target = this.review.value.reviewTarget
        if (target && resolveDeckBot(target.botId)?.hostId !== target.hostId) {
          this.review.cancel()
        }
        this.publish()
      })
      this.publish()
      await this.api.refresh()
    } catch {
      if (!signal.aborted) {
        this.finish('failed')
      }
    }
  }

  private async press(index: number, signal: AbortSignal): Promise<void> {
    const key = D200_KEYS[index]
    if (!key || signal.aborted || !this.display || !this.profile) {
      return
    }
    if (key === '2_2' || key === '4_1') {
      try {
        const allowed = await this.api.canNavigate()
        if (!signal.aborted) {
          if (allowed) {
            this.review.disarm()
            this.view.navigate(key)
          } else {
            this.finish('locked')
          }
        }
      } catch {
        if (!signal.aborted) {
          this.finish('locked')
        }
      } finally {
        this.pendingNavigation -= 1
      }
      return
    }
    const tile = this.display.key(index)
    if (!tile?.action || (this.action && !this.action.signal.aborted)) {
      return
    }
    const action = new AbortController()
    this.action = action
    const review = this.review.value.review
    try {
      if (!(await this.api.canNavigate()) || action.signal.aborted || signal.aborted) {
        return
      }
      if (this.display?.key(index) !== tile) {
        if (review && this.review.value.review === review) {
          this.review.disarm()
        }
        return
      }
      if (tile.action === 'review-key') {
        if (review && this.review.value.review === review) {
          await this.api.pressReview({ id: review.id, revision: review.revision, key })
        }
        return
      }
      await this.view.act(tile, this.profile, action.signal)
    } catch {
      if (
        review &&
        !signal.aborted &&
        !action.signal.aborted &&
        this.review.value.review === review
      ) {
        this.review.disarm()
      }
    } finally {
      if (this.action === action) {
        this.action = null
      }
    }
  }

  private heartbeat(signal: AbortSignal): void {
    // Electron does not emit Linux lock notifications on every desktop.
    if (!this.checkingLock && window.api.platform.get().platform === 'linux') {
      this.checkingLock = true
      void this.api
        .canNavigate()
        .catch(() => false)
        .then((allowed) => {
          this.checkingLock = false
          if (!allowed && !signal.aborted) {
            this.finish('locked')
          }
        })
    }
  }

  private invalidate(): void {
    this.transport?.abort()
    this.transport = null
    this.action?.abort()
    this.action = null
    this.display?.detach()
    this.display = null
    this.device = null
    this.stopOrca?.()
    this.stopOrca = undefined
    this.readings = new DeckReadingsBuffer()
    this.view.reset()
    this.review.reset()
  }

  private transportLost(signal: AbortSignal): void {
    if (!signal.aborted) {
      this.status = 'disconnected'
      this.invalidate()
      void this.api.stop().catch(() => {})
      this.publish()
    }
  }

  private disconnect = (event: HidConnectionEvent): void => {
    if (event.isTrusted && event.device === this.device && this.transport) {
      this.transportLost(this.transport.signal)
    }
  }

  private consume = (update: DeckUpdate): void => {
    if (active !== this) {
      return
    }
    if (!update) {
      this.finish('locked')
      return
    }
    if (!this.display && this.status !== 'connecting') {
      return
    }
    this.readings.update(update)
    if (this.display) {
      this.applyReadings()
      this.publish()
    }
  }

  private applyReadings(): void {
    this.view.values.telemetry = this.readings.telemetry
    this.view.metrics.setLocal(this.readings.host)
  }

  private commitFrame = (): void => {
    if (
      this.review.value.review?.stage === 'requested' &&
      this.display?.isCurrent() &&
      !snapshot.reviewReady
    ) {
      this.publish()
    }
  }

  private publish = (): void => {
    const frame =
      this.display && this.profile ? this.view.frame(this.profile, this.review.presented) : null
    if (frame) {
      this.display?.publish(frame)
    }
    snapshot = {
      status: this.status,
      frame,
      motion: this.view.values.motion,
      telemetryState: this.readings.telemetryState,
      reviewReady:
        this.review.presented?.stage === 'requested' && this.display?.isCurrent() === true,
      ...this.review.value
    }
    changes.notify()
  }
}
