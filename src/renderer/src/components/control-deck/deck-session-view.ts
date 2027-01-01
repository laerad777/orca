import { nextDeckReadingsChange } from '#shared/control-deck/deck-telemetry'
import type { DeckFrame, DeckProfile, DeckTile } from '#shared/control-deck/control-deck-contract'
import type { DeckReviewState } from '#shared/control-deck/control-deck-review'
import { MAIN_WINDOW_KEY } from '#shared/window-ownership/window-claims'
import { focusWindowByKey } from '@/lib/workspace/ownership/window-ownership-rpc'
import { openBotHome } from '@/lib/bot-home-open'
import type { ControlDeckApi } from '../../../../preload/api/control-deck-bridge'
import { createDeckHostMetrics, type DeckHostMetrics } from './deck-host-metrics'
import { EMPTY_DECK_ORCA, resolveDeckBot } from './deck-orca-provider'
import {
  deckInboxPage,
  deckPage,
  deckReviewPage,
  nextDeckPage,
  REVIEW_ENTRIES_PER_PAGE,
  type DeckOrcaData,
  type DeckReviewEntry,
  type DeckPage,
  type DeckValues
} from './deck-pages'

export type DeckItemOpener = (entry: DeckReviewEntry, ticket: AbortSignal) => Promise<void>

export class DeckSessionView {
  readonly values: DeckValues = {
    orca: EMPTY_DECK_ORCA,
    host: null,
    hostSource: 'local',
    telemetry: null,
    motion: false
  }
  readonly metrics: DeckHostMetrics
  private page: DeckPage = 0
  private panel: { kind: 'home' } | { kind: 'inbox'; page: number } = { kind: 'home' }
  private expiry: number | undefined
  private reviewFrame: { review: DeckReviewState; frame: DeckFrame } | undefined

  constructor(
    private readonly api: ControlDeckApi,
    private readonly publish: () => void,
    private readonly openItem: DeckItemOpener
  ) {
    this.metrics = createDeckHostMetrics(this.values, publish)
  }

  frame(profile: DeckProfile, review: DeckReviewState | null): DeckFrame {
    clearTimeout(this.expiry)
    if (review) {
      if (this.reviewFrame?.review !== review) {
        this.reviewFrame = { review, frame: deckReviewPage(review, this.page) }
      }
      return this.reviewFrame.frame
    }
    this.reviewFrame = undefined
    if (this.panel.kind === 'inbox') {
      return deckInboxPage(this.values.orca, this.panel.page, this.page)
    }
    const now = Date.now()
    const hostExpiry = this.values.host?.expiresAt ?? 0
    const expiry = Math.min(
      hostExpiry > now ? hostExpiry : Infinity,
      nextDeckReadingsChange(this.values.telemetry, now)
    )
    if (expiry < Infinity) {
      this.expiry = window.setTimeout(this.publish, expiry - now)
    }
    return deckPage(profile, this.page, this.values, now)
  }

  navigate(key: '2_2' | '4_1'): void {
    this.panel = { kind: 'home' }
    this.page = key === '2_2' ? nextDeckPage(this.page) : 0
    this.reviewFrame = undefined
    this.publish()
  }

  setOrca(profile: DeckProfile, data: DeckOrcaData): void {
    this.values.orca = data
    this.metrics.refresh(profile)
    if (this.panel.kind === 'inbox') {
      this.panel.page = Math.min(
        this.panel.page,
        Math.max(0, Math.ceil(data.entries.length / REVIEW_ENTRIES_PER_PAGE) - 1)
      )
    }
  }

  reset(): void {
    clearTimeout(this.expiry)
    this.reviewFrame = undefined
    this.metrics.reset()
    this.values.orca = EMPTY_DECK_ORCA
    this.values.telemetry = null
    this.values.switchHost = false
    this.values.hostSource = 'local'
    this.page = 0
    this.panel = { kind: 'home' }
  }

  async act(tile: DeckTile, profile: DeckProfile, ticket: AbortSignal): Promise<void> {
    switch (tile.action) {
      case 'review-page':
        if (this.panel.kind === 'inbox') {
          this.panel.page =
            (this.panel.page + 1) %
            Math.max(1, Math.ceil(this.values.orca.entries.length / REVIEW_ENTRIES_PER_PAGE))
          this.publish()
        }
        return
      case 'review-entry': {
        const entry =
          tile.entryIndex === undefined ? undefined : this.values.orca.entries[tile.entryIndex]
        if (entry) {
          await this.openItem(entry, ticket)
        }
        return
      }
      case 'metrics-host':
        this.metrics.switchHost(profile)
        this.publish()
        return
      case 'motion':
        this.values.motion = !this.values.motion
        this.publish()
        return
      case 'refresh':
      case 'check':
        this.metrics.refresh(profile, true)
        await this.api.refresh()
        return
      case 'open':
        await focusWindowByKey(MAIN_WINDOW_KEY)
        return
      case 'overview':
        await window.api.ui.openInMainWindow?.({
          view: 'settings',
          settingsTarget: {
            pane: 'integrations',
            repoId: null,
            sectionId: 'control-deck',
            hostScope: { kind: 'local' }
          }
        })
        return
      case 'review':
        this.panel = { kind: 'inbox', page: 0 }
        this.publish()
        return
      case 'bot1':
      case 'bot2': {
        const id = profile.botIds?.[tile.action === 'bot1' ? 0 : 1]
        const bot = id ? resolveDeckBot(id) : null
        if (bot && (await focusWindowByKey(MAIN_WINDOW_KEY)) && !ticket.aborted) {
          openBotHome(bot)
        }
        break
      }
      case 'review-key':
      case 'page':
      case 'return':
      case undefined:
        break
    }
  }
}
