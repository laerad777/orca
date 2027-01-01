import { useSyncExternalStore } from 'react'
import { D200_KEYS } from '#shared/control-deck/control-deck-contract'
import { Button } from '@/components/ui/button'
import { SettingsGroup } from '@/components/settings/section-layout/SettingsGroup'
import { useTranslate } from '@/i18n/use-translate'
import { openDeckItem } from '@/components/bots/items/opening/deck-item-open'
import { cn } from '@/lib/class-names'
import {
  disableControlDeck,
  enableControlDeck,
  readDeckSession,
  reconnectControlDeck,
  subscribeDeckSession
} from '@/components/control-deck/control-deck-session'

export function ControlDeckSettings(): React.JSX.Element | null {
  const t = useTranslate()
  const { status, frame, motion, telemetryState } = useSyncExternalStore(
    subscribeDeckSession,
    readDeckSession
  )
  const api = window.api.controlDeck
  if (!api || window.api.ownership?.windowKind !== 'main') {
    return null
  }
  const enabled = status === 'connecting' || status === 'connected' || status === 'disconnected'
  const message = {
    off: t('settings.controlDeck.off', 'Off'),
    connecting: t('settings.controlDeck.connecting', 'Connecting…'),
    connected: t('settings.controlDeck.connected', 'Connected'),
    disconnected: t(
      'settings.controlDeck.disconnected',
      'Connection lost. Reconnect the device, then choose Reconnect D200.'
    ),
    config: t(
      'settings.controlDeck.config',
      'Check control-deck.json in this profile: valid JSON, one or two unique bot IDs, supported layout fields, and private file permissions.'
    ),
    'no-device': t(
      'settings.controlDeck.noDevice',
      'Connect exactly one D200 and make sure no other software is using it.'
    ),
    failed: t(
      'settings.controlDeck.failed',
      'Could not connect. Check USB access and D200 firmware, then try again.'
    ),
    locked: t('settings.controlDeck.locked', 'Session ended. Unlock and re-enable the deck.')
  }[status]
  return (
    <SettingsGroup
      id="control-deck"
      title={t('settings.controlDeck.title', 'Ulanzi D200')}
      description={t(
        'settings.controlDeck.description',
        'Check host readings and open items with a USB deck. On supported desktops it can select options; only you can confirm an answer in Orca.'
      )}
    >
      <div data-settings-row="" className="flex items-center justify-between gap-3 py-3">
        {status === 'disconnected' ? (
          <Button
            size="sm"
            variant="outline"
            onClick={(event) => {
              if (event.nativeEvent.isTrusted) {
                reconnectControlDeck()
              }
            }}
          >
            {t('settings.controlDeck.reconnect', 'Reconnect D200')}
          </Button>
        ) : null}
        <p role="status" className="text-settings-detail text-muted-foreground">
          {message}
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={(event) => {
            if (!event.nativeEvent.isTrusted) {
              return
            }
            if (enabled) {
              disableControlDeck()
            } else {
              enableControlDeck(api, openDeckItem)
            }
          }}
        >
          {enabled
            ? t('settings.controlDeck.disable', 'Turn off')
            : t('settings.controlDeck.enable', 'Connect D200')}
        </Button>
      </div>
      {telemetryState ? (
        <p
          data-settings-row=""
          role="status"
          className="py-3 text-settings-detail text-muted-foreground"
        >
          {telemetryState === 'local'
            ? t('settings.controlDeck.telemetryLocal', 'Telemetry source: this Orca profile')
            : telemetryState === 'connecting'
              ? t(
                  'settings.controlDeck.telemetryConnecting',
                  'Connecting to the configured telemetry host…'
                )
              : telemetryState === 'paired'
                ? t(
                    'settings.controlDeck.telemetryPaired',
                    'Telemetry source: configured paired host'
                  )
                : telemetryState === 'paused'
                  ? t(
                      'settings.controlDeck.telemetryPaused',
                      'The telemetry host is locked or asleep. Readings resume when it is unlocked.'
                    )
                  : t(
                      'settings.controlDeck.telemetryUnavailable',
                      'Telemetry unavailable. Check the source and its sharing settings, then reconnect the deck.'
                    )}
        </p>
      ) : null}
      {frame ? (
        <ol
          key={frame.get('2_2')?.value}
          aria-label={t('settings.controlDeck.preview', 'Current deck page')}
          data-settings-row=""
          className={cn(
            'my-0 grid grid-cols-5 gap-1.5 py-3',
            motion && 'motion-safe:animate-in motion-safe:fade-in motion-safe:duration-200'
          )}
        >
          {D200_KEYS.map((key) => {
            const tile = frame.get(key)
            return (
              <li
                key={key}
                className={cn(
                  'min-w-0 rounded-md border border-border px-1.5 py-2 text-center text-2xs',
                  tile ? 'bg-muted text-foreground' : 'bg-background'
                )}
              >
                {tile?.label}
                {tile?.value ? <div className="text-muted-foreground">{tile.value}</div> : null}
              </li>
            )
          })}
        </ol>
      ) : null}
    </SettingsGroup>
  )
}
