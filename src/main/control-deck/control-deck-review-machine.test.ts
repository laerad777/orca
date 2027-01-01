import { expect, it } from 'vitest'
import type {
  DeckReviewState,
  DeckReviewTarget,
  DeckReviewUpdate
} from '#shared/control-deck/control-deck-review'
import type { DeckKey } from '#shared/control-deck/control-deck-contract'
import { BotItemsStore } from '../bots/items/bot-items-store'
import { botItemDeckDraft } from '../bots/items/bot-item-deck-choice'
import { parseBotItemEventId } from '#shared/bots/items/bot-items'
import { DeckReviewMachine } from './control-deck-review-machine'

const ASK = { kind: 'bot', botId: 'fixture', chatId: 'case-chat' } as const
const OWNER = { kind: 'owner' } as const

function setup() {
  const db = BotItemsStore.open(':memory:')
  const { uid } = db.add(
    {
      ownerBotId: ASK.botId,
      chatId: ASK.chatId,
      source: { kind: 'chat', title: 'Fixture chat' },
      title: 'Synthetic case',
      status: 'working',
      links: []
    },
    ASK
  )
  db.set(
    uid,
    {
      status: 'needs_you',
      ask: {
        context: 'Review synthetic draft A',
        questions: [
          {
            prompt: 'First question?',
            options: ['Same', 'B', 'C', 'D', 'E'].map((label) => ({ label })),
            recommended: 1
          },
          { prompt: 'Second question?', options: [{ label: 'Same' }, { label: 'Different' }] }
        ]
      }
    },
    ASK
  )
  const target = { ...db.ownerDeckReview(uid)!.target, hostId: 'local' as const }
  let allowed = true
  let now = 0
  let loseReceipt = false
  let state: DeckReviewState | null = null
  let end: DeckReviewUpdate | null = null
  const presence = Promise.withResolvers<boolean>()
  const prompted = Promise.withResolvers<void>()
  const machine = new DeckReviewMachine({
    allowed: () => allowed,
    now: () => now,
    load: async (picked) => {
      const live = db.ownerDeckReview(uid)
      return live?.target.version === picked.version
        ? { ...live, target: picked, botName: 'Synthetic bot', host: null }
        : null
    },
    draft: botItemDeckDraft,
    verify: async () => {
      prompted.resolve()
      return presence.promise
    },
    write: async (review, selection, id) => {
      if (loseReceipt) {
        throw new Error('Injected unknown response; no transport or mail')
      }
      db.ownerComment(
        uid,
        selection.text,
        OWNER,
        [],
        undefined,
        id,
        parseBotItemEventId(review.target.askId)!,
        false,
        [],
        [],
        undefined,
        { target: review.target, digest: review.digest, choice: selection.choice }
      )
      return db.ownerCommentByRequest(uid, id) === null ? 'unknown' : 'verified'
    },
    publish: (update) => {
      if (update.kind === 'review') {
        state = update.state
      } else {
        state = null
        end = update
      }
    }
  })
  const press = (key: DeckKey) => machine.press({ id: state!.id, revision: state!.revision, key })
  const prep = async (picked: DeckReviewTarget = target) => {
    await machine.start(picked)
    press('0_0')
    press('0_2')
    return { id: state!.id, revision: state!.revision }
  }
  return {
    db,
    machine,
    uid,
    target,
    presence,
    prompted,
    press,
    prep,
    state: () => state!,
    end: () => end,
    lock: () => {
      allowed = false
      machine.check()
    },
    expire: () => {
      now = 90_001
      machine.check()
    },
    unknown: () => {
      loseReceipt = true
    },
    ownerEvents: () =>
      db
        .events(uid, 0, 50)
        .filter((event) => event.kind === 'commented' && event.actor.kind === 'owner')
  }
}

