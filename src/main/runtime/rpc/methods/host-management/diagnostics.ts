import { DiagnosticsMemoryParams } from '../../../../../shared/rpc-contract/host-management/diagnostics-memory-params'
import { DeckTelemetrySubscribeParams } from '#shared/rpc-contract/host-management/deck-telemetry-params'
import { defineMethod, defineStreamingMethod } from '../../core'
import { DECK_TELEMETRY_SUBSCRIBE } from '#shared/control-deck/deck-telemetry'
import { subscribeDeckSource } from '../../../control-deck/control-deck-source'
import { toPairedMemoryReply } from '../../../../memory/memory-snapshot-paired-reply'
import type { RpcResultByMethod } from '#shared/rpc-contract/rpc-result-by-method'
import { readNativeHostMetrics } from '../../../../memory/read-native-host-metrics'

export const DIAGNOSTICS_METHODS = [
  defineStreamingMethod({
    name: DECK_TELEMETRY_SUBSCRIBE,
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'refused', teammate: 'refused' },
    params: DeckTelemetrySubscribeParams,
    handler: async (_params, ctx, emit) => {
      if (
        ctx.clientKind !== 'runtime' ||
        ctx.callerScope?.kind !== 'runtime-paired' ||
        ctx.callerScope.browser ||
        ctx.pairedDeviceParentId !== undefined ||
        ctx.caller?.kind !== 'paired-device' ||
        ctx.caller.agent ||
        ctx.plugin ||
        ctx.caller.deviceId !== ctx.pairedDeviceId ||
        !ctx.signal
      ) {
        emit({ type: 'end' })
        return
      }
      await subscribeDeckSource(ctx.runtime, ctx.caller.deviceId, ctx.signal, emit)
    }
  }),
  defineMethod({
    name: 'diagnostics.hostMetrics',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'refused', teammate: 'refused' },
    params: null,
    handler: readNativeHostMetrics
  }),
  defineMethod({
    name: 'diagnostics.memory',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'paired-desktop', teammate: 'refused' },
    params: DiagnosticsMemoryParams,
    handler: async (
      params,
      { runtime, caller }
    ): Promise<RpcResultByMethod['diagnostics.memory']> => {
      const snapshot = await runtime.parts.host.getMemorySnapshot()
      if (caller?.kind === 'local-cli' || caller?.kind === 'desktop') {
        return snapshot
      }
      // Paired machines get terminals only unless they opt in with includeAgents: true.
      return toPairedMemoryReply(snapshot, { includeAgents: params.includeAgents === true })
    }
  })
]
