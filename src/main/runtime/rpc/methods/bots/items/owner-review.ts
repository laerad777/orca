// A reviewed answer is an owner comment with more to refuse: it needs every right a comment needs, and
// is only taken from the owner's own paired desktop app. Everyone else answers by hand.
import type { z } from 'zod'
import type { HostedBotItemReview } from '#shared/bots/items/bot-item-review'
import type { BotItemsOwnerComment } from '#shared/rpc-contract/bots-items-params'
import type { BotItemDeckGuard } from '../../../../../bots/items/bot-item-deck-choice'
import { BotItemError } from '../../../../../bots/items/bot-item-error'
import { readHostedBotItemReview } from '../../../../../bots/items/bot-item-hosted-review'
import type { BotItemOwnerActor } from '../../../../../bots/items/bot-items-input'
import type { BotItemRecord } from '../../../../../bots/items/bot-items-schema'
import { isPersonRpcCaller } from '../../../callers/rpc-caller-identity'
import type { RpcContext } from '../../../core'

/** Never a phone, browser, teammate, CLI, plugin, or a device signed in to an account this host can't
 *  tell is its owner's. The pairing proves the desktop, not who sits at it: that desktop's main process
 *  asks for the owner's presence before it sends. */
function isOwnersPairedDesktop(context: RpcContext, actor: BotItemOwnerActor): boolean {
  const { caller, callerScope } = context
  return (
    caller?.kind === 'paired-device' &&
    isPersonRpcCaller(context) &&
    context.clientKind === 'runtime' &&
    callerScope?.kind === 'runtime-paired' &&
    !callerScope.browser &&
    context.pairedDeviceParentId === undefined &&
    actor.person === undefined
  )
}

export async function readOwnerReview(
  context: RpcContext,
  actor: BotItemOwnerActor,
  item: BotItemRecord
): Promise<HostedBotItemReview | null> {
  return isOwnersPairedDesktop(context, actor)
    ? readHostedBotItemReview(context.runtime, item.ownerBotId, item.uid)
    : null
}

export function reviewedAnswerGuard(
  context: RpcContext,
  actor: BotItemOwnerActor,
  item: BotItemRecord,
  params: z.output<typeof BotItemsOwnerComment>
): BotItemDeckGuard | undefined {
  const { reviewed, botId, questionId } = params
  if (!reviewed) {
    return undefined
  }
  if (!isOwnersPairedDesktop(context, actor)) {
    throw new BotItemError('invalid_argument', 'Answer this item in Orca.')
  }
  const { bots, host } = context.runtime.parts
  const bot = bots.records.list().find((entry) => entry.id === botId)
  if (
    !bot ||
    bot.paused ||
    !questionId ||
    // An item number is per host, so only the uid names what was reviewed.
    item.uid !== params.item ||
    reviewed.runtimeId !== host.runtimeId
  ) {
    throw new BotItemError('item_changed', 'The review is no longer current.')
  }
  return {
    target: { botId: bot.id, uid: item.uid, version: reviewed.version, askId: questionId },
    digest: reviewed.digest,
    choice: { question: reviewed.question, options: reviewed.options }
  }
}
