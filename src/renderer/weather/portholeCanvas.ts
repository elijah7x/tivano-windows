// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// Puts a PortholeWeatherView on a canvas: the part NSWindow and the Core
// Animation render server play on macOS.

import { CACurrentMediaTime, CARenderer, type CALayer, type LayerSnapshot } from "./coreAnimation";
import { observeAppearance, observeCanvasSize } from "./canvasDisplay";
import { PortholeLayout, PortholeWeatherView, type PortholeHost } from "./portholeWeatherView";

export class PortholeCanvas implements PortholeHost {
  readonly view = new PortholeWeatherView({ width: 260, height: PortholeLayout.height });

  private readonly renderer: CARenderer;
  private readonly stopObserving: Array<() => void>;
  private scale = 1;
  private hasSize = false;
  private frame = 0;
  private lastDraw = -Infinity;
  /** Frames per second the running animations ask for; 0 while the scene is still. */
  private frameRate = 0;
  private needsDisplay = true;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new CARenderer(canvas);
    this.view.setHost(this);
    const redraw = (): void => this.setNeedsDisplay();
    // Chromium drops canvas contents when the GPU process restarts, as after a driver reset.
    canvas.addEventListener("contextrestored", redraw);
    this.stopObserving = [
      observeAppearance((appearance) => this.view.setEffectiveAppearance(appearance)),
      observeCanvasSize(canvas, (size, scale) => {
        this.scale = scale;
        this.hasSize = size.width > 0 && size.height > 0;
        this.view.setFrameSize(size);
        this.draw(CACurrentMediaTime());
      }),
      () => canvas.removeEventListener("contextrestored", redraw),
    ];
    this.view.setWindow(true);
  }

  snapshot(layer: CALayer): LayerSnapshot | null {
    if (!this.hasSize) return null;
    return this.renderer.snapshot(this.view.layer, layer, CACurrentMediaTime(), this.scale);
  }

  setNeedsDisplay(): void {
    this.needsDisplay = true;
    this.schedule();
  }

  /** `dismantleNSView`, then the view leaving its window and being released. */
  dismantle(): void {
    for (const stop of this.stopObserving) stop();
    this.view.apply(this.view.currentWeather, false);
    this.view.setWindow(false);
    this.view.dispose();
    if (this.frame !== 0) cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  private schedule(): void {
    if (this.frame === 0) this.frame = requestAnimationFrame(this.tick);
  }

  private readonly tick = (): void => {
    this.frame = 0;
    const now = CACurrentMediaTime();
    // Half a 60 Hz frame of slack, so a 30 fps scene lands on every other refresh.
    const due = this.frameRate > 0 && now - this.lastDraw >= 1 / this.frameRate - 0.008;
    if (this.needsDisplay || due) this.draw(now);
    if (this.frameRate > 0) this.schedule();
  };

  private draw(now: number): void {
    if (!this.hasSize) {
      this.frameRate = 0;
      return;
    }
    this.needsDisplay = false;
    this.lastDraw = now;
    const wasMoving = this.frameRate > 0;
    this.frameRate = this.view.layer.preferredFrameRate(now);
    this.renderer.render(this.view.layer, now, this.scale);
    this.canvas.dataset.sky = this.view.currentSkyPeriod;
    if (this.frameRate > 0 && !wasMoving) this.schedule();
  }
}
