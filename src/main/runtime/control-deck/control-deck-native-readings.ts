import type { DeckObservation } from '#shared/control-deck/deck-telemetry'
import { orchestrationReader } from '../orchestration/db/reader-worker/orchestration-reader-client'
import { stat } from 'node:fs/promises'
import type { OrcaRuntimeService } from '../orca-runtime'
import { onHostMemorySample } from '../../memory/host-memory-sample-tick'

/** Uses worker-list's active terminal inventory on this runtime, never federated worker rows. */
export function watchDeckWorkerCount(
  runtime: OrcaRuntimeService,
  signal: AbortSignal,
  publish: (count: DeckObservation<number> | null) => void,
  headless = false,
  canRead?: () => boolean
): () => void {
  let reading = false
  let dirty = false
  let renewal: ReturnType<typeof setTimeout> | undefined
  const allowed = (): boolean => !signal.aborted && canRead?.() !== false
  const refresh = async (): Promise<void> => {
    if (!allowed()) {
      return
    }
    if (reading) {
      dirty = true
      return
    }
    reading = true
    clearTimeout(renewal)
    try {
      const observedAt = Date.now()
      const db = runtime.parts.orchestration.openedDb
      const path = runtime.parts.orchestration.orchestrationDbPath()
      if (!allowed()) {
        return
      }
      const value = db
        ? await orchestrationReader().read(db, 'activeWorkerCount', null, signal, canRead)
        : await stat(path).then(
            () =>
              allowed()
                ? orchestrationReader().readFile(path, 'activeWorkerCount', null, signal, canRead)
                : null,
            (error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') {
                return 0
              }
              throw error
            }
          )
      if (allowed() && !dirty && value !== null) {
        publish(value <= 999_999_999 ? { value, observedAt, expiresAt: observedAt + 60_000 } : null)
      }
    } catch {
      if (allowed() && !dirty) {
        publish(null)
      }
    } finally {
      reading = false
      if (dirty && !signal.aborted) {
        dirty = false
        void refresh()
      } else if (headless && !signal.aborted) {
        // Standalone servers have no desktop memory sample tick; renew only this native reading.
        renewal = setTimeout(() => void refresh(), 30_000)
        renewal.unref()
      }
    }
  }
  const stopEvents = runtime.onClientEvent((event) => {
    if (
      event.type === 'agentOrchestrationChanged' ||
      event.type === 'orchestrationSessionWorkersChanged'
    ) {
      void refresh()
    }
  })
  const stopSample = headless ? undefined : onHostMemorySample(() => void refresh())
  void refresh()
  return () => {
    stopEvents()
    stopSample?.()
    clearTimeout(renewal)
  }
}
