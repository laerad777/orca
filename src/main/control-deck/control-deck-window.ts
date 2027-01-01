import {
  ipcMain,
  powerMonitor,
  type BrowserWindow,
  type IpcMainInvokeEvent,
  type SelectHidDeviceDetails
} from 'electron'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { getOwnedActiveProfileId } from '../orca-profiles/profile-index-store'
import { getOrcaProfileDirectory } from '../orca-profiles/profile-storage-paths'
import {
  CONTROL_DECK_CHANNEL,
  isD200Interface,
  type DeckStart
} from '#shared/control-deck/control-deck-contract'
import { readDeckProfile } from '../runtime/control-deck/control-deck-profile'
import { createDeckDataFeed } from './control-deck-data-feed'
import { installDeckReview } from './control-deck-review-window'

function desktopIsUnlocked(): boolean {
  try {
    const idle = powerMonitor.getSystemIdleState(1)
    return idle === 'active' || idle === 'idle'
  } catch {
    return false
  }
}

function isWindowMainFrame(contents: Electron.WebContents, event: IpcMainInvokeEvent): boolean {
  return (
    !contents.isDestroyed() &&
    event.sender === contents &&
    event.senderFrame !== null &&
    event.senderFrame === contents.mainFrame
  )
}

function chooseD200(details: SelectHidDeviceDetails, allowedSerial: string | null) {
  const matches = details.deviceList.filter(isD200Interface)
  const [device] = matches
  if (
    !device?.serialNumber ||
    matches.length !== 1 ||
    (allowedSerial !== null && device.serialNumber !== allowedSerial)
  ) {
    return null
  }
  return device
}

export function installControlDeckWindow(
  window: BrowserWindow,
  runtime: OrcaRuntimeService
): {
  permitsHid: (contents: Electron.WebContents | null, isMainFrame: boolean) => boolean
} {
  const contents = window.webContents
  const session = contents.session
  let lease: {
    profileId: string
    frame: Electron.WebFrameMain
    serial: string | null
    deviceId: string | null
    origin: string | null
    botIds: readonly (string | undefined)[]
  } | null = null
  let generation = 0
  let locked = false
  const inFrame = (event: IpcMainInvokeEvent): boolean => isWindowMainFrame(contents, event)
  const unlocked = (): boolean => !locked && desktopIsUnlocked()
  const hasActiveProfile = (): boolean => !!lease && getOwnedActiveProfileId() === lease.profileId
  const review = installDeckReview(window, runtime, {
    inFrame,
    permitsReview: () => !!lease?.serial && unlocked() && hasActiveProfile(),
    permitsBot: (id) => lease?.botIds.includes(id) === true
  })
  const feed = createDeckDataFeed(
    runtime,
    (update) => {
      if (!contents.isDestroyed()) {
        contents.send(CONTROL_DECK_CHANNEL.data, update)
      }
    },
    {
      allowed: () => unlocked() && hasActiveProfile(),
      selected: () => !!lease?.serial,
      revoke: () => stop(true)
    }
  )
  const stop = (notify: boolean): void => {
    review.invalidate()
    generation += 1
    lease = null
    feed.stop()
    if (notify && !contents.isDestroyed()) {
      contents.send(CONTROL_DECK_CHANNEL.data, null)
    }
  }
  const onLock = (): void => {
    locked = true
    stop(true)
  }
  const onUnlock = (): void => {
    locked = false
  }
  const onSuspend = (): void => stop(true)
  const onGone = (): void => stop(false)
  const onNavigation = (details: { isMainFrame: boolean; isSameDocument: boolean }): void => {
    if (details.isMainFrame && !details.isSameDocument) {
      stop(false)
    }
  }
  const permitsHid = (sender: Electron.WebContents | null, isMainFrame: boolean): boolean =>
    lease !== null &&
    sender === contents &&
    isMainFrame &&
    !contents.isDestroyed() &&
    lease.frame === contents.mainFrame &&
    hasActiveProfile() &&
    unlocked()

  const choose = (
    event: Electron.Event,
    details: SelectHidDeviceDetails,
    callback: (id?: string | null) => void
  ): void => {
    event.preventDefault()
    if (
      !lease ||
      details.frame !== lease.frame ||
      !permitsHid(contents, true) ||
      !window.isFocused()
    ) {
      callback()
      return
    }
    const device = chooseD200(details, lease.serial)
    if (!device) {
      callback()
      return
    }
    lease.serial = device.serialNumber ?? null
    lease.deviceId = device.deviceId
    lease.origin = lease.frame.origin
    callback(device.deviceId)
  }
  const onDeviceGone = (
    _event: Electron.Event,
    details: Electron.HidDeviceRemovedDetails
  ): void => {
    if (lease?.deviceId === details.device.deviceId) {
      // Revoke even if WebHID's renderer event is delayed behind a failed write or heartbeat.
      stop(false)
      if (!contents.isDestroyed()) {
        contents.send(CONTROL_DECK_CHANNEL.removed)
      }
    }
  }
  ipcMain.handle(CONTROL_DECK_CHANNEL.start, async (event): Promise<DeckStart | null> => {
    if (!inFrame(event) || !window.isFocused() || !unlocked()) {
      return null
    }
    stop(false)
    const profileId = getOwnedActiveProfileId()
    if (!profileId) {
      return null
    }
    const profileDirectory = getOrcaProfileDirectory(profileId)
    const ticket = generation
    const config = await readDeckProfile(profileDirectory).catch(() => null)
    if (
      ticket !== generation ||
      !inFrame(event) ||
      !window.isFocused() ||
      !unlocked() ||
      getOwnedActiveProfileId() !== profileId
    ) {
      return null
    }
    if (!config) {
      return { error: 'config' }
    }
    lease = {
      profileId,
      frame: contents.mainFrame,
      serial: null,
      deviceId: null,
      origin: null,
      botIds: config.botIds ?? []
    }
    const initial = feed.start(profileDirectory, config)
    if (ticket !== generation || !lease) {
      return null
    }
    const { layout, botIds, telemetryFrom } = config
    return {
      profile: { layout, botIds, telemetryFrom },
      initial,
      reviewSupported: review.supported
    }
  })
  const disposeCommands = bindDeckCommands(
    inFrame,
    () => stop(false),
    () => {
      if (lease) {
        feed.refresh()
      }
    }
  )
  ipcMain.handle(CONTROL_DECK_CHANNEL.canNavigate, (event) => {
    if (!inFrame(event) || !lease) {
      return false
    }
    const allowed = unlocked() && hasActiveProfile()
    if (!allowed) {
      stop(true)
    }
    return allowed
  })
  session.setDevicePermissionHandler(
    ({ deviceType, origin, device }) =>
      deviceType === 'hid' &&
      lease !== null &&
      lease.origin === origin &&
      permitsHid(contents, true) &&
      'serialNumber' in device &&
      typeof device.serialNumber === 'string' &&
      device.serialNumber === lease.serial &&
      'collections' in device &&
      isD200Interface(device)
  )
  const disposeLifecycle = bindDeckWindowLifecycle(window, {
    choose,
    onDeviceGone,
    onLock,
    onUnlock,
    onSuspend,
    onNavigation,
    onGone
  })
  window.once('closed', () => {
    stop(false)
    disposeLifecycle()
    session.setDevicePermissionHandler(null)
    ipcMain.removeHandler(CONTROL_DECK_CHANNEL.start)
    disposeCommands()
    ipcMain.removeHandler(CONTROL_DECK_CHANNEL.canNavigate)
    review.dispose()
  })
  return { permitsHid }
}

