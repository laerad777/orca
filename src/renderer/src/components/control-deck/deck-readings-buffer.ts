import type {
  DeckHostSample,
  DeckTelemetryState,
  DeckUpdate
} from '#shared/control-deck/control-deck-contract'
import type { DeckReadings } from '#shared/control-deck/deck-telemetry'

/** IPC events can overtake the start reply; host-only frames must not eclipse telemetry. */
export class DeckReadingsBuffer {
  telemetry: DeckReadings | null = null
  telemetryState: DeckTelemetryState | null = null
  host: DeckHostSample = null
  private telemetryRevision = 0
  private hostRevision = 0

  update(update: NonNullable<DeckUpdate>): void {
    if (update.telemetry !== undefined && update.revision > this.telemetryRevision) {
      this.telemetryRevision = update.revision
      this.telemetry = update.telemetry
      this.telemetryState = update.telemetryState ?? null
    }
    if (update.host !== undefined && update.revision > this.hostRevision) {
      this.hostRevision = update.revision
      this.host = update.host
    }
  }
}
