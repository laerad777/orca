import { isBotItemSnoozed } from '#shared/bots/items/bot-items'
import { botRefKey } from '@/lib/bot-hosts'
import { openBotItem, runBotItemLinkOpen } from '@/components/bots/items/opening/bot-item-open'
import { showBotItem } from '@/components/bots/items/list/use-bot-items'
import { seedBotItemView } from '@/components/bots/items/use-bot-item-view'
import { activeDeckAsk, resolveDeckBot } from '@/components/control-deck/deck-orca-provider'
import type { DeckReviewEntry } from '@/components/control-deck/deck-pages'

export async function openDeckItem(entry: DeckReviewEntry, transport: AbortSignal): Promise<void> {
  if (resolveDeckBot(entry.bot.id)?.hostId !== entry.bot.hostId) {
    return
  }
  await runBotItemLinkOpen(
    ['control-deck', botRefKey(entry.bot), entry.uid, entry.askId ?? ''],
    async (signal, openPage) => {
      const shown = await showBotItem(entry.bot, entry.uid, { newest: true })
      if (
        signal.aborted ||
        transport.aborted ||
        resolveDeckBot(entry.bot.id)?.hostId !== entry.bot.hostId ||
        shown.item.uid !== entry.uid ||
        shown.item.owner.botId !== entry.bot.id ||
        shown.item.version !== entry.version ||
        activeDeckAsk(shown.item) !== entry.askId ||
        isBotItemSnoozed(shown.item, Date.now())
      ) {
        return
      }
      if (openPage(entry.bot)) {
        seedBotItemView(entry.bot, shown)
        openBotItem(entry.bot, entry.uid)
      }
    },
    { supersede: true }
  )
}
