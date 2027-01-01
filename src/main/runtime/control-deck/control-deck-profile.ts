import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '#shared/schema/lazy-zod-schema'
import {
  DEFAULT_DECK_LAYOUT,
  DECK_COUNT_METRICS,
  DECK_STATUS_METRICS,
  type DeckProfile
} from '#shared/control-deck/control-deck-contract'

import { parseDeckPublication, type DeckPublication } from '#shared/control-deck/deck-telemetry'

export const DECK_PROFILE_FILE = 'control-deck.json'
export const DECK_TELEMETRY_FILE = 'control-deck-telemetry.json'

const profile = lazyZodSchema(() => {
  const fields = z.enum([
    ...DECK_COUNT_METRICS,
    ...DECK_STATUS_METRICS,
    'decisions',
    'running',
    'bot1',
    'bot2',
    'load',
    'ram',
    'review',
    'open',
    'overview',
    'check',
    'refresh',
    'motion'
  ])
  const page = z
    .array(fields)
    .max(11)
    .refine((entries) => new Set(entries).size === entries.length)
  const botId = z.string().min(1).max(160)
  return z.strictObject({
    layout: z.tuple([page, page, page]).optional(),
    telemetryFrom: z.uuid().optional(),
    telemetryShareWith: z
      .array(z.uuid())
      .max(8)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    botIds: z
      .union([
        z.tuple([botId]),
        z.tuple([botId, botId]).refine(([first, second]) => first !== second)
      ])
      .optional()
  })
})
async function readPrivateJson(
  directory: string,
  filename: string,
  canRead?: () => boolean
): Promise<{ data: unknown; version: string }> {
  const file = await open(
    join(directory, filename),
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  )
  try {
    if (canRead?.() === false) {
      throw new Error('Control deck reading stopped')
    }
    const stat = await file.stat({ bigint: true })
    const cap = 8192
    if (
      !stat.isFile() ||
      stat.size > cap ||
      (process.platform !== 'win32' && (stat.mode & 0o077n) !== 0n)
    ) {
      throw new Error('Invalid private control deck file')
    }
    if (canRead?.() === false) {
      throw new Error('Control deck reading stopped')
    }
    const buffer = Buffer.alloc(cap + 1)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    if (bytesRead > cap) {
      throw new Error('Control deck file too large')
    }
    const bytes = buffer.subarray(0, bytesRead)
    const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    const { dev, ino, mode, uid, mtimeNs, ctimeNs } = stat
    const digest = createHash('sha256').update(bytes).digest('hex')
    return { data, version: [dev, ino, mode, uid, mtimeNs, ctimeNs, digest].join(':') }
  } finally {
    await file.close()
  }
}

/** `version` names this exact file, so a replacement with the same text is a different one. */
export type AdmittedDeckProfile = DeckProfile & { telemetryShareWith?: string[]; version: string }

export async function readDeckProfile(directory: string): Promise<AdmittedDeckProfile> {
  try {
    const { data, version } = await readPrivateJson(directory, DECK_PROFILE_FILE)
    const settings = profile.parse(data)
    return { ...settings, layout: settings.layout ?? DEFAULT_DECK_LAYOUT, version }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { layout: DEFAULT_DECK_LAYOUT, version: 'absent' }
    }
    throw new Error('Unable to read private control deck configuration')
  }
}

export async function readDeckTelemetry(
  directory: string,
  canRead?: () => boolean
): Promise<DeckPublication | null> {
  try {
    if (canRead?.() === false) {
      return null
    }
    const { data } = await readPrivateJson(directory, DECK_TELEMETRY_FILE, canRead)
    return parseDeckPublication(data, Date.now())
  } catch {
    return null
  }
}