it('pages neutral options, does not obey confirm without a choice, and binds identical labels to the selected question', async () => {
  const f = setup()
  try {
    await f.machine.start(f.target)
    f.press('0_2')
    expect(f.state()).toMatchObject({ stage: 'choosing', selection: null })
    f.press('1_1')
    f.press('0_0')
    expect(f.state().selection?.text).toBe('First question? → E')
    f.press('1_2')
    expect(f.state()).toMatchObject({ question: 1, selection: null })
    f.press('0_0')
    f.press('0_2')
    const stale = { id: f.state().id, revision: f.state().revision }
    f.press('1_0')
    await f.machine.consent(stale)
    expect(f.state()).toMatchObject({
      stage: 'choosing',
      selection: { text: 'Second question? → Different' }
    })
    expect(f.ownerEvents()).toEqual([])
    f.press('0_0')
    f.press('0_2')
    const { id, revision } = f.state()
    const consent = f.machine.consent({ id, revision })
    await f.prompted.promise
    await f.machine.consent({ id, revision })
    f.presence.resolve(true)
    await consent
    expect(f.ownerEvents().map((event) => event.data)).toMatchObject([
      {
        answers: f.target.askId,
        text: 'Second question? → Same',
        decisions: [null, { picks: [0] }]
      }
    ])
    expect(f.end()).toEqual({ kind: 'ended', id, outcome: 'verified' })
    const remaining = f.db.ownerDeckReview(f.uid)!
    expect(remaining.questions.map((question) => question.open)).toEqual([true, false])
    await f.machine.consent({ id, revision })
    expect(f.ownerEvents().map((event) => event.data.text)).toEqual(['Second question? → Same'])
  } finally {
    f.db.dispose()
  }
})

it('discards late consent on disconnect, lock, cancellation, timeout, draft change and competing answer', async () => {
  const cases = [
    'disconnect',
    'lock',
    'cancel',
    'timeout',
    'draft change',
    'competing answer'
  ] as const
  for (const scenario of cases) {
    const f = setup()
    try {
      const ticket = await f.prep()
      const confirm = f.machine.consent(ticket)
      await f.prompted.promise
      switch (scenario) {
        case 'disconnect':
          f.machine.invalidate('unavailable')
          break
        case 'lock':
          f.lock()
          break
        case 'cancel':
          f.machine.cancel(ticket.id)
          break
        case 'timeout':
          f.expire()
          break
        case 'draft change':
          f.db.set(f.uid, { description: 'Updated synthetic draft B' }, ASK)
          break
        case 'competing answer':
          f.db.ownerComment(f.uid, 'First question? → B', OWNER)
          break
      }
      f.presence.resolve(true)
      await confirm
      expect(
        f.ownerEvents().map((event) => event.data.text),
        scenario
      ).toEqual(scenario === 'competing answer' ? ['First question? → B'] : [])
    } finally {
      f.db.dispose()
    }
  }
})

it('blocks an unknown outcome from being resubmitted and refuses an atomically stale choice', async () => {
  const f = setup()
  try {
    const ticket = await f.prep()
    f.unknown()
    f.presence.resolve(true)
    await f.machine.consent(ticket)
    expect(f.end()).toMatchObject({ outcome: 'unknown' })
    expect(await f.machine.start(f.target)).toBeNull()
    expect(await f.machine.start({ ...f.target, hostId: 'runtime:other' })).not.toBeNull()
    f.machine.invalidate('canceled')
    const before = f.db.ownerDeckReview(f.uid)!
    f.db.set(f.uid, { description: 'New case content' }, ASK)
    expect(() =>
      f.db.ownerComment(
        f.uid,
        'First question? → Same',
        OWNER,
        [],
        undefined,
        'stale-fixture',
        parseBotItemEventId(before.target.askId)!,
        false,
        [],
        [],
        undefined,
        {
          target: before.target,
          digest: before.digest,
          choice: { question: 0, options: [0] }
        }
      )
    ).toThrow(expect.objectContaining({ code: 'item_changed' }))
    expect(f.ownerEvents()).toEqual([])
  } finally {
    f.db.dispose()
  }
})