function bindDeckCommands(
  inFrame: (event: IpcMainInvokeEvent) => boolean,
  stop: () => void,
  refresh: () => void
): () => void {
  ipcMain.handle(CONTROL_DECK_CHANNEL.stop, (event) => {
    if (inFrame(event)) {
      stop()
    }
  })
  ipcMain.handle(CONTROL_DECK_CHANNEL.refresh, (event) => {
    if (inFrame(event)) {
      refresh()
    }
  })
  return () => {
    ipcMain.removeHandler(CONTROL_DECK_CHANNEL.stop)
    ipcMain.removeHandler(CONTROL_DECK_CHANNEL.refresh)
  }
}

function bindDeckWindowLifecycle(
  window: BrowserWindow,
  handlers: {
    choose: (
      event: Electron.Event,
      details: SelectHidDeviceDetails,
      callback: (id?: string | null) => void
    ) => void
    onDeviceGone: (event: Electron.Event, details: Electron.HidDeviceRemovedDetails) => void
    onLock: () => void
    onUnlock: () => void
    onSuspend: () => void
    onNavigation: (details: { isMainFrame: boolean; isSameDocument: boolean }) => void
    onGone: () => void
  }
): () => void {
  const contents = window.webContents
  const session = contents.session
  const { choose, onDeviceGone, onLock, onUnlock, onSuspend, onNavigation, onGone } = handlers
  session.on('select-hid-device', choose)
  session.on('hid-device-removed', onDeviceGone)
  powerMonitor.on('lock-screen', onLock)
  powerMonitor.on('unlock-screen', onUnlock)
  powerMonitor.on('suspend', onSuspend)
  contents.on('did-start-navigation', onNavigation)
  contents.on('render-process-gone', onGone)
  return () => {
    if (!contents.isDestroyed()) {
      contents.off('did-start-navigation', onNavigation)
      contents.off('render-process-gone', onGone)
    }
    session.off('select-hid-device', choose)
    session.off('hid-device-removed', onDeviceGone)
    powerMonitor.off('lock-screen', onLock)
    powerMonitor.off('unlock-screen', onUnlock)
    powerMonitor.off('suspend', onSuspend)
  }
}
