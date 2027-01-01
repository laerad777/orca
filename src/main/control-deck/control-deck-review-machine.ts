import { randomUUID } from 'node:crypto'
import {
  deckReviewIntent,
  nextReviewOptionPage,
  type DeckReviewCase,
  type DeckReviewEnd,
  type DeckReviewPress,
  type DeckReviewSelection,
  type DeckReviewState,
  type DeckReviewTarget,
  type DeckReviewTicket,
  type DeckReviewUpdate
} from '#shared/control-deck/control-deck-review'

export type DeckReviewPorts = {
  allowed: () => boolean
  load: (target: DeckReviewTarget) => Promise<DeckReviewCase | null>
  draft: (
    review: DeckReviewCase,
    choice: DeckReviewSelection['choice']
  ) => DeckReviewSelection | null
  verify: (review: DeckReviewCase, selection: DeckReviewSelection) => Promise<boolean>
  write: (
    review: DeckReviewCase,
    selection: DeckReviewSelection,
    requestId: string
  ) => Promise<'verified' | 'changed' | 'unknown'>
  publish: (update: DeckReviewUpdate) => void
  now: () => number
}

export const DECK_REVIEW_TTL_MS = 90_000

const itemKey = ({ hostId, uid }: DeckReviewTarget): string => `${hostId}\0${uid}`

export class DeckReviewMachine {
  private state: DeckReviewState | null = null
  private generation = 0
  private expires = 0
  private writing = false
  // Item uids are only unique on their own host.
  private readonly unknownItems = new Set<string>()

  constructor(private readonly ports: DeckReviewPorts) {}

  async start(target: DeckReviewTarget): Promise<string | null> {
    this.invalidate('canceled')
    if (this.writing || this.unknownItems.has(itemKey(target)) || !this.ports.allowed()) {
      return null
    }
    const generation = this.generation
    const review = await this.ports.load(target).catch(() => null)
    const question = review?.questions.findIndex((entry) => entry.open) ?? -1
    if (!review || question < 0 || generation !== this.generation || !this.ports.allowed()) {
      return null
    }
    const id = randomUUID()
    this.expires = this.ports.now() + DECK_REVIEW_TTL_MS
    this.set({ id, review, question, page: 0, revision: 0, stage: 'choosing', selection: null })
    return id
  }

  press(press: DeckReviewPress): void {
    const state = this.current(press)
    if (!state) {
      return
    }
    const intent = deckReviewIntent(state, press.key)
    if (!intent) {
      return
    }
    const next = { ...state, revision: state.revision + 1 }
    switch (intent.kind) {
      case 'cancel':
        this.invalidate('canceled')
        break
      case 'options':
        // Paging is allowed after a pick; confirmation requires an explicit pick on the new page.
        this.set({ ...next, stage: 'choosing', page: nextReviewOptionPage(state), selection: null })
        break
      case 'question': {
        const questions = state.review.questions
        for (let offset = 1; offset < questions.length; offset++) {
          const question = (state.question + offset) % questions.length
          if (questions[question]?.open) {
            this.set({ ...next, stage: 'choosing', question, page: 0, selection: null })
            break
          }
        }
        break
      }
      case 'option': {
        const question = state.review.questions[state.question]!
        const prior = state.selection?.choice.options ?? []
        const options = !question.multi
          ? [intent.index]
          : prior.includes(intent.index)
            ? prior.filter((index) => index !== intent.index)
            : [...prior, intent.index].sort((a, b) => a - b)
        this.set({
          ...next,
          stage: 'choosing',
          selection: this.ports.draft(state.review, { question: state.question, options })
        })
        break
      }
      case 'request':
        if (state.selection) {
          this.set({ ...next, stage: 'requested', selection: state.selection })
        }
    }
  }

  // Only the native desktop confirmation handler can call this. A deck press never reaches it.
  async consent(ticket: DeckReviewTicket): Promise<void> {
    const state = this.current(ticket)
    if (!state || state.stage !== 'requested') {
      return
    }
    const verifying = { ...state, stage: 'verifying' as const, revision: state.revision + 1 }
    this.set(verifying)
    const before = await this.ports.load(state.review.target).catch(() => null)
    if (!this.isCurrent(verifying) || !this.checkReview(verifying, before)) {
      return
    }
    const accepted = await this.ports
      .verify(verifying.review, verifying.selection)
      .catch(() => false)
    if (!this.isCurrent(verifying)) {
      return
    }
    if (!accepted) {
      this.invalidate('canceled')
      return
    }
    const after = await this.ports.load(state.review.target).catch(() => null)
    if (!this.isCurrent(verifying) || !this.checkReview(verifying, after)) {
      return
    }
    const writing = { ...verifying, stage: 'writing' as const, revision: verifying.revision + 1 }
    this.writing = true
    this.set(writing)
    const outcome = await this.ports
      .write(writing.review, writing.selection, writing.id)
      .catch(() => 'unknown' as const)
    this.writing = false
    if (outcome === 'unknown') {
      this.unknownItems.add(itemKey(writing.review.target))
    }
    if (this.state === writing) {
      this.invalidate(outcome, true)
    }
  }

  changed(matches: (target: DeckReviewTarget) => boolean): void {
    if (this.state && this.state.stage !== 'writing' && matches(this.state.review.target)) {
      this.invalidate('changed')
    }
  }

  cancel(id: string): void {
    if (this.state?.id === id) {
      this.invalidate('canceled')
    }
  }

  check(): void {
    if (!this.ports.allowed()) {
      this.invalidate('unavailable')
    } else if (this.state && this.ports.now() >= this.expires) {
      this.invalidate('expired')
    }
  }

  invalidate(outcome: DeckReviewEnd, settled = false): void {
    this.generation += 1
    const state = this.state
    this.state = null
    if (state) {
      const interrupted = state.stage === 'writing' && !settled
      if (interrupted) {
        this.unknownItems.add(itemKey(state.review.target))
      }
      this.ports.publish({
        kind: 'ended',
        id: state.id,
        outcome: interrupted ? 'unknown' : outcome
      })
    }
  }

  private current(ticket: DeckReviewTicket): DeckReviewState | null {
    this.check()
    const state = this.state
    return state?.id === ticket.id && state.revision === ticket.revision ? state : null
  }

  private isCurrent(state: DeckReviewState): boolean {
    this.check()
    return state === this.state
  }

  private checkReview(state: DeckReviewState, live: DeckReviewCase | null): boolean {
    // The worker binds the same version in its write transaction. This also guards projections such as bot name.
    if (!live || JSON.stringify(live) !== JSON.stringify(state.review)) {
      this.invalidate('changed')
      return false
    }
    return true
  }

  private set(state: DeckReviewState): void {
    this.state = state
    this.ports.publish({ kind: 'review', state })
  }
}
