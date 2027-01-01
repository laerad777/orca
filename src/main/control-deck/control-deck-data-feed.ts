import { getDesktopCoreOwner } from '#shared/backend/desktop-core-owner-switch'
import type {
  DeckHostSample,
  DeckTelemetryState,
  DeckUpdate
} from '#shared/control-deck/control-deck-contract'
import type { DeckObservation, DeckReadings } from '#shared/control-deck/deck-telemetry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { readNativeHostMetrics } from '../memory/read-native-host-metrics'
import { onHostMemorySample } from '../memory/host-memory-sample-tick'
import { admitDeckFeed } from '../runtime/control-deck/control-deck-admission'
import type { AdmittedDeckProfile } from '../runtime/control-deck/control-deck-profile'
import { watchDeckTelemetry } from '../runtime/control-deck/control-deck-telemetry-feed'
import { watchPairedDeckTelemetry } from './control-deck-paired-feed'
import { watchDeckWorkerCount } from '../runtime/control-deck/control-deck-native-readings'
import { deckReadingsWithWorkers } from '../runtime/control-deck/control-deck-source'

const MAX_HOST_AGE_MS = 60_000

function hostSample(): DeckHostSample {
  const metrics = readNativeHostMetrics()
  return metrics
    ? { ...metrics, source: 'local', expiresAt: metrics.observedAt + MAX_HOST_AGE_MS }
    : null
}

export function createDeckDataFeed(
  runtime: OrcaRuntimeService,
  send: (update: DeckUpdate) => void,
  access: {
    allowed: () => boolean
    selected: () => boolean
    revoke: () => void
  }
) {
  let revision = 0
  let stopReadings: (() => void) | undefined
  let refreshReadings: (() => void) | undefined
  let stopHostFeed: (() => void) | undefined
  const startReadings = (
    directory: string,
    { telemetryFrom: environmentId, version }: AdmittedDeckProfile
  ): void => {
    const life = new AbortController()
    let stopFeed: (() => void) | undefined
    let stopWorkers: (() => void) | undefined
    const publish = (telemetryState: DeckTelemetryState, telemetry: DeckReadings | null): void => {
      const sendNow = (): void => {
        if (life.signal.aborted) {
          return
        }
        if (!access.allowed()) {
          access.revoke()
          return
        }
        send({ revision: ++revision, telemetry, telemetryState })
      }
      if (telemetry) {
        admission.release(sendNow)
      } else {
        // Clearing values never waits for a check.
        admission.withhold()
        sendNow()
      }
    }
    const revoke = (): void => {
      publish('unavailable', null)
      stopNow()
    }
    const admission = admitDeckFeed(directory, (config) => config.version === version, revoke)
    const stopNow = (): void => {
      life.abort()
      stopFeed?.()
      stopWorkers?.()
      admission.close()
      refreshReadings = undefined
    }
    stopReadings = stopNow
    if (environmentId) {
      // Linux cannot prove an unlocked desktop session through Electron's power monitor.
      if (process.platform === 'linux') {
        revoke()
        return
      }
      refreshReadings = () => {
        if (!stopFeed && !life.signal.aborted && access.selected() && access.allowed()) {
          stopFeed = watchPairedDeckTelemetry(environmentId, publish)
        }
      }
      return
    }
    let file: DeckReadings | null = null
    let workers: DeckObservation<number> | null = null
    const feed = watchDeckTelemetry(directory, (data) => {
      file = data
      publish('local', deckReadingsWithWorkers(file, workers))
    })
    stopFeed = feed.close
    refreshReadings = feed.refresh
    if (getDesktopCoreOwner() === 'main') {
      stopWorkers = watchDeckWorkerCount(runtime, life.signal, (data) => {
        workers = data
        publish('local', deckReadingsWithWorkers(file, workers))
      })
    }
  }
  const sendHost = (): void => {
    if (access.allowed()) {
      send({ revision: ++revision, host: hostSample() })
    } else {
      access.revoke()
    }
  }
  return {
    start(directory: string, config: AdmittedDeckProfile): NonNullable<DeckUpdate> {
      const initial: NonNullable<DeckUpdate> = {
        revision: ++revision,
        telemetry: null,
        telemetryState: config.telemetryFrom ? 'connecting' : 'local',
        host: hostSample()
      }
      stopHostFeed = onHostMemorySample(sendHost)
      startReadings(directory, config)
      return initial
    },
    refresh() {
      refreshReadings?.()
      sendHost()
    },
    stop() {
      stopReadings?.()
      stopReadings = undefined
      refreshReadings = undefined
      stopHostFeed?.()
      stopHostFeed = undefined
    }
  }
}
