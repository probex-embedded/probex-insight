// SPDX-License-Identifier: BSD-3-Clause
interface ScopeTrace {
  path: Path2D;
  color: string;
  width: number;
  clip: [number, number, number, number];
}

export type ScopeTraces = Map<string, ScopeTrace>;

// Keep just the current paths and one translucent bitmap, regardless of sample
// rate or persistence duration. Axes, cursors and labels never enter the bitmap.
export class ScopePersistence {
  private layer?: CanvasRenderingContext2D;
  private current = new Map<string, ScopeTrace>();
  private sweep = '';
  private depositedAt = -Infinity;
  private fadedAt = -Infinity;
  private drawnAt = -Infinity;

  constructor(private readonly duration: number) {}

  needsRedraw(now: number) {
    return this.drawnAt < this.depositedAt + this.duration && now - this.drawnAt >= 40;
  }

  private opacity(now: number, from: number) {
    const age = (now - from) / this.duration;
    return age >= 1 ? 0 : Math.exp(-3.5 * age);
  }

  // Only a new acquisition can turn the previous foreground into a trail.
  // Cursor motion and idle fade frames must never brighten the phosphor.
  draw(ctx: CanvasRenderingContext2D, now: number, sweep: string, width: number, height: number) {
    if (sweep !== this.sweep) {
      if (this.current.size) {
        if (!this.layer) {
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          this.layer = canvas.getContext('2d') ?? undefined;
        }
        const layer = this.layer;
        if (layer) {
          // Quantizing tiny fades to 8-bit alpha on every high-rate frame
          // leaves a permanent haze. Batch those fades into larger steps.
          if (now - this.fadedAt >= this.duration / 20) {
            layer.globalCompositeOperation = 'destination-out';
            layer.globalAlpha = 1 - this.opacity(now, this.fadedAt);
            layer.fillRect(0, 0, width, height);
            layer.globalCompositeOperation = 'source-over';
            this.fadedAt = now;
          }
          layer.globalAlpha = 0.55;
          for (const trace of this.current.values()) {
            layer.save();
            layer.beginPath();
            layer.rect(...trace.clip);
            layer.clip();
            layer.strokeStyle = trace.color;
            layer.lineWidth = trace.width;
            layer.stroke(trace.path);
            layer.restore();
          }
          this.depositedAt = now;
        }
      }
      this.sweep = sweep;
      this.current.clear();
    }
    this.drawnAt = now;
    const opacity = this.opacity(now, this.depositedAt);
    if (this.layer && opacity > 0) {
      ctx.save();
      ctx.globalAlpha = 0.65 * opacity;
      ctx.drawImage(this.layer.canvas, 0, 0, width, height);
      ctx.restore();
    }
    return this.current;
  }
}
