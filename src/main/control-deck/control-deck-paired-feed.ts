import { listEnvironments } from '#shared/remote-runtime/host-store/runtime-environment-store'
import { getPreferredPairedRuntimeConnection } from '#shared/remote-runtime/host-catalog/runtime-environments'
import { subscribeRemoteRuntimeTransport } from '#shared/remote-runtime/requests/remote-runtime-subscription-transport'
import {
  DECK_MAX_CLOCK_SKEW,
  DECK_TELEMETRY_SUBSCRIBE,
  deckTelemetryEvent,
  type DeckReadings
} from '#shared/control-deck/deck-telemetry'
import { getRuntimeEnvironmentRegistryRoot } from '../runtime/environments/catalog/runtime-environment-registry-root'
import {
  getRuntimeEnvironmentTransportGeneration,
  onRuntimeEnvironmentTransportGenerationRetired
} from '../runtime/environments/connections/runtime-environment-transport-generation'
import { isRuntimeEnvironmentManuallyDisconnected } from '../runtime/environments/connectivity/runtime-environment-manual-disconnect'
import { openRelayHostLink } from '../runtime/environments/connections/runtime-environment-relay-host-link'
import { ELECTRON_REMOTE_RUNTIME_CLIENT_CAPABILITIES } from '#shared/remote-runtime/protocol/electron-remote-runtime-client-capabilities'

export function watchPairedDeckTelemetry(
  environmentId: string,
  publish: (state: 'paired' | 'paused' | 'unavailable', data: DeckReadings | null) => void,
  registryRoot = getRuntimeEnvironmentRegistryRoot()
): () => void {
  const life = new AbortController()
  const generation = getRuntimeEnvironmentTransportGeneration(environmentId)
  let revision = 0
  let origin: string | undefined
  let startup: ReturnType<typeof setTimeout> | undefined
  const current = (): boolean =>
    !life.signal.aborted &&
    getRuntimeEnvironmentTransportGeneration(environmentId) === generation &&
    !isRuntimeEnvironmentManuallyDisconnected(environmentId)
  const close = (): void => {
    life.abort()
    clearTimeout(startup)
    stopRetirement()
  }
  const unavailable = (): void => {
    if (!life.signal.aborted) {
      close()
      publish('unavailable', null)
    }
  }
  const stopRetirement = onRuntimeEnvironmentTransportGenerationRetired((id) => {
    if (id === environmentId) {
      unavailable()
    }
  })
  startup = setTimeout(unavailable, 15_000)
  void (async () => {
    // Resolve a saved ID only, never a display name, delegated/share view or arbitrary endpoint.
    const environment = (await listEnvironments(registryRoot)).find(
      ({ id }) => id === environmentId
    )
    if (!environment || !current()) {
      unavailable()
      return
    }
    if (!environment.endpoints.some(({ id }) => id === environment.preferredEndpointId)) {
      unavailable()
      return
    }
    const connection = getPreferredPairedRuntimeConnection(environment)
    openRelayHostLink(environmentId, connection)
    const stream = await subscribeRemoteRuntimeTransport(
      connection,
      DECK_TELEMETRY_SUBSCRIBE,
      {},
      15_000,
      {
        onResponse(response) {
          if (!current() || !response.ok) {
            unavailable()
            return
          }
          const runtimeId = response._meta?.runtimeId
          const event = deckTelemetryEvent.safeParse(response.result)
          if (
            !runtimeId ||
            (origin && runtimeId !== origin) ||
            !event.success ||
            event.data.type === 'end'
          ) {
            unavailable()
            return
          }
          origin = runtimeId
          const next = event.data
          if (next.revision <= revision) {
            return
          }
          if (next.type === 'paused') {
            revision = next.revision
            // Only an admitted source can pause; its first reading may have to wait for unlock.
            clearTimeout(startup)
            publish('paused', null)
            return
          }
          const limit = Date.now() + DECK_MAX_CLOCK_SKEW
          if (
            next.data &&
            [...Object.values(next.data.counts), ...Object.values(next.data.statuses)].some(
              ({ observedAt }) => observedAt > limit
            )
          ) {
            unavailable()
            return
          }
          revision = next.revision
          clearTimeout(startup)
          publish('paired', next.data)
        },
        onClose: unavailable,
        onError: unavailable
      },
      {
        signal: life.signal,
        idlePassive: true,
        clientCapabilities: ELECTRON_REMOTE_RUNTIME_CLIENT_CAPABILITIES
      }
    )
    if (!current()) {
      stream.close()
      unavailable()
    }
  })().catch(unavailable)
  return close
}
