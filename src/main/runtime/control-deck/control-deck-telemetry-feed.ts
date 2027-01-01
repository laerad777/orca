import { watch, type FSWatcher } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import type { DeckPublication, DeckReadings } from '#shared/control-deck/deck-telemetry'
import { nextDeckReadingsChange } from '#shared/control-deck/deck-telemetry'
import { DECK_TELEMETRY_FILE, readDeckTelemetry } from './control-deck-profile'

export class DeckPublicationOrder {
  private latest: DeckPublication | null = null
  private visible = false

  accept(publication: DeckPublication | null): void {
    if (!publication) {
      this.visible = false
    } else if (
      !this.latest ||
      publication.version > this.latest.version ||
      (publication.version === this.latest.version && publication.revision > this.latest.revision)
    ) {
      this.latest = publication
      this.visible = true
    }
  }

  readings(): DeckReadings | null {
    return this.visible ? (this.latest?.readings ?? null) : null
  }

  revalidate(publication: DeckPublication | null): DeckReadings | null {
    this.accept(publication)
    // A producer can leave valid observations untouched, but cannot change them at the same revision.
    return publication && isDeepStrictEqual(publication, this.latest) ? publication.readings : null
  }
}

function due<T extends { observedAt: number; expiresAt: number }>(
  entries: Record<string, T>,
  now: number
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(entries).filter(
      ([, reading]) => reading.observedAt <= now && now < reading.expiresAt
    )
  )
}

/** Watch the directory, not the inode: producers replace the private file atomically. */
export function watchDeckTelemetry(
  directory: string,
  publish: (readings: DeckReadings | null) => void,
  sourceOrder?: DeckPublicationOrder,
  canRead?: () => boolean
): { close: () => void; refresh: () => void } {
  const order = sourceOrder ?? new DeckPublicationOrder()
  let watcher: FSWatcher | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  let revision = 0
  let closed = false
  let previous: string | undefined
  const close = (): void => {
    closed = true
    watcher?.close()
    clearTimeout(timer)
    clearTimeout(debounce)
  }
  const allowed = (): boolean => !closed && canRead?.() !== false
  const refresh = (): void => {
    if (closed) {
      return
    }
    clearTimeout(timer)
    const ticket = ++revision
    void readDeckTelemetry(directory, canRead && allowed).then((publication) => {
      if (ticket !== revision || !allowed()) {
        return
      }
      if (!sourceOrder) {
        order.accept(publication)
      }
      const readings = sourceOrder ? sourceOrder.revalidate(publication) : order.readings()
      const now = Date.now()
      const next = nextDeckReadingsChange(readings, now)
      if (next < Infinity) {
        timer = setTimeout(refresh, Math.max(1, next - now))
      }
      const result = readings
        ? { counts: due(readings.counts, now), statuses: due(readings.statuses, now) }
        : null
      const key = JSON.stringify(result)
      if (key !== previous) {
        previous = key
        publish(result)
      }
    })
  }
  const unavailable = (): void => {
    if (allowed()) {
      close()
      publish(null)
    }
  }
  const feed = { close, refresh }
  if (!allowed()) {
    return feed
  }
  try {
    watcher = watch(directory, { persistent: false }, (_event, filename) => {
      if ((!filename || filename === DECK_TELEMETRY_FILE) && allowed()) {
        revision++
        clearTimeout(timer)
        debounce ??= setTimeout(() => {
          debounce = undefined
          refresh()
        }, 40)
      }
    })
    watcher.once('error', unavailable)
    refresh()
  } catch {
    queueMicrotask(() => {
      if (!closed) {
        unavailable()
      }
    })
  }
  return feed
}
