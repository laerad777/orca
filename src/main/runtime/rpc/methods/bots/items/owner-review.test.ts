import { afterEach, expect, it, vi } from 'vitest'
import { makeTestBot } from '../../../../../bots/core/bot.test-fixture'
import { botItemDeckDraft } from '../../../../../bots/items/bot-item-deck-choice'
import { BotItemsStore } from '../../../../../bots/items/bot-items-store'
import { HostedBotItemReviewSchema } from '#shared/bots/items/bot-item-review'
import { CLI_AGENT_CALLER_CLIENT_CAPABILITY } from '#shared/remote-runtime/cli-agent-caller-capability'
import type { RpcDispatchStreamingOptions } from '../../../dispatch/dispatcher-stream-options'
import { RpcDispatcher } from '../../../dispatcher'
import { noClientBrowserPages } from '../../../testing/no-client-browser-pages.test-fixtures'
import { BOT_ITEMS_OWNER_METHODS } from './owner-methods'

const AGENT = { kind: 'bot', botId: 'bot-1', chatId: 'chat-1' } as const
const DESKTOP: RpcDispatchStreamingOptions = {
  clientKind: 'runtime',
  pairedDeviceId: 'desktop-1',
  callerScope: { kind: 'runtime-paired', grants: [] }
}

const stores: BotItemsStore[] = []
afterEach(() => {
  vi.useRealTimers()
  stores.splice(0).forEach((store) => store.dispose())
})

/** One paired host: the real item store behind the real dispatcher, params and owner methods. */
function host(runtimeId: string, account: { id: string; name: string } | null = null) {
  const store = BotItemsStore.open(':memory:')
  stores.push(store)
  const { uid } = store.add(
    {
      ownerBotId: 'bot-1',
      chatId: 'chat-1',
      source: { kind: 'home', title: null },
      title: 'Synthetic case',
      status: 'working',
      links: []
    },
    AGENT
  )
  const ask = (prompt: string) =>
    store.set(
      uid,
      {
        status: 'needs_you',
        ask: {
          questions: [
            { prompt, options: [{ label: 'Same' }, { label: 'Other' }] },
            { prompt: 'Second?', options: [{ label: 'Same' }, { label: 'Different' }] }
          ]
        }
      },
      AGENT
    )
  ask('First?')
  const bot = makeTestBot({ id: 'bot-1' })
  const dispatcher = new RpcDispatcher({
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only what the owner's item methods and dispatch read.
    runtime: {
      botItems: {
        store: () => store,
        changed: () => {},
        sendOwedMail: async () => {},
        ownerShow: async () => ({ record: store.get(uid), item: null, events: [], recent: [] })
      },
      parts: {
        host: { runtimeId, getRuntimeId: () => runtimeId, pairedDeviceAccount: () => account },
        bots: { records: { assertEnabled: () => {}, list: () => [bot] } },
        browser: noClientBrowserPages
      }
    } as never,
    methods: BOT_ITEMS_OWNER_METHODS
  })
  const call = (method: string, params: unknown, options = DESKTOP) =>
    dispatcher.dispatch({ id: 'request', authToken: 'synthetic', method, params }, options)
  const review = async (options = DESKTOP) => {
    const reply = await call(
      'bots.items.owner.show',
      { botId: 'bot-1', item: uid, eventsOnly: true, review: true },
      options
    )
    const result = reply.ok ? reply.result : null
    return result && typeof result === 'object' && 'review' in result
      ? HostedBotItemReviewSchema.nullable().parse(result.review)
      : null
  }
  const answers = () =>
    store
      .events(uid, 0, 50)
      .filter((event) => event.kind === 'commented' && event.actor.kind === 'owner')
      .map((event) => event.data.text)
  return { store, uid, call, review, answers, ask }
}

/** What the desktop sends for the second question's first option, whose label the first also has. */
async function secondAnswer(on: ReturnType<typeof host>) {
  const review = (await on.review())!
  const choice = { question: 1, options: [0] }
  return {
    botId: 'bot-1',
    item: on.uid,
    text: botItemDeckDraft(review, choice)!.text,
    requestId: 'answer-1',
    questionId: review.target.askId,
    reviewed: {
      runtimeId: review.runtimeId,
      version: review.target.version,
      digest: review.digest,
      ...choice
    }
  }
}

