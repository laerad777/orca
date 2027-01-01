import { BotItemShowEventsReadSchema } from '#shared/bots/items/bot-item-schema'
import { HostedBotItemReviewSchema } from '#shared/bots/items/bot-item-review'
import type { DeckReviewTarget } from '#shared/control-deck/control-deck-review'
import { parseRoutableExecutionHostId } from '#shared/execution-host/execution-host'
import { resolveEnvironment } from '#shared/remote-runtime/host-store/runtime-environment-store'
import { sharedHostKey } from '#shared/remote-runtime/pairing/shared-host-keys'
import { getRuntimeEnvironmentRegistryRoot } from '../runtime/environments/catalog/runtime-environment-registry-root'
import { isRuntimeEnvironmentManuallyDisconnected } from '../runtime/environments/connectivity/runtime-environment-manual-disconnect'
import { callPairedRuntimeEnvironment } from '../runtime/environments/requests/runtime-environment-transport-routing'
import { isDeckAnswerReceipt } from './control-deck-answer-receipt'
import type { DeckReviewPorts } from './control-deck-review-machine'

const READ_TIMEOUT_MS = 8_000
const WRITE_TIMEOUT_MS = 15_000

// Each is answered before anything is written, or before anything is sent.
const NOT_RECORDED: ReadonlySet<string> = new Set([
  'item_changed',
  'item_closed',
  'not_found',
  'invalid_argument',
  'runtime_environment_changed'
])

/** A server this computer paired with itself: not a teammate's share, and not one reached through another. */
async function pairedHost(target: DeckReviewTarget) {
  const host = parseRoutableExecutionHostId(target.hostId)
  if (
    host?.kind !== 'runtime' ||
    sharedHostKey(host.environmentId) !== null ||
    isRuntimeEnvironmentManuallyDisconnected(host.environmentId)
  ) {
    return null
  }
  const environment = await resolveEnvironment(
    getRuntimeEnvironmentRegistryRoot(),
    host.environmentId
  )
  // The store also resolves names.
  return environment.id === host.environmentId ? environment : null
}

/** The owner's answer to an item on a paired host, through that host's own `bots.items.owner.*`. */
export const pairedDeckAnswers: Pick<DeckReviewPorts, 'load' | 'write'> = {
  async load(target) {
    const environment = await pairedHost(target)
    if (!environment) {
      return null
    }
    const pairingRevision = environment.pairingRevision ?? environment.createdAt
    const response = await callPairedRuntimeEnvironment(
      getRuntimeEnvironmentRegistryRoot(),
      environment.id,
      'bots.items.owner.show',
      { botId: target.botId, item: target.uid, newest: true, eventsOnly: true, review: true },
      READ_TIMEOUT_MS,
      pairingRevision
    )
    const result = response.ok ? response.result : null
    const parsed =
      result && typeof result === 'object' && 'review' in result
        ? HostedBotItemReviewSchema.safeParse(result.review)
        : null
    if (!parsed?.success) {
      return null
    }
    const { runtimeId, ...review } = parsed.data
    return review.target.uid === target.uid &&
      review.target.botId === target.botId &&
      review.target.version === target.version &&
      review.target.askId === target.askId
      ? { ...review, target, host: { name: environment.name, runtimeId, pairingRevision } }
      : null
  },
  async write({ target, digest, host }, selection, requestId) {
    const environment = await pairedHost(target).catch(() => null)
    if (!host || !environment) {
      return 'changed'
    }
    const call = (method: string, params: unknown, timeoutMs: number) =>
      callPairedRuntimeEnvironment(
        getRuntimeEnvironmentRegistryRoot(),
        environment.id,
        method,
        params,
        timeoutMs,
        host.pairingRevision,
        undefined,
        { expectedEnvironmentRuntimeId: host.runtimeId }
      ).catch(() => null)
    const sent = await call(
      'bots.items.owner.comment',
      {
        botId: target.botId,
        item: target.uid,
        text: selection.text,
        requestId,
        questionId: target.askId,
        reviewed: {
          runtimeId: host.runtimeId,
          version: target.version,
          digest,
          question: selection.choice.question,
          options: selection.choice.options
        }
      },
      WRITE_TIMEOUT_MS
    )
    if (sent && !sent.ok && NOT_RECORDED.has(sent.error.code)) {
      return 'changed'
    }
    // A lost reply can follow a commit. Read the unique receipt, never submit again.
    const shown = await call(
      'bots.items.owner.show',
      { botId: target.botId, item: target.uid, newest: true, eventsOnly: true },
      READ_TIMEOUT_MS
    )
    const page = shown?.ok ? BotItemShowEventsReadSchema.safeParse(shown.result) : null
    return page?.data?.events.some((event) =>
      isDeckAnswerReceipt(event, target.askId, selection, requestId)
    )
      ? 'verified'
      : 'unknown'
  }
}
