import { watch, type FSWatcher } from 'node:fs'
import { basename } from 'node:path'
import {
  DECK_PROFILE_FILE,
  DECK_TELEMETRY_FILE,
  readDeckProfile,
  type AdmittedDeckProfile
} from './control-deck-profile'

export type DeckAdmission = {
  /** Sends once the config is confirmed unchanged; a newer call replaces one still waiting. */
  release: (send: () => void) => void
  /** Drops anything waiting to be sent. */
  withhold: () => void
  close: () => void
}

/**
 * Binds a feed to one exact version of the config. macOS reports a write made just before the watch
 * began, so an event only withholds data until the file is read again. Any other version ends the
 * feed for good, even if the admitted text comes back.
 */
export function admitDeckFeed(
  directory: string,
  accepts: (config: AdmittedDeckProfile) => boolean,
  ended: () => void,
  onTelemetryWrite?: () => void
): DeckAdmission {
  let closed = false
  let admitted: string | undefined
  let check = 0
  let waiting: (() => void) | undefined
  let watcher: FSWatcher | undefined
  const close = (): void => {
    closed = true
    waiting = undefined
    watcher?.close()
  }
  const end = (): void => {
    if (!closed) {
      close()
      ended()
    }
  }
  const verify = async (): Promise<void> => {
    const ticket = ++check
    const config = await readDeckProfile(directory).catch(() => null)
    if (closed) {
      return
    }
    // A superseded check may not send, but a mismatch it saw still ends the feed.
    if (!config || (admitted ??= config.version) !== config.version || !accepts(config)) {
      end()
    } else if (ticket === check) {
      const send = waiting
      waiting = undefined
      send?.()
    }
  }
  const revalidate = (): void => {
    if (!closed) {
      void verify().catch(end)
    }
  }
  try {
    watcher = watch(directory, { persistent: false }, (_event, filename) => {
      // The directory's own name is reported when it is moved or deleted.
      if (!filename || filename === DECK_PROFILE_FILE || filename === basename(directory)) {
        revalidate()
      }
      if (!closed && (!filename || filename === DECK_TELEMETRY_FILE)) {
        onTelemetryWrite?.()
      }
    })
    watcher.once('error', end)
    revalidate()
  } catch {
    queueMicrotask(end)
  }
  return {
    release(send) {
      waiting = send
      revalidate()
    },
    withhold() {
      waiting = undefined
    },
    close
  }
}