it("takes a reviewed answer once, for exactly the question reviewed, from the owner's paired desktop", async () => {
  const on = host('runtime-a')
  const params = await secondAnswer(on)
  const [first, again] = [
    await on.call('bots.items.owner.comment', params),
    await on.call('bots.items.owner.comment', params)
  ]
  expect(first).toMatchObject({ ok: true })
  expect(again).toEqual(first)
  expect(on.answers()).toEqual(['Second? → Same'])
  expect((await on.review())?.questions.map(({ open }) => open)).toEqual([true, false])
  expect(
    await on.call('bots.items.owner.comment', { ...params, requestId: 'answer-2' })
  ).toMatchObject({ ok: false, error: { code: 'item_changed' } })
  expect(on.answers()).toHaveLength(1)
})

it('refuses every caller that is not the owner on a paired desktop, and shows them no review', async () => {
  const callers: Record<string, RpcDispatchStreamingOptions> = {
    phone: { ...DESKTOP, clientKind: 'mobile', callerScope: { kind: 'mobile' } },
    browser: { ...DESKTOP, callerScope: { kind: 'runtime-paired', grants: [], browser: true } },
    'phone through a desktop': { ...DESKTOP, pairedDeviceParentId: 'desktop-1' },
    'agent CLI on the pairing': {
      ...DESKTOP,
      clientCapabilities: [CLI_AGENT_CALLER_CLIENT_CAPABILITY]
    },
    'local CLI': {},
    teammate: {
      ...DESKTOP,
      callerScope: { kind: 'bot-share', botId: 'bot-1', accountId: 'teammate' }
    },
    plugin: { ...DESKTOP, plugin: { key: 'plugin', name: 'Plugin' } },
    'unstamped scope': { ...DESKTOP, callerScope: undefined }
  }
  const on = host('runtime-a')
  const params = await secondAnswer(on)
  for (const [name, options] of Object.entries(callers)) {
    expect(await on.review(options), name).toBeNull()
    expect(await on.call('bots.items.owner.comment', params, options), name).toMatchObject({
      ok: false
    })
  }
  const stranger = host('runtime-a', { id: 'someone-else', name: 'Someone' })
  expect(await stranger.review()).toBeNull()
  expect(
    await stranger.call('bots.items.owner.comment', { ...params, item: stranger.uid })
  ).toMatchObject({ ok: false, error: { code: 'invalid_argument' } })
  expect([...on.answers(), ...stranger.answers()]).toEqual([])
})

it('writes nothing once the host, ask, item, words or choice differ from what was reviewed', async () => {
  const now = 1_800_000_000_000
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  const changes: Record<
    string,
    (on: ReturnType<typeof host>, params: Awaited<ReturnType<typeof secondAnswer>>) => object | void
  > = {
    'a restarted or different host': (_on, { reviewed }) => ({
      reviewed: { ...reviewed, runtimeId: 'runtime-b' }
    }),
    'an item number for the uid': (on) => ({ item: String(on.store.get(on.uid)!.number) }),
    'another bot': () => ({ botId: 'bot-2' }),
    'another question, same label': (_on, { reviewed }) => ({
      reviewed: { ...reviewed, question: 0 }
    }),
    'another option': (_on, { reviewed }) => ({ reviewed: { ...reviewed, options: [1] } }),
    'other words': () => ({ text: 'Second? → Different' }),
    'other content': (_on, { reviewed }) => ({ reviewed: { ...reviewed, digest: '0'.repeat(64) } }),
    'a newer ask': (on) => on.ask('Replacement?') && undefined,
    'an edited case': (on) =>
      on.store.set(on.uid, { description: 'Edited synthetic draft' }, AGENT) && undefined,
    snoozed: (on) =>
      on.store.ownerSnooze(
        {
          items: [{ uid: on.uid, othersLastEventId: on.store.get(on.uid)!.lastEventId }],
          until: now + 60_000
        },
        { kind: 'owner' }
      ) && undefined
  }
  for (const [name, change] of Object.entries(changes)) {
    const on = host('runtime-a')
    const params = await secondAnswer(on)
    expect(
      await on.call('bots.items.owner.comment', { ...params, ...change(on, params) }),
      name
    ).toMatchObject({ ok: false })
    expect(on.answers(), name).toEqual([])
  }
})
