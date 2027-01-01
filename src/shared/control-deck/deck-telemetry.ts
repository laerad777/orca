import { z } from 'zod'
import { lazyZodSchema } from '#shared/schema/lazy-zod-schema'
import { DECK_COUNT_METRICS, DECK_STATUS_METRICS } from './control-deck-contract'

export const DECK_TELEMETRY_SUBSCRIBE = 'diagnostics.deckTelemetrySubscribe'
export const DECK_MAX_CLOCK_SKEW = 5_000
const MAX_VALIDITY = 900_000
const instant = lazyZodSchema(() => z.int().positive())
const count = lazyZodSchema(() => z.int().min(0).max(999_999_999))
const status = lazyZodSchema(() => z.enum(['online', 'offline', 'attention']))
const countKey = lazyZodSchema(() => z.enum(DECK_COUNT_METRICS))
const statusKey = lazyZodSchema(() => z.enum(DECK_STATUS_METRICS))

function observation<T extends z.ZodType>(value: T) {
  return z
    .strictObject({ observedAt: instant, expiresAt: instant, value })
    .refine(
      ({ observedAt, expiresAt }) =>
        expiresAt > observedAt && expiresAt - observedAt <= MAX_VALIDITY
    )
}

const readingsFields = () => ({
  counts: z.partialRecord(countKey, observation(count)),
  statuses: z.partialRecord(statusKey, observation(status))
})
const readings = lazyZodSchema(() => z.strictObject(readingsFields()))
export type DeckReadings = z.infer<typeof readings>
export type DeckObservation<T> = { observedAt: number; expiresAt: number; value: T }

const legacy = lazyZodSchema(() =>
  z
    .strictObject({
      observedAt: instant,
      expiresAt: instant,
      counts: z.partialRecord(countKey, count),
      statuses: z.partialRecord(statusKey, status)
    })
    .refine(
      ({ observedAt, expiresAt }) => expiresAt > observedAt && expiresAt - observedAt <= 300_000
    )
)
const versioned = lazyZodSchema(() =>
  z.strictObject({ version: z.literal(2), revision: instant, ...readingsFields() })
)
const producer = lazyZodSchema(() => z.union([versioned, legacy]))
export type DeckPublication = { version: 1 | 2; revision: number; readings: DeckReadings }

export function parseDeckPublication(raw: unknown, now: number): DeckPublication | null {
  const parsed = producer.safeParse(raw)
  if (!parsed.success) {
    return null
  }
  const data = parsed.data
  const latest = now + DECK_MAX_CLOCK_SKEW
  if ('version' in data) {
    if (
      [...Object.values(data.counts), ...Object.values(data.statuses)].some(
        ({ observedAt }) => observedAt > latest
      )
    ) {
      return null
    }
    return {
      version: 2,
      revision: data.revision,
      readings: { counts: data.counts, statuses: data.statuses }
    }
  }
  const { observedAt, expiresAt } = data
  if (observedAt > latest || expiresAt <= now) {
    return null
  }
  const stamp = <T>(value: T): DeckObservation<T> => ({ value, observedAt, expiresAt })
  return {
    version: 1,
    revision: observedAt,
    readings: {
      counts: Object.fromEntries(
        Object.entries(data.counts).map(([key, value]) => [key, stamp(value)])
      ),
      statuses: Object.fromEntries(
        Object.entries(data.statuses).map(([key, value]) => [key, stamp(value)])
      )
    }
  }
}

export const deckTelemetryEvent = lazyZodSchema(() =>
  z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('readings'), revision: instant, data: readings.nullable() }),
    // The source is locked or asleep; the same stream continues with new readings after unlock.
    z.strictObject({ type: z.literal('paused'), revision: instant }),
    z.strictObject({ type: z.literal('end') })
  ])
)
export type DeckTelemetryEvent = z.infer<typeof deckTelemetryEvent>

export function currentDeckValue<T>(
  reading: DeckObservation<T> | undefined,
  now: number
): T | undefined {
  return reading && reading.observedAt <= now && now < reading.expiresAt ? reading.value : undefined
}

export function nextDeckReadingsChange(readings: DeckReadings | null, now: number): number {
  let next = Infinity
  if (readings) {
    for (const { observedAt, expiresAt } of [
      ...Object.values(readings.counts),
      ...Object.values(readings.statuses)
    ]) {
      if (observedAt > now) {
        next = Math.min(next, observedAt)
      } else if (expiresAt > now) {
        next = Math.min(next, expiresAt)
      }
    }
  }
  return next
}
