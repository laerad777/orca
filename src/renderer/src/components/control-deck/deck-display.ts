import {
  D200_KEYS,
  type DeckFrame,
  type DeckKey,
  type DeckTile
} from '#shared/control-deck/control-deck-contract'
import type { D200Connection } from './d200-device'

export type DeckImage = (tile: DeckTile | undefined) => Uint8Array

export class DeckDisplay {
  private sent: DeckFrame | null = null
  private desired: DeckFrame | null = null
  private flushing = false

  constructor(
    private readonly device: D200Connection,
    private readonly image: DeckImage,
    private readonly failed: () => void,
    private readonly committed: () => void
  ) {}

  publish(frame: DeckFrame): void {
    this.desired = frame
    if (!this.flushing && frame !== this.sent) {
      this.flushing = true
      queueMicrotask(() => void this.flush())
    }
  }

  detach(): void {
    this.desired = null
    this.sent = null
    this.device.dispose()
  }

  isCurrent(): boolean {
    return this.desired !== null && this.desired === this.sent
  }

  key(index: number): DeckTile | undefined {
    if (!this.desired || this.desired !== this.sent) {
      return undefined
    }
    const key = D200_KEYS[index]
    return key ? this.desired.get(key) : undefined
  }

  private async flush(): Promise<void> {
    try {
      while (this.desired && this.desired !== this.sent) {
        const frame = this.desired
        const full = !this.sent
        const images = new Map<DeckKey, Uint8Array>()
        for (const key of D200_KEYS) {
          const next = frame.get(key)
          const prev = this.sent?.get(key)
          if (full || prev?.label !== next?.label || prev?.value !== next?.value) {
            images.set(key, this.image(next))
          }
        }
        if (!this.desired) {
          return
        }
        if (images.size > 0) {
          await this.device.draw(images, full)
        }
        if (!this.desired) {
          return
        }
        this.sent = frame
        this.committed()
      }
    } catch {
      if (this.desired) {
        this.detach()
        this.failed()
      }
    } finally {
      this.flushing = false
    }
  }
}

export function renderDeckTile(tile: DeckTile | undefined): Uint8Array {
  const cell = document.createElement('canvas')
  cell.width = 196
  cell.height = 196
  const ctx = cell.getContext('2d', { alpha: false })
  if (!ctx) {
    throw new Error('Cannot render D200 key')
  }
  // The key panel's scan orientation is inverted; the wide display is firmware-owned.
  ctx.translate(196, 196)
  ctx.rotate(Math.PI)
  ctx.fillStyle = tile ? '#15171b' : '#000'
  ctx.fillRect(0, 0, 196, 196)
  if (tile) {
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = 'bold 23px sans-serif'
    ctx.fillStyle = '#fafafa'
    ctx.fillText(tile.label, 98, tile.value ? 72 : 98, 176)
    if (tile.value) {
      ctx.font = '22px sans-serif'
      ctx.fillStyle = '#d2d7df'
      ctx.fillText(tile.value, 98, 122, 176)
    }
  }
  // At 196×196 this is bounded, and does not depend on idle canvas tasks in a hidden window.
  const jpeg = cell.toDataURL('image/jpeg', 0.73)
  if (!jpeg.startsWith('data:image/jpeg;base64,')) {
    throw new Error('Cannot encode D200 key')
  }
  return Uint8Array.fromBase64(jpeg.slice('data:image/jpeg;base64,'.length))
}
