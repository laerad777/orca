import type { DeckReadings } from './deck-telemetry'

export const CONTROL_DECK_CHANNEL = {
  start: 'controlDeck:start',
  stop: 'controlDeck:stop',
  refresh: 'controlDeck:refresh',
  canNavigate: 'controlDeck:canNavigate',
  data: 'controlDeck:data',
  removed: 'controlDeck:removed',
  reviewStart: 'controlDeck:reviewStart',
  reviewPress: 'controlDeck:reviewPress',
  reviewConsent: 'controlDeck:reviewConsent',
  reviewCancel: 'controlDeck:reviewCancel',
  reviewData: 'controlDeck:reviewData'
} as const

export const D200_USB = { vendorId: 0x2207, productId: 0x0019, usagePage: 0x0c, usage: 1 }
export const D200_KEYS = [
  '0_0',
  '1_0',
  '2_0',
  '3_0',
  '4_0',
  '0_1',
  '1_1',
  '2_1',
  '3_1',
  '4_1',
  '0_2',
  '1_2',
  '2_2'
] as const
export type DeckKey = (typeof D200_KEYS)[number]

export const DECK_COUNT_METRICS = [
  'csAttention',
  'inquiries',
  'stockExposure',
  'soldOut',
  'settlements',
  'cancellations',
  'returns',
  'priceAttention',
  'activeWorkers'
] as const
export const DECK_STATUS_METRICS = [
  'phone1',
  'phone2',
  'phone3',
  'phone4',
  'messenger',
  'fleet'
] as const
export type DeckCountMetric = (typeof DECK_COUNT_METRICS)[number]
export type DeckStatusMetric = (typeof DECK_STATUS_METRICS)[number]
export type DeckStatus = 'online' | 'offline' | 'attention'
export type DeckField =
  | DeckCountMetric
  | DeckStatusMetric
  | 'decisions'
  | 'running'
  | 'bot1'
  | 'bot2'
  | 'load'
  | 'ram'
  | 'review'
  | 'open'
  | 'overview'
  | 'check'
  | 'refresh'
  | 'motion'
export type DeckLayout = readonly [DeckField[], DeckField[], DeckField[]]
export type DeckProfile = {
  layout: DeckLayout
  botIds?: readonly [string, string?]
  telemetryFrom?: string
}
export type DeckTelemetryState = 'local' | 'connecting' | 'paired' | 'paused' | 'unavailable'
export type DeckHostSample = {
  expiresAt: number
  load: number | null
  ramPercent: number
  source: 'local' | `bot${1 | 2}`
} | null
export type DeckUpdate = {
  revision: number
  telemetry?: DeckReadings | null
  telemetryState?: DeckTelemetryState
  host?: DeckHostSample
} | null
export type DeckStart =
  | { profile: DeckProfile; initial: DeckUpdate; reviewSupported: boolean }
  | { error: 'config' }
export type DeckTile = {
  label: string
  value?: string
  action?:
    | 'review'
    | 'review-key'
    | 'review-entry'
    | 'review-page'
    | 'metrics-host'
    | 'open'
    | 'overview'
    | 'check'
    | 'refresh'
    | 'motion'
    | 'bot1'
    | 'bot2'
    | 'page'
    | 'return'
  entryIndex?: number
}
export type DeckFrame = ReadonlyMap<DeckKey, DeckTile>

export type D200Interface = {
  vendorId: number
  productId: number
  collections: readonly {
    usagePage: number
    usage: number
    inputReports?: readonly unknown[]
    outputReports?: readonly unknown[]
  }[]
}

export function isD200Interface(device: D200Interface): boolean {
  return (
    device.vendorId === D200_USB.vendorId &&
    device.productId === D200_USB.productId &&
    device.collections.some(
      (c) =>
        c.usagePage === D200_USB.usagePage &&
        c.usage === D200_USB.usage &&
        !!c.inputReports?.length &&
        !!c.outputReports?.length
    )
  )
}

export const DEFAULT_DECK_LAYOUT: DeckLayout = [
  ['decisions', 'csAttention', 'running', 'review', 'open', 'bot1', 'bot2'],
  [
    'inquiries',
    'stockExposure',
    'soldOut',
    'settlements',
    'priceAttention',
    'cancellations',
    'returns',
    'overview',
    'check'
  ],
  [
    'load',
    'ram',
    'phone1',
    'phone2',
    'phone3',
    'phone4',
    'messenger',
    'activeWorkers',
    'fleet',
    'refresh',
    'motion'
  ]
]
