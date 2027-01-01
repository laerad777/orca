import type { HostedBotItemReview } from '#shared/bots/items/bot-item-review'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'

/** The review of an item this host owns; null when it can only be answered by hand. */
export async function readHostedBotItemReview(
  runtime: OrcaRuntimeService,
  botId: string,
  uid: string
): Promise<HostedBotItemReview | null> {
  const { bots, host } = runtime.parts
  bots.records.assertEnabled()
  const bot = bots.records.list().find((entry) => entry.id === botId)
  if (!bot || bot.paused) {
    return null
  }
  const review = await runtime.botItems.store().ownerDeckReview(uid)
  return review?.target.botId === botId
    ? { ...review, botName: bot.name, runtimeId: host.runtimeId }
    : null
}
