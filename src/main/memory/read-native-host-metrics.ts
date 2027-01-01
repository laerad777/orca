import { freemem, loadavg, totalmem } from 'node:os'
import type { NativeHostMetrics } from '#shared/diagnostics/process-stats-types'

/** Cheap instantaneous host metrics: no process enumeration and no subprocess. */
export function readNativeHostMetrics(): NativeHostMetrics | null {
  const total = totalmem()
  return total > 0
    ? {
        observedAt: Date.now(),
        load: process.platform === 'win32' ? null : (loadavg()[0] ?? null),
        ramPercent: Math.min(100, Math.max(0, Math.round(100 * (1 - freemem() / total))))
      }
    : null
}
