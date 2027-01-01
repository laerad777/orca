import type {
  DeckObservation,
  DeckReadings,
  DeckTelemetryEvent
} from '#shared/control-deck/deck-telemetry'
import type { OrcaRuntimeService } from '../orca-runtime'
import { admitDeckFeed } from './control-deck-admission'
import { DeckPublicationOrder, watchDeckTelemetry } from './control-deck-telemetry-feed'
import { watchDeckWorkerCount } from './control-deck-native-readings'

type DeckSourceProfile =
  | {
      kind: 'desktop'
      directory: () => string | null
      /** The lock, suspend or screen saver state its events report. */
      isLocked: () => boolean
      /** What the OS says now; it can lag its own unlock event. */
      isScreenOpen: () => boolean
      /** Each call is only a reason to check again, never proof that the screen is open. */
      onLockChange: (listener: () => void) => () => void
    }
  | { kind: 'headless'; directory: () => string | null }
type Sharing = { kind: 'sharing'; stop: () => void }
type SourceState = Sharing | { kind: 'pending' | 'paused' | 'ended' }

const profiles = new WeakMap<OrcaRuntimeService, DeckSourceProfile>()
const readers = new WeakMap<OrcaRuntimeService, Set<string>>()

export function setDeckSourceProfile(
  runtime: OrcaRuntimeService,
  profile: DeckSourceProfile
): void {
  profiles.set(runtime, profile)
}

export function deckReadingsWithWorkers(
  file: DeckReadings | null,
  activeWorkers: DeckObservation<number> | null
): DeckReadings | null {
  return activeWorkers
    ? { counts: { ...file?.counts, activeWorkers }, statuses: file?.statuses ?? {} }
    : file
}

/**
 * Shares readings for one admitted session. A closed screen pauses it and an open one starts new
 * readers; every other loss of permission ends it. A session that was not sharing before a lock never
 * starts after.
 */
export async function subscribeDeckSource(
  runtime: OrcaRuntimeService,
  deviceId: string,
  signal: AbortSignal,
  emit: (event: DeckTelemetryEvent) => void
): Promise<void> {
  const profile = profiles.get(runtime)
  const directory = profile?.directory()
  const desktop = profile?.kind === 'desktop' ? profile : undefined
  const isOpen = (): boolean => !desktop || (!desktop.isLocked() && desktop.isScreenOpen())
  if (!profile || !directory || signal.aborted || !isOpen()) {
    emit({ type: 'end' })
    return
  }
  let active = readers.get(runtime)
  if (!active) {
    active = new Set()
    readers.set(runtime, active)
  }
  if (active.has(deviceId) || active.size >= 8) {
    emit({ type: 'end' })
    return
  }
  active.add(deviceId)
  const finished = Promise.withResolvers<void>()
  const order = new DeckPublicationOrder()
  let revision = 0
  let state: SourceState = { kind: 'pending' }
  const end = (): void => {
    const previous = state
    if (previous.kind === 'ended') {
      return
    }
    state = { kind: 'ended' }
    admission.close()
    if (previous.kind === 'sharing') {
      previous.stop()
    }
    finished.resolve()
  }
  const recheckScreen = (): void => {
    try {
      if (desktop?.isLocked()) {
        pause()
      } else if (state.kind === 'paused') {
        // The OS state can lag this signal, so resume reads it only after the config check.
        admission.release(resume)
      } else if (!isOpen()) {
        pause()
      }
    } catch {
      // One broken source must not stop lock delivery to other sessions.
      end()
    }
  }
  const admission = admitDeckFeed(
    directory,
    (config) =>
      profile.directory() === directory && !!config.telemetryShareWith?.includes(deviceId),
    end,
    // A paused session has no readers, so the producer's next write also prompts a check.
    recheckScreen
  )
  const pause = (): void => {
    admission.withhold()
    const previous = state
    if (previous.kind === 'pending') {
      end()
    } else if (previous.kind === 'sharing') {
      state = { kind: 'paused' }
      previous.stop()
      emit({ type: 'paused', revision: ++revision })
    }
  }
  const startReaders = (): void => {
    const readerLife = new AbortController()
    let stopFile: (() => void) | undefined
    let stopWorkers: (() => void) | undefined
    const generation: Sharing = {
      kind: 'sharing',
      stop: () => {
        readerLife.abort()
        stopFile?.()
        stopWorkers?.()
      }
    }
    state = generation
    const canRead = (): boolean => {
      if (state !== generation) {
        return false
      }
      try {
        const open = isOpen()
        if (state === generation) {
          if (open) {
            return true
          }
          pause()
        }
      } catch {
        end()
      }
      return false
    }
    let telemetry: DeckReadings | null = null
    let workers: DeckObservation<number> | null = null
    const publish = (): void => {
      if (state === generation) {
        admission.release(() => {
          if (canRead()) {
            emit({
              type: 'readings',
              revision: ++revision,
              data: deckReadingsWithWorkers(telemetry, workers)
            })
          }
        })
      }
    }
    const feed = watchDeckTelemetry(
      directory,
      (data) => {
        telemetry = data
        publish()
      },
      order,
      desktop && canRead
    )
    stopFile = feed.close
    // Setup itself can discover a lock before handing its cleanup back to the source.
    if (readerLife.signal.aborted) {
      stopFile()
      return
    }
    stopWorkers = watchDeckWorkerCount(
      runtime,
      readerLife.signal,
      (data) => {
        workers = data
        publish()
      },
      !desktop,
      desktop && canRead
    )
    if (readerLife.signal.aborted) {
      stopWorkers()
    }
  }
  const resume = (): void => {
    const previous = state
    if (previous.kind === 'pending' || previous.kind === 'paused') {
      const open = isOpen()
      if (state === previous) {
        if (open) {
          startReaders()
        } else {
          pause()
        }
      }
    }
  }
  let stopLockChanges: (() => void) | undefined
  signal.addEventListener('abort', end, { once: true })
  try {
    stopLockChanges = desktop?.onLockChange(recheckScreen)
    if (signal.aborted) {
      end()
    } else {
      admission.release(resume)
    }
    await finished.promise
  } finally {
    end()
    stopLockChanges?.()
    active.delete(deviceId)
    signal.removeEventListener('abort', end)
    if (!signal.aborted) {
      emit({ type: 'end' })
    }
  }
}
