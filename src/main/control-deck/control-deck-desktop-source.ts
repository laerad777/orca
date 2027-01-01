import { app, powerMonitor, systemPreferences } from 'electron'
import { createListenerSet } from '#shared/collections/listener-set'
import { getOwnedActiveProfileId } from '../orca-profiles/profile-index-store'
import { getOrcaProfileDirectory } from '../orca-profiles/profile-storage-paths'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { setDeckSourceProfile } from '../runtime/control-deck/control-deck-source'

const SCREEN_SETTLE_MS = 1_000

export function installDesktopDeckSharing(runtime: OrcaRuntimeService): void {
  // Headless sources have no desktop to lock; Linux desktop does not supply reliable lock events.
  if (process.platform === 'linux') {
    return
  }
  const profileId = getOwnedActiveProfileId()
  if (!profileId) {
    return
  }
  const profileDirectory = getOrcaProfileDirectory(profileId)
  const lockChanges = createListenerSet()
  let locked = false
  let suspended = false
  let screenSaver = false
  let settle: ReturnType<typeof setTimeout> | undefined
  const onOpening = (): void => {
    lockChanges.notify()
    // The OS state is updated by a separate observer of the same event, so check once more after it.
    clearTimeout(settle)
    settle = setTimeout(lockChanges.notify, SCREEN_SETTLE_MS)
  }
  const onLock = (): void => {
    locked = true
    lockChanges.notify()
  }
  const onSuspend = (): void => {
    suspended = true
    lockChanges.notify()
  }
  const onUnlock = (): void => {
    locked = false
    onOpening()
  }
  const onResume = (): void => {
    suspended = false
    onOpening()
  }
  const onScreenSaverStart = (): void => {
    screenSaver = true
    lockChanges.notify()
  }
  const onScreenSaverStop = (): void => {
    screenSaver = false
    onOpening()
  }
  // The macOS idle state also reads locked during a screen saver, which powerMonitor does not report.
  const screenSaverSubscriptions =
    process.platform === 'darwin'
      ? [
          systemPreferences.subscribeNotification(
            'com.apple.screensaver.didstart',
            onScreenSaverStart
          ),
          systemPreferences.subscribeNotification(
            'com.apple.screensaver.didstop',
            onScreenSaverStop
          )
        ]
      : []
  powerMonitor.on('lock-screen', onLock)
  powerMonitor.on('suspend', onSuspend)
  powerMonitor.on('unlock-screen', onUnlock)
  powerMonitor.on('resume', onResume)
  app.once('will-quit', () => {
    onLock()
    clearTimeout(settle)
    powerMonitor.off('lock-screen', onLock)
    powerMonitor.off('suspend', onSuspend)
    powerMonitor.off('unlock-screen', onUnlock)
    powerMonitor.off('resume', onResume)
    for (const id of screenSaverSubscriptions) {
      systemPreferences.unsubscribeNotification(id)
    }
  })
  setDeckSourceProfile(runtime, {
    kind: 'desktop',
    directory: () => (getOwnedActiveProfileId() === profileId ? profileDirectory : null),
    isLocked: () => locked || suspended || screenSaver,
    isScreenOpen: () => {
      const idle = powerMonitor.getSystemIdleState(1)
      return idle === 'active' || idle === 'idle'
    },
    onLockChange: lockChanges.subscribe
  })
}
