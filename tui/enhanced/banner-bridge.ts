import { generateBannerAsciiSync, renderGlitterBannerFrame } from "../wakeup.ts";

export interface BannerRenderOptions {
  align: "left" | "center";
  glitter: boolean;
  viewportCols: number;
}

/**
 * Wraps Astra's existing glittering-stars banner from `tui/wakeup.ts` cleanly
 * with subtle 450ms shimmer updates that auto-stop immediately upon collapse/unmount.
 */
export class BannerBridge {
  private readonly ascii: string;
  private startMs = Date.now();
  private timer: ReturnType<typeof setInterval> | null = null;
  private active = false;

  constructor() {
    this.ascii = generateBannerAsciiSync();
  }

  startGlitter(glitter: boolean, onTick: () => void): void {
    this.stop();
    this.startMs = Date.now();
    this.active = true;
    if (!glitter) return;

    this.timer = setInterval(() => {
      if (!this.active) return;
      onTick();
    }, 450);
    this.timer.unref?.();
  }

  stop(): void {
    this.active = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  renderLines(options: BannerRenderOptions): string[] {
    const elapsedSec = (Date.now() - this.startMs) / 1000;
    const phase = options.glitter ? 0.65 + 0.35 * Math.cos(elapsedSec * 1.6) : 1;
    return renderGlitterBannerFrame(this.ascii, phase, elapsedSec, {
      align: options.align,
      viewportCols: options.viewportCols,
    });
  }
}
