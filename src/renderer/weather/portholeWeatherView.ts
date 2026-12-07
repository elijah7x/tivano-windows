// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// Line-by-line port of Tivano/UI/Common/PortholeWeatherView.swift (macOS
// v3.2.2) onto the Core Animation model in ./coreAnimation. Method order,
// layer tree, colours, keyframes and timings follow the Swift file; AppKit
// hooks map as follows:
//
// - NSView window / frame / appearance callbacks → setWindow(), setFrameSize(),
//   setEffectiveAppearance() called by the canvas host (./portholeCanvas);
// - NSColor.labelColor → black (light) / white (dark), alpha ignored as on macOS;
// - CATransaction.setDisableActions → nothing to disable: these layers have no
//   implicit animations;
// - CATransition fades capture the old rendering explicitly (host.snapshot)
//   before the model changes, which the macOS render server does implicitly;
// - wake / clock / time-zone notifications → window focus and visibility.

import {
  BLACK,
  CABasicAnimation,
  CACurrentMediaTime,
  CAFrameRateRange,
  CAGradientLayer,
  CAKeyframeAnimation,
  CALayer,
  CAMediaTimingFunction,
  CAShapeLayer,
  CATransform3DIdentity,
  CATransform3DMakeRotation,
  CATransform3DMakeScale,
  CATransform3DMakeTranslation,
  CATransition,
  CGPath,
  m41,
  pt,
  rect,
  rectMidX,
  rectMidY,
  rounded,
  scaleAffine,
  srgb,
  truncatingRemainder,
  type AnimValue,
  type Color,
  type LayerSnapshot,
  type Point,
  type Size,
  type Transform3D,
} from "./coreAnimation";
import * as Geometry from "./portholeWeatherGeometry";
import { resolveSkyPeriod, type HeroWeather, type SkyPeriod, type WeatherKind } from "../../shared/skylight";

export const PortholeLayout = {
  height: 64,
  /** Chrome.trayCornerRadius */
  cornerRadius: 12,
} as const;

export interface PortholeAppearance {
  readonly isDark: boolean;
  readonly isHighContrast: boolean;
  /** NSWorkspace.accessibilityDisplayShouldReduceMotion */
  readonly reduceMotion: boolean;
}

/** What the canvas host provides in place of NSWindow / the render server. */
export interface PortholeHost {
  /** Renders `layer` as currently presented, for a fade transition. */
  snapshot(layer: CALayer): LayerSnapshot | null;
  /** The layer tree changed; draw it (and keep drawing while animations run). */
  setNeedsDisplay(): void;
}

const IDLE: HeroWeather = { kind: "idle", count: 0 };

function sameWeather(a: HeroWeather, b: HeroWeather): boolean {
  return a.kind === b.kind && a.count === b.count;
}

function deg(value: number): number {
  return (value * Math.PI) / 180.0;
}

type SegmentTiming = "linear" | "easeIn" | "easeOut" | "easeInEaseOut";

const SegmentTiming = {
  evaluate(timing: SegmentTiming, x: number): number {
    switch (timing) {
      case "linear":
        return x;
      case "easeIn":
        return cubicBezierY(x, 0.42, 0.0, 1.0, 1.0);
      case "easeOut":
        return cubicBezierY(x, 0.0, 0.0, 0.58, 1.0);
      case "easeInEaseOut":
        return cubicBezierY(x, 0.42, 0.0, 0.58, 1.0);
    }
  },
};

function cubicBezierY(x: number, c1x: number, c1y: number, c2x: number, c2y: number): number {
  const clamped = Math.min(1.0, Math.max(0.0, x));
  let s = clamped;
  for (let i = 0; i < 5; i += 1) {
    const u = 1.0 - s;
    const bx = 3.0 * u * u * s * c1x + 3.0 * u * s * s * c2x + s * s * s - clamped;
    const dbx = 3.0 * u * u * c1x + 6.0 * u * s * (c2x - c1x) + 3.0 * s * s * (1.0 - c2x);
    if (!(Math.abs(dbx) > 1e-6)) break;
    s = Math.min(1.0, Math.max(0.0, s - bx / dbx));
  }
  const u = 1.0 - s;
  return 3.0 * u * u * s * c1y + 3.0 * u * s * s * c2y + s * s * s;
}

interface CloudPhases {
  readonly far: number;
  readonly near: number;
}

interface AccentSnapshot {
  readonly layer: CAShapeLayer;
  readonly stroke: Color | null;
  readonly fill: Color | null;
}

export class PortholeWeatherView {
  // MARK: - Public API

  /** DEBUG/captures: pins the scene clock (time-of-day sky). null = now. */
  private clockOverride: Date | null = null;

  /** Material: true for Liquid Glass, false for Texture (same transparent engraving style with slightly warmer, ×1.15 ink). */
  private isGlass = true;

  setClockOverride(value: Date | null): void {
    if (sameDate(this.clockOverride, value)) return;
    this.clockOverride = value;
    this.handleClockOverrideChange();
  }

  setIsGlass(value: boolean): void {
    if (value === this.isGlass) return;
    this.isGlass = value;
    this.refreshAppearanceAndColors(null);
    this.host?.setNeedsDisplay();
  }

  configure(weather: HeroWeather, animating: boolean, isGlass: boolean, clockOverride: Date | null): void {
    const clockChanged = !sameDate(this.clockOverride, clockOverride);
    this.clockOverride = clockOverride;
    this.isGlass = isGlass;
    if (clockChanged) {
      this.updateSkyTimer();
    }
    this.apply(weather, animating);
  }

  /** Shows `weather`. When `animating` is false every animation is removed and the scene holds a still frame of that state. */
  apply(weather: HeroWeather, animating: boolean): void {
    const newPeriod = resolveSkyPeriod(this.clockOverride ?? new Date());
    const periodChanged = newPeriod !== this.skyPeriod;
    const glassChanged = this.appliedIsGlass !== this.isGlass;
    const animationsIntact = this.hasActiveLoopAnimations;
    if (this.isCurrentlyAnimating && !animationsIntact) {
      this.isCurrentlyAnimating = false;
    }
    const wasAnimating = animationsIntact;
    const canAnimateNow = this.inWindow && this.bounds.width > 0 && this.bounds.height > 0;
    const animationStateSatisfied = animating ? !canAnimateNow || animationsIntact : !this.isCurrentlyAnimating;

    if (
      this.isConfigured &&
      sameWeather(this.weather, weather) &&
      this.requestedAnimating === animating &&
      !periodChanged &&
      !glassChanged &&
      animationStateSatisfied
    ) {
      this.updateSkyTimer();
      return;
    }

    const wasConfigured = this.isConfigured;
    const oldKind = this.weather.kind;
    const newKind = weather.kind;
    const oldIntensity = PortholeWeatherView.intensityLevel(this.weather);
    const newIntensity = PortholeWeatherView.intensityLevel(weather);
    const animatingToggled = wasConfigured && (this.requestedAnimating !== animating || wasAnimating !== animating);
    const onScreenAllowingFade = wasConfigured && canAnimateNow && !this.appearance.reduceMotion;

    this.weather = weather;
    this.requestedAnimating = animating;
    this.skyPeriod = newPeriod;
    this.updateSkyTimer();

    if (!animating) {
      if (wasAnimating) {
        const phases = this.captureCloudPhases();
        if (phases) this.pausedCloudPhases = phases;
      }
      const shouldFadePause = wasAnimating && onScreenAllowingFade;
      const pauseSnapshot = shouldFadePause ? this.snapshotLayer(this.scene) : null;
      this.stopAllAnimations();
      this.isConfigured = true;
      this.refreshAppearanceAndColors(null);
      this.applyStaticPose();
      if (shouldFadePause) {
        this.addPauseResumeFade(pauseSnapshot);
      }
      this.host?.setNeedsDisplay();
      return;
    }

    // Same animated scene & capped intensity: refresh material/appearance if needed without resetting loop phases.
    if (wasConfigured && wasAnimating && oldKind === newKind && oldIntensity === newIntensity && !periodChanged) {
      if (glassChanged) {
        this.refreshAppearanceAndColors(null);
      }
      this.host?.setNeedsDisplay();
      return;
    }

    const cloudPhases = this.captureCloudPhases();
    const shouldCrossfade = wasConfigured && wasAnimating && canAnimateNow;
    const shouldFadeResume = !wasAnimating && animatingToggled && onScreenAllowingFade;

    const now0 = CACurrentMediaTime();
    const oldTimeWashColors = shouldCrossfade
      ? (this.timeWashLayer.presentation(now0).colors ?? this.timeWashLayer.colors)
      : null;
    const fadeTargets = this.crossfadeStateLayers;
    const oldOpacities = shouldCrossfade ? fadeTargets.map((l) => l.presentation(now0).opacity) : [];
    const oldHaloTransform = shouldCrossfade
      ? this.moonlightGlow.presentation(now0).transform
      : CATransform3DIdentity;
    const wasHaloVisible = shouldCrossfade && this.moonlightGlow.presentation(now0).opacity > 0.01;
    const oldDollRotation = shouldCrossfade ? PortholeWeatherView.presentationRotationZ(this.dollSwingA) : 0;
    const oldDollSwingBPos = shouldCrossfade ? this.dollSwingB.presentation(now0).position : pt(0, 0);
    const failedDimChanged = shouldCrossfade && (oldKind === "failed") !== (newKind === "failed");
    const oldDollAccentSnapshots: AccentSnapshot[] = failedDimChanged
      ? [
          this.headOutlineLayer,
          this.ringLayer,
          this.neckGatherLayer,
          this.neckCreaseLayer,
          this.tieLayer,
          this.pleatsLayer,
        ].map((part) => {
          const p = part.presentation(now0);
          return { layer: part, stroke: p.strokeColor, fill: p.fillColor };
        })
      : [];
    const stateFadeTargets: CALayer[] = [
      this.dollFabricGroup,
      this.dollStringLayer,
      this.pleatClipLayer,
      this.headCrescentLayer,
      this.eyesLayer,
      this.telegraphWireLayer,
      this.birdsGroup,
    ];
    const stateFadeSnapshots =
      shouldCrossfade && oldKind !== newKind ? stateFadeTargets.map((t) => this.snapshotLayer(t)) : [];
    const resumeSnapshot = shouldFadeResume ? this.snapshotLayer(this.scene) : null;

    this.stopAllAnimations();
    this.isConfigured = true;

    const now = CACurrentMediaTime();
    if (this.loopEpoch === 0 || !wasAnimating) {
      this.loopEpoch = now;
    }

    this.refreshAppearanceAndColors(null);
    this.applyStaticPose();
    if (wasHaloVisible && this.moonlightGlow.opacity === 0) {
      this.moonlightGlow.transform = oldHaloTransform;
    }
    this.installAnimations(cloudPhases);

    if (shouldCrossfade) {
      const duration = 0.6;
      const newTimeWashColors = this.timeWashLayer.colors;
      if (oldTimeWashColors && newTimeWashColors) {
        this.addCrossfade(this.timeWashLayer, "colors", oldTimeWashColors, newTimeWashColors, duration);
      }
      fadeTargets.forEach((target, i) => {
        const oldOpacity = oldOpacities[i]!;
        if (Math.abs(oldOpacity - target.opacity) > 0.01) {
          this.addCrossfade(target, "opacity", oldOpacity, target.opacity, duration);
        }
      });
      if (oldKind !== newKind) {
        const elapsed = Math.max(0, now - this.loopEpoch);
        const newDollRotation = PortholeWeatherView.baseDollSwingARotation(newKind, elapsed);
        const deltaRotation = oldDollRotation - newDollRotation;
        if (Math.abs(deltaRotation) > 0.0005) {
          this.addAdditiveTransition(this.dollSwingA, "transform.rotation.z", "crossfade-rotation", deltaRotation, duration);
        }

        const newDollSwingBY = PortholeWeatherView.baseDollSwingBY(newKind, elapsed);
        const deltaY = oldDollSwingBPos.y - newDollSwingBY;
        if (Math.abs(deltaY) > 0.005) {
          this.addAdditiveTransition(this.dollSwingB, "position.y", "crossfade-positionY", deltaY, duration);
        }
        const deltaX = oldDollSwingBPos.x;
        if (Math.abs(deltaX) > 0.005) {
          this.addAdditiveTransition(this.dollSwingB, "position.x", "crossfade-positionX", deltaX, duration);
        }

        stateFadeTargets.forEach((target, i) => {
          const transition = new CATransition();
          transition.type = "fade";
          transition.duration = duration;
          transition.timingFunction = CAMediaTimingFunction.named("easeInEaseOut");
          transition.isRemovedOnCompletion = true;
          transition.snapshot = stateFadeSnapshots[i] ?? null;
          target.add(transition, "stateFade");
        });

        for (const snapshot of oldDollAccentSnapshots) {
          const newStroke = snapshot.layer.strokeColor;
          if (snapshot.stroke && newStroke) {
            this.addCrossfade(snapshot.layer, "strokeColor", snapshot.stroke, newStroke, duration);
          }
          const newFill = snapshot.layer.fillColor;
          if (snapshot.fill && newFill) {
            this.addCrossfade(snapshot.layer, "fillColor", snapshot.fill, newFill, duration);
          }
        }
      }
    } else if (shouldFadeResume) {
      this.addPauseResumeFade(resumeSnapshot);
    }
    this.host?.setNeedsDisplay();
  }

  // MARK: - Stored State

  get currentWeather(): HeroWeather {
    return this.weather;
  }

  get currentSkyPeriod(): SkyPeriod {
    return this.skyPeriod;
  }

  private weather: HeroWeather = IDLE;
  private requestedAnimating = false;
  private isCurrentlyAnimating = false;
  private isConfigured = false;
  private appliedIsGlass: boolean | null = null;
  private skyPeriod: SkyPeriod = "day";
  private skyTimer: ReturnType<typeof setInterval> | null = null;
  private isObservingSystemTime = false;
  private loopEpoch = 0;
  private pausedCloudPhases: CloudPhases | null = null;
  private lastLayoutSize: Size | null = null;

  // AppKit state the host feeds in.
  private host: PortholeHost | null = null;
  private inWindow = false;
  private bounds: Size = { width: 0, height: 0 };
  private appearance: PortholeAppearance = { isDark: false, isHighContrast: false, reduceMotion: false };

  // MARK: - Layer Tree (Built Once)

  /** The NSView's backing layer. */
  readonly layer = new CALayer();
  private readonly scene = new CALayer();
  private readonly sceneMaskContainer = new CALayer();
  private readonly horizontalMaskLayer = new CAGradientLayer();
  private readonly verticalMaskLayer = new CAGradientLayer();

  // Faint feathered atmospheric washes (never full-rect fills)
  private readonly timeWashLayer = new CAGradientLayer();
  private readonly breezeWashLayer = new CAGradientLayer();
  private readonly rainWashLayer = new CAGradientLayer();

  // Night sky line art & full-moon glow (.done at night)
  private readonly celestialNightGroup = new CALayer();
  private readonly moonlightGlow = new CAGradientLayer();
  private readonly starsGroup = new CALayer();
  private starLayers: CAShapeLayer[] = [];
  private readonly moonLayer = new CAShapeLayer();
  private readonly fullMoonLayer = new CAShapeLayer();
  private readonly fullMoonMarksLayer = new CAShapeLayer();

  // Sunlight (.done): warm radial glow + engraved sun + fine warm ray strokes
  private readonly sunGroup = new CALayer();
  private readonly sunGlowLayer = new CAGradientLayer();
  private readonly sunDiscLayer = new CAShapeLayer();
  private readonly sunTicksLayer = new CAShapeLayer();
  private sunRayContainers: CALayer[] = [];
  private sunRayStrokeLayers: CAShapeLayer[] = [];
  private sunRayFadeMasks: CAGradientLayer[] = [];

  // Drifting line-art clouds
  private readonly cloudFarLayer = new CAShapeLayer();
  private readonly cloudNearGroup = new CALayer();
  private readonly cloudNearBodyLayer = new CAShapeLayer();
  private readonly cloudNearCreaseLayer = new CAShapeLayer();

  // Far hills hairline ridge + sparse diagonal hatching (occluded behind foreground cottage)
  private readonly farHillsGroup = new CALayer();
  private readonly farHillsOcclusionMask = new CAShapeLayer();
  private readonly farHillsHatchGroup = new CALayer();
  private readonly farHillsClipLayer = new CAShapeLayer();
  private readonly farHillsHatchLayer = new CAShapeLayer();
  private readonly farHillsStrokeLayer = new CAShapeLayer();

  // Far parallax rain plane (.failed)
  private readonly rainFarGroup = new CALayer();
  private rainFarLayers: CAShapeLayer[] = [];

  // Breeze (.awaiting): fine wind streaks + botanical line-art leaves
  private readonly breezeGroup = new CALayer();
  private windStreakLayers: CAShapeLayer[] = [];
  private windLeafLayers: CAShapeLayer[] = [];

  // Horizon ruler, roofline, chimney smoke, night window dot, poles, wires & perched birds
  private readonly horizonGroup = new CALayer();
  private readonly horizonLayer = new CAShapeLayer();
  private readonly horizonTicksLayer = new CAShapeLayer();
  private readonly horizonTicksMaskLayer = new CAGradientLayer();
  private readonly smokeGroup = new CALayer();
  private smokeLayers: CAShapeLayer[] = [];
  private readonly rooftopLayer = new CAShapeLayer();
  private readonly rooftopDetailLayer = new CAShapeLayer();
  private readonly litWindowContainer = new CALayer();
  private readonly litWindowFlickerLayer = new CALayer();
  private readonly litWindowGlowLayer = new CAGradientLayer();
  private readonly litWindowLayer = new CAShapeLayer();
  private readonly telegraphPoleLayer = new CAShapeLayer();
  private readonly telegraphWireLayer = new CAShapeLayer();
  private readonly birdsGroup = new CALayer();
  private readonly birdLeftLayer = new CAShapeLayer();
  private readonly birdRightLayer = new CAShapeLayer();

  // Near rain plane, sliding droplets & horizon ripples (.failed)
  private readonly rainNearGroup = new CALayer();
  private rainNearLayers: CAShapeLayer[] = [];
  private readonly dropletsGroup = new CALayer();
  private dropletLayers: CAShapeLayer[] = [];
  private readonly ripplesGroup = new CALayer();
  private rippleLayers: CAShapeLayer[] = [];

  // Hanging weather doll (Teru-teru-bozu)
  private readonly dollRoot = new CALayer();
  private readonly dollSwingA = new CALayer();
  private readonly dollSwingB = new CALayer();
  private readonly dollLift = new CALayer();
  private readonly dollStringLayer = new CAShapeLayer();
  private readonly dollFabricGroup = new CALayer();
  private clothLayers: CAShapeLayer[] = [];
  private readonly pleatGroup = new CALayer();
  private readonly pleatsLayer = new CAShapeLayer();
  private readonly pleatClipLayer = new CAShapeLayer();
  private readonly pleatFadeLayer = new CAGradientLayer();
  private readonly headOutlineLayer = new CAShapeLayer();
  private readonly headCrescentLayer = new CAShapeLayer();
  private readonly headClipLayer = new CAShapeLayer();
  private readonly eyesLayer = new CAShapeLayer();
  private readonly ringLayer = new CAShapeLayer();
  private readonly neckGatherLayer = new CAShapeLayer();
  private readonly neckCreaseLayer = new CAShapeLayer();
  private readonly tieLayer = new CAShapeLayer();

  private get crossfadeStateLayers(): CALayer[] {
    return [
      this.timeWashLayer,
      this.breezeWashLayer,
      this.rainWashLayer,
      this.moonlightGlow,
      this.starsGroup,
      this.moonLayer,
      this.fullMoonLayer,
      this.fullMoonMarksLayer,
      this.sunGroup,
      this.breezeGroup,
      this.rainFarGroup,
      this.rainNearGroup,
      this.dropletsGroup,
      this.ripplesGroup,
      this.litWindowContainer,
      this.smokeGroup,
      this.birdsGroup,
    ];
  }

  // MARK: - View Lifecycle & Non-Interactivity

  constructor(frame: Size = { width: 260, height: PortholeLayout.height }) {
    const root = this.layer;
    root.backgroundColor = null;
    root.masksToBounds = true;
    root.cornerRadius = PortholeLayout.cornerRadius;
    root.addSublayer(this.scene);

    this.skyPeriod = resolveSkyPeriod(new Date());
    this.buildLayerTree();
    this.setBounds(frame);
    this.layoutSceneIfNeeded();
    this.refreshAppearanceAndColors(null);
    this.applyStaticPose();
  }

  /** `deinit`. */
  dispose(): void {
    this.stopSkyTimer();
    this.stopSystemTimeObservers();
    this.host = null;
  }

  setHost(host: PortholeHost | null): void {
    this.host = host;
  }

  /** `setFrameSize(_:)` / `layout()`. */
  setFrameSize(newSize: Size): void {
    this.setBounds(newSize);
    this.layoutSceneIfNeeded();
    this.host?.setNeedsDisplay();
  }

  private setBounds(size: Size): void {
    this.bounds = { width: size.width, height: size.height };
    this.layer.bounds = rect(0, 0, size.width, size.height);
    this.layer.position = pt(size.width / 2, size.height / 2);
  }

  /** `viewDidMoveToWindow()`: `attached` is `window != nil`. */
  setWindow(attached: boolean): void {
    this.inWindow = attached;
    if (!attached) {
      if (this.isCurrentlyAnimating) {
        const phases = this.captureCloudPhases();
        if (phases) this.pausedCloudPhases = phases;
      }
      this.stopSkyTimer();
      this.stopSystemTimeObservers();
      this.stopAllAnimations();
      this.applyStaticPose();
    } else {
      this.startSystemTimeObservers();
      this.updateSkyTimer();
      this.layoutSceneIfNeeded();

      const updatedPeriod = resolveSkyPeriod(this.clockOverride ?? new Date());
      const periodChanged = updatedPeriod !== this.skyPeriod;
      if (periodChanged) {
        this.skyPeriod = updatedPeriod;
        this.refreshAppearanceAndColors(null);
      }

      const animationsIntact = this.hasActiveLoopAnimations;
      if (this.isCurrentlyAnimating && !animationsIntact) {
        this.isCurrentlyAnimating = false;
      }

      if (this.requestedAnimating) {
        if (!animationsIntact || periodChanged) {
          const cloudPhases = this.captureCloudPhases();
          this.stopAllAnimations();
          this.loopEpoch = CACurrentMediaTime();
          this.applyStaticPose();
          this.installAnimations(cloudPhases);
        }
      } else {
        if (this.isCurrentlyAnimating) {
          this.stopAllAnimations();
        }
        if (periodChanged) {
          this.applyStaticPose();
        }
      }
    }
    this.host?.setNeedsDisplay();
  }

  /** `viewDidChangeEffectiveAppearance()`. */
  setEffectiveAppearance(appearance: PortholeAppearance): void {
    const prev = this.appearance;
    this.appearance = appearance;
    if (prev.isDark === appearance.isDark && prev.isHighContrast === appearance.isHighContrast) return;
    for (const wash of [this.timeWashLayer, this.breezeWashLayer, this.rainWashLayer, this.sunGlowLayer]) {
      wash.removeAllAnimations();
    }
    this.moonlightGlow.removeAnimation("fade-colors");
    this.refreshAppearanceAndColors(null);
    this.host?.setNeedsDisplay();
  }

  /** True while Core Animation would still be rendering frames. */
  needsFrames(now: number): boolean {
    return this.layer.hasRunningAnimations(now);
  }

  private snapshotLayer(target: CALayer): LayerSnapshot | null {
    return this.host?.snapshot(target) ?? null;
  }

  // MARK: - Build Layer Tree Once

  private static gradientLocations(values: number[]): number[] {
    return values;
  }

  private buildLayerTree(): void {
    this.buildMaskAndSkyLayers();
    this.buildLandscapeAndWeatherLayers();
    this.buildDollLayers();
  }

  private buildMaskAndSkyLayers(): void {
    const groups: CALayer[] = [
      this.scene, this.celestialNightGroup, this.starsGroup, this.sunGroup, this.cloudNearGroup,
      this.farHillsGroup, this.farHillsHatchGroup, this.rainFarGroup, this.breezeGroup,
      this.horizonGroup, this.smokeGroup, this.litWindowContainer, this.litWindowFlickerLayer, this.birdsGroup,
      this.rainNearGroup, this.dropletsGroup, this.ripplesGroup,
      this.dollRoot, this.dollSwingA, this.dollSwingB, this.dollLift, this.dollFabricGroup, this.pleatGroup,
    ];
    for (const group of groups) {
      group.allowsGroupOpacity = false;
    }

    // 0. Scene soft edge-feather mask (rounded rect + ~18% horizontal fade × ~10pt vertical fade)
    this.sceneMaskContainer.cornerRadius = PortholeLayout.cornerRadius;
    this.sceneMaskContainer.masksToBounds = true;

    const edgeFadeAlphas = [0.0, 0.26, 0.78, 1.0, 1.0, 0.78, 0.26, 0.0];
    const edgeFadeStops: Color[] = edgeFadeAlphas.map((alpha) => srgb(0x000000, alpha));
    this.horizontalMaskLayer.startPoint = pt(0.0, 0.5);
    this.horizontalMaskLayer.endPoint = pt(1.0, 0.5);
    this.horizontalMaskLayer.colors = edgeFadeStops;
    this.horizontalMaskLayer.locations = PortholeWeatherView.gradientLocations([0.0, 0.06, 0.13, 0.18, 0.82, 0.87, 0.94, 1.0]);

    this.verticalMaskLayer.startPoint = pt(0.5, 0.0);
    this.verticalMaskLayer.endPoint = pt(0.5, 1.0);
    this.verticalMaskLayer.colors = edgeFadeStops;
    this.verticalMaskLayer.locations = PortholeWeatherView.gradientLocations([0.0, 0.05, 0.11, 0.16, 0.84, 0.89, 0.95, 1.0]);

    this.horizontalMaskLayer.mask = this.verticalMaskLayer;
    this.sceneMaskContainer.addSublayer(this.horizontalMaskLayer);
    this.scene.mask = this.sceneMaskContainer;

    // 1. Faint feathered radial atmospheric washes (fading to 0 well inside the mask)
    const washes = [this.timeWashLayer, this.breezeWashLayer, this.rainWashLayer];
    const washLocations = PortholeWeatherView.gradientLocations([0.0, 0.46, 0.86, 1.0]);
    for (const wash of washes) {
      wash.type = "radial";
      wash.startPoint = pt(0.5, 0.5);
      wash.endPoint = pt(1.0, 1.0);
      wash.locations = washLocations;
      this.scene.addSublayer(wash);
    }

    // 2. Night sky: cool radial moonlight halo, twinkling star crosses, crescent moon & full moon
    this.scene.addSublayer(this.celestialNightGroup);
    this.moonlightGlow.type = "radial";
    this.moonlightGlow.startPoint = pt(0.5, 0.5);
    this.moonlightGlow.endPoint = pt(1.0, 1.0);
    this.moonlightGlow.locations = PortholeWeatherView.gradientLocations([0.0, 0.38, 0.82, 1.0]);
    this.celestialNightGroup.addSublayer(this.moonlightGlow);

    this.celestialNightGroup.addSublayer(this.starsGroup);
    this.starLayers = Geometry.stars.map((spec) => {
      const star = new CAShapeLayer();
      star.path = Geometry.starCrossPath(spec.radius, spec.isMajor);
      star.fillColor = null;
      star.lineWidth = 0.32;
      star.lineCap = "round";
      this.starsGroup.addSublayer(star);
      return star;
    });
    this.moonLayer.path = Geometry.crescentMoon;
    this.moonLayer.lineWidth = 0.36;
    this.moonLayer.lineCap = "round";
    this.moonLayer.lineJoin = "round";
    this.celestialNightGroup.addSublayer(this.moonLayer);

    this.fullMoonLayer.path = Geometry.fullMoon;
    this.fullMoonLayer.lineWidth = 0.36;
    this.fullMoonLayer.lineCap = "round";
    this.fullMoonLayer.lineJoin = "round";
    this.celestialNightGroup.addSublayer(this.fullMoonLayer);

    this.fullMoonMarksLayer.path = Geometry.fullMoonMarks;
    this.fullMoonMarksLayer.fillColor = null;
    this.fullMoonMarksLayer.lineWidth = 0.28;
    this.fullMoonMarksLayer.lineCap = "round";
    this.fullMoonMarksLayer.lineJoin = "round";
    this.celestialNightGroup.addSublayer(this.fullMoonMarksLayer);

    // 3. Sunlight (.done): feathered warm glow + engraved sun disc/ticks + sweeping fine ray strokes
    this.scene.addSublayer(this.sunGroup);
    this.sunGlowLayer.type = "radial";
    this.sunGlowLayer.startPoint = pt(0.5, 0.5);
    this.sunGlowLayer.endPoint = pt(1.0, 1.0);
    this.sunGlowLayer.locations = PortholeWeatherView.gradientLocations([0.0, 0.42, 0.84, 1.0]);
    this.sunGroup.addSublayer(this.sunGlowLayer);

    this.sunDiscLayer.path = Geometry.sunDisc;
    this.sunDiscLayer.lineWidth = 0.34;
    this.sunDiscLayer.lineCap = "round";
    this.sunGroup.addSublayer(this.sunDiscLayer);

    this.sunTicksLayer.path = Geometry.sunCoronaTicks;
    this.sunTicksLayer.fillColor = null;
    this.sunTicksLayer.lineWidth = 0.3;
    this.sunTicksLayer.lineCap = "round";
    this.sunGroup.addSublayer(this.sunTicksLayer);

    const rayFadeColors: Color[] = [
      srgb(0x000000, 0.0),
      srgb(0x000000, 0.95),
      srgb(0x000000, 0.52),
      srgb(0x000000, 0.0),
    ];
    const rayFadeLocations = PortholeWeatherView.gradientLocations([0.04, 0.18, 0.62, 1.0]);
    for (const _ of Geometry.sunRays) {
      const container = new CALayer();
      container.bounds = rect(0, 0, 160, 48);
      container.anchorPoint = pt(0.0, 0.5);

      const rayLayer = new CAShapeLayer();
      rayLayer.frame = container.bounds;
      rayLayer.fillColor = null;
      rayLayer.lineWidth = 0.34;
      rayLayer.lineCap = "round";

      const fadeMask = new CAGradientLayer();
      fadeMask.frame = container.bounds;
      fadeMask.startPoint = pt(0.0, 0.5);
      fadeMask.endPoint = pt(1.0, 0.5);
      fadeMask.colors = rayFadeColors;
      fadeMask.locations = rayFadeLocations;
      rayLayer.mask = fadeMask;

      container.addSublayer(rayLayer);
      this.sunGroup.addSublayer(container);
      this.sunRayContainers.push(container);
      this.sunRayStrokeLayers.push(rayLayer);
      this.sunRayFadeMasks.push(fadeMask);
    }
  }

  private buildLandscapeAndWeatherLayers(): void {
    // 4. Far cloud & hatched far hills
    this.cloudFarLayer.path = Geometry.cloudFar;
    this.cloudFarLayer.lineWidth = 0.32;
    this.cloudFarLayer.lineCap = "round";
    this.cloudFarLayer.lineJoin = "round";
    this.scene.addSublayer(this.cloudFarLayer);

    this.farHillsOcclusionMask.fillRule = "evenOdd";
    this.farHillsOcclusionMask.fillColor = BLACK;
    this.farHillsGroup.mask = this.farHillsOcclusionMask;

    this.farHillsClipLayer.fillColor = BLACK;
    this.farHillsHatchGroup.mask = this.farHillsClipLayer;

    this.farHillsHatchLayer.fillColor = null;
    this.farHillsHatchLayer.lineWidth = 0.3;
    this.farHillsHatchLayer.lineCap = "round";
    this.farHillsHatchGroup.addSublayer(this.farHillsHatchLayer);
    this.farHillsGroup.addSublayer(this.farHillsHatchGroup);

    this.farHillsStrokeLayer.fillColor = null;
    this.farHillsStrokeLayer.lineWidth = 0.35;
    this.farHillsStrokeLayer.lineCap = "round";
    this.farHillsStrokeLayer.lineJoin = "round";
    this.farHillsGroup.addSublayer(this.farHillsStrokeLayer);
    this.scene.addSublayer(this.farHillsGroup);

    // 5. Far parallax rain plane (.failed)
    this.scene.addSublayer(this.rainFarGroup);
    this.rainFarLayers = [0, 1, 2, 3, 4].map(() => {
      const layer = new CAShapeLayer();
      layer.fillColor = null;
      layer.lineWidth = 0.3;
      layer.lineCap = "round";
      this.rainFarGroup.addSublayer(layer);
      return layer;
    });

    // 6. Near drifting line-art cloud
    this.cloudNearBodyLayer.path = Geometry.cloudNear;
    this.cloudNearBodyLayer.lineWidth = 0.36;
    this.cloudNearBodyLayer.lineCap = "round";
    this.cloudNearBodyLayer.lineJoin = "round";
    this.cloudNearGroup.addSublayer(this.cloudNearBodyLayer);
    this.cloudNearCreaseLayer.path = Geometry.cloudNearCrease;
    this.cloudNearCreaseLayer.fillColor = null;
    this.cloudNearCreaseLayer.lineWidth = 0.3;
    this.cloudNearCreaseLayer.lineCap = "round";
    this.cloudNearGroup.addSublayer(this.cloudNearCreaseLayer);
    this.scene.addSublayer(this.cloudNearGroup);

    // 7. Breeze (.awaiting): fine horizontal wind streaks + line-art leaves
    this.scene.addSublayer(this.breezeGroup);
    this.windStreakLayers = Geometry.windStreaks.map((spec) => {
      const streak = new CAShapeLayer();
      streak.path = spec.path;
      streak.fillColor = null;
      streak.lineWidth = 0.34;
      streak.lineCap = "round";
      this.breezeGroup.addSublayer(streak);
      return streak;
    });
    this.windLeafLayers = Geometry.windLeaves.map((spec) => {
      const leaf = new CAShapeLayer();
      const scaleY = spec.scale * 0.78;
      const scaleTransform = scaleAffine(spec.scale, scaleY);
      const basePath = spec.isSamara ? Geometry.samaraBody : Geometry.leafBody;
      leaf.path = basePath.copy(scaleTransform);
      leaf.lineWidth = 0.34;
      leaf.lineCap = "round";
      leaf.lineJoin = "round";
      this.breezeGroup.addSublayer(leaf);
      return leaf;
    });

    // 8. Horizon tick ruler, chimney smoke curls, roofline, lit window dot, poles, wires & perched birds
    this.horizonLayer.fillColor = null;
    this.horizonLayer.lineWidth = 0.32;
    this.horizonLayer.lineCap = "round";
    this.horizonGroup.addSublayer(this.horizonLayer);

    this.horizonTicksLayer.fillColor = null;
    this.horizonTicksLayer.lineWidth = 0.3;
    this.horizonTicksLayer.lineCap = "round";
    this.horizonTicksMaskLayer.startPoint = pt(0.0, 0.5);
    this.horizonTicksMaskLayer.endPoint = pt(1.0, 0.5);
    const horizonTickColors: Color[] = [
      srgb(0x000000, 0.1),
      srgb(0x000000, 1.0),
      srgb(0x000000, 1.0),
      srgb(0x000000, 0.1),
    ];
    this.horizonTicksMaskLayer.colors = horizonTickColors;
    this.horizonTicksLayer.mask = this.horizonTicksMaskLayer;
    this.horizonGroup.addSublayer(this.horizonTicksLayer);
    this.scene.addSublayer(this.horizonGroup);

    this.scene.addSublayer(this.smokeGroup);
    this.smokeLayers = Geometry.smokeCurls.map((spec) => {
      const curl = new CAShapeLayer();
      curl.path = spec.path;
      curl.fillColor = null;
      curl.lineWidth = 0.32;
      curl.lineCap = "round";
      this.smokeGroup.addSublayer(curl);
      return curl;
    });

    this.rooftopDetailLayer.fillColor = null;
    this.rooftopDetailLayer.lineWidth = 0.3;
    this.rooftopDetailLayer.lineCap = "round";
    this.rooftopDetailLayer.lineJoin = "round";
    this.scene.addSublayer(this.rooftopDetailLayer);

    this.rooftopLayer.fillColor = null;
    this.rooftopLayer.lineWidth = 0.42;
    this.rooftopLayer.lineCap = "round";
    this.rooftopLayer.lineJoin = "round";
    this.scene.addSublayer(this.rooftopLayer);

    this.scene.addSublayer(this.litWindowContainer);
    this.litWindowContainer.addSublayer(this.litWindowFlickerLayer);
    this.litWindowGlowLayer.type = "radial";
    this.litWindowGlowLayer.startPoint = pt(0.5, 0.5);
    this.litWindowGlowLayer.endPoint = pt(1.0, 1.0);
    this.litWindowFlickerLayer.addSublayer(this.litWindowGlowLayer);
    this.litWindowLayer.strokeColor = null;
    this.litWindowFlickerLayer.addSublayer(this.litWindowLayer);

    this.telegraphPoleLayer.fillColor = null;
    this.telegraphPoleLayer.lineWidth = 0.4;
    this.telegraphPoleLayer.lineCap = "round";
    this.scene.addSublayer(this.telegraphPoleLayer);

    this.telegraphWireLayer.fillColor = null;
    this.telegraphWireLayer.lineWidth = 0.32;
    this.telegraphWireLayer.lineCap = "round";
    this.scene.addSublayer(this.telegraphWireLayer);

    this.birdLeftLayer.path = Geometry.birdPath(true);
    this.birdRightLayer.path = Geometry.birdPath(false);
    const birds = [this.birdLeftLayer, this.birdRightLayer];
    for (const bird of birds) {
      bird.lineWidth = 0.35;
      bird.lineCap = "round";
      bird.lineJoin = "round";
      this.birdsGroup.addSublayer(bird);
    }
    this.scene.addSublayer(this.birdsGroup);

    // 9. Near parallax rain plane, sliding droplets & horizon ripples (.failed)
    this.scene.addSublayer(this.rainNearGroup);
    this.rainNearLayers = [0, 1, 2, 3, 4].map(() => {
      const layer = new CAShapeLayer();
      layer.fillColor = null;
      layer.lineWidth = 0.36;
      layer.lineCap = "round";
      this.rainNearGroup.addSublayer(layer);
      return layer;
    });

    this.scene.addSublayer(this.dropletsGroup);
    this.dropletLayers = Geometry.droplets.map((spec) => {
      const drop = new CAShapeLayer();
      drop.path = Geometry.dropletPath(spec.radiusX, spec.radiusY);
      drop.lineWidth = 0.35;
      drop.lineCap = "round";
      drop.lineJoin = "round";
      this.dropletsGroup.addSublayer(drop);
      return drop;
    });

    this.scene.addSublayer(this.ripplesGroup);
    this.rippleLayers = Geometry.sillRipples.map((spec) => {
      const ripple = new CAShapeLayer();
      const ellipseRect = rect(-spec.rx, -spec.ry, spec.rx * 2, spec.ry * 2);
      ripple.path = CGPath.ellipse(ellipseRect);
      ripple.fillColor = null;
      ripple.lineWidth = 0.32;
      this.ripplesGroup.addSublayer(ripple);
      return ripple;
    });
  }

  private buildDollLayers(): void {
    // 10. Hanging weather doll (Teru-teru-bozu focal object)
    this.scene.addSublayer(this.dollRoot);
    this.dollRoot.addSublayer(this.dollSwingA);
    this.dollSwingA.addSublayer(this.dollSwingB);
    this.dollSwingB.addSublayer(this.dollLift);

    this.dollLift.bounds = Geometry.dollBounds;
    this.dollLift.anchorPoint = pt(
      Geometry.dollPivot.x / Geometry.dollBounds.width,
      Geometry.dollPivot.y / Geometry.dollBounds.height,
    );
    this.dollLift.position = pt(0, 0);
    this.dollLift.transform = CATransform3DMakeScale(Geometry.dollScale, Geometry.dollScale, 1);

    const invScale = 1.0 / Geometry.dollScale;
    this.dollStringLayer.frame = Geometry.dollBounds;
    this.dollStringLayer.path = Geometry.string;
    this.dollStringLayer.fillColor = null;
    this.dollStringLayer.lineWidth = 0.36 * invScale;
    this.dollStringLayer.lineCap = "round";
    this.dollLift.addSublayer(this.dollStringLayer);

    this.dollFabricGroup.frame = Geometry.dollBounds;
    this.dollLift.addSublayer(this.dollFabricGroup);
    this.clothLayers = Geometry.cloth.map((item) => {
      const panel = new CAShapeLayer();
      panel.frame = Geometry.dollBounds;
      panel.path = item.idle;
      panel.fillColor = null;
      const baseStroke = item.name === "body" ? 0.62 : 0.32;
      panel.lineWidth = baseStroke * invScale;
      panel.lineCap = "round";
      panel.lineJoin = "round";
      this.dollFabricGroup.addSublayer(panel);
      return panel;
    });

    this.pleatGroup.frame = Geometry.dollBounds;
    this.pleatsLayer.frame = Geometry.dollBounds;
    this.pleatsLayer.path = Geometry.pleats;
    this.pleatsLayer.fillColor = null;
    this.pleatsLayer.lineWidth = 0.3 * invScale;
    this.pleatsLayer.lineCap = "round";
    this.pleatGroup.addSublayer(this.pleatsLayer);
    this.dollFabricGroup.addSublayer(this.pleatGroup);

    this.pleatClipLayer.frame = Geometry.dollBounds;
    this.pleatClipLayer.fillColor = BLACK;
    this.pleatClipLayer.path = Geometry.cloth[0]!.idle;
    this.pleatGroup.mask = this.pleatClipLayer;

    this.pleatFadeLayer.frame = rect(150, 49, 80, 46);
    this.pleatFadeLayer.startPoint = pt(0.5, 0.0);
    this.pleatFadeLayer.endPoint = pt(0.5, 1.0);
    const pleatFadeColors: Color[] = [srgb(0x000000, 0.06), srgb(0x000000, 0.28), srgb(0x000000, 0.55)];
    this.pleatFadeLayer.colors = pleatFadeColors;
    this.pleatFadeLayer.locations = PortholeWeatherView.gradientLocations([0.0, 0.36, 1.0]);
    this.pleatsLayer.mask = this.pleatFadeLayer;

    const headParts: Array<[CAShapeLayer, CGPath, number]> = [
      [this.headOutlineLayer, Geometry.head, 0.62],
      [this.headCrescentLayer, Geometry.headCrescent, 0.0],
      [this.eyesLayer, Geometry.eyes, 0.44],
      [this.ringLayer, Geometry.ring, 0.58],
      [this.neckGatherLayer, Geometry.neckGather, 0.0],
      [this.neckCreaseLayer, Geometry.neckCrease, 0.4],
      [this.tieLayer, Geometry.tie, 0.6],
    ];
    for (const [part, path, strokePt] of headParts) {
      part.frame = Geometry.dollBounds;
      part.path = path;
      part.fillColor = null;
      part.lineWidth = strokePt * invScale;
      part.lineCap = "round";
      part.lineJoin = "round";
      this.dollLift.addSublayer(part);
    }

    this.headClipLayer.frame = Geometry.dollBounds;
    this.headClipLayer.path = Geometry.head;
    this.headClipLayer.fillColor = BLACK;
    this.headCrescentLayer.mask = this.headClipLayer;
  }

  // MARK: - Responsive Layout (Width ~200-320pt, Height 64pt)

  private layoutSceneIfNeeded(): void {
    const size = this.bounds;
    if (!(size.width > 0 && size.height > 0)) {
      this.lastLayoutSize = null;
      this.stopAllAnimations();
      return;
    }
    if (this.lastLayoutSize && this.lastLayoutSize.width === size.width && this.lastLayoutSize.height === size.height) {
      return;
    }
    const previousWidth = this.lastLayoutSize?.width;
    const capturedCloudPhases =
      previousWidth !== undefined ? this.captureCloudPhases(previousWidth) : this.pausedCloudPhases;
    const w = size.width;
    const h = size.height;
    const bounds = rect(0, 0, w, h);

    this.layer.cornerRadius = PortholeLayout.cornerRadius;
    this.scene.frame = bounds;

    // Re-layout feathered rounded-rect mask (~18% width at left/right, ~10pt at top/bottom)
    this.sceneMaskContainer.frame = bounds;
    this.sceneMaskContainer.cornerRadius = PortholeLayout.cornerRadius;
    this.horizontalMaskLayer.frame = bounds;
    this.verticalMaskLayer.frame = bounds;
    const vf = Math.min(0.32, 10.0 / h);
    this.verticalMaskLayer.locations = [0.0, vf * 0.35, vf * 0.72, vf, 1.0 - vf, 1.0 - vf * 0.72, 1.0 - vf * 0.35, 1.0];

    // Feathered atmospheric washes kept well inside the mask
    this.timeWashLayer.frame = rect(w * 0.12, 4.0, w * 0.76, Math.max(8, h - 8.0));
    this.breezeWashLayer.frame = rect(w * 0.1, 5.0, w * 0.78, Math.max(8, h - 10.0));
    this.rainWashLayer.frame = rect(w * 0.1, 4.0, w * 0.8, Math.max(8, h - 8.0));

    this.celestialNightGroup.frame = bounds;
    this.starsGroup.frame = bounds;
    this.sunGroup.frame = bounds;
    this.farHillsGroup.frame = bounds;
    this.farHillsOcclusionMask.frame = bounds;
    this.farHillsHatchGroup.frame = bounds;
    this.farHillsClipLayer.frame = bounds;
    this.rainFarGroup.frame = bounds;
    this.breezeGroup.frame = bounds;
    this.horizonGroup.frame = bounds;
    this.horizonLayer.frame = bounds;
    this.horizonTicksLayer.frame = bounds;
    this.horizonTicksMaskLayer.frame = bounds;
    this.smokeGroup.frame = bounds;
    this.rooftopDetailLayer.frame = bounds;
    this.rooftopLayer.frame = bounds;
    this.litWindowContainer.frame = bounds;
    this.litWindowFlickerLayer.frame = bounds;
    this.litWindowLayer.frame = bounds;
    this.telegraphPoleLayer.frame = bounds;
    this.telegraphWireLayer.frame = bounds;
    this.birdsGroup.frame = bounds;
    this.rainNearGroup.frame = bounds;
    this.dropletsGroup.frame = bounds;
    this.ripplesGroup.frame = bounds;
    this.dollRoot.frame = bounds;

    // Night star crosses, crescent moon, and night-.done full moon + cool radial halo
    this.starLayers.forEach((star, i) => {
      const spec = Geometry.stars[i]!;
      star.position = pt(rounded(w * spec.xNorm), spec.y);
    });
    const moonOrigin = pt(rounded(w * 0.35), 15.0);
    this.moonLayer.position = moonOrigin;
    this.fullMoonLayer.position = moonOrigin;
    this.fullMoonMarksLayer.position = moonOrigin;
    const moonGlowRX = Math.min(w * 0.28, 72.0);
    const moonGlowRY = 28.0;
    this.moonlightGlow.bounds = rect(0, 0, moonGlowRX * 2, moonGlowRY * 2);
    this.moonlightGlow.position = moonOrigin;

    // Done sun glow, engraved sun disc/ticks & fine warm ray stroke bundles
    const sunOrigin = Geometry.sunOrigin(w);
    this.sunDiscLayer.position = sunOrigin;
    this.sunTicksLayer.position = sunOrigin;
    const glowRX = Math.min(w * 0.34, 86.0);
    const glowRY = 32.0;
    this.sunGlowLayer.frame = rect(sunOrigin.x - glowRX, sunOrigin.y - glowRY, glowRX * 2, glowRY * 2);

    const diag = Math.hypot(w, h);
    Geometry.sunRays.forEach((spec, index) => {
      const rayLen = Math.min(145, Math.max(44, diag * spec.lengthFactor));
      const container = this.sunRayContainers[index]!;
      const rayLayer = this.sunRayStrokeLayers[index]!;
      const fadeMask = this.sunRayFadeMasks[index]!;
      const box = rect(0, 0, rayLen, 48);
      container.bounds = box;
      container.position = sunOrigin;
      rayLayer.frame = box;
      rayLayer.path = Geometry.sunRayBundlePath(rayLen, spec.spread, 24);
      fadeMask.frame = box;
    });

    // Drifting line-art clouds
    this.cloudFarLayer.position = pt(0, 20.5);
    this.cloudNearGroup.position = pt(0, 12.0);

    // Horizon hairline & single merged ticks layer with gradient end-fade mask
    this.horizonLayer.path = Geometry.horizonLinePath(w);
    this.horizonTicksLayer.path = Geometry.horizonTicksPath(w);
    const tickSpan = Math.max(0.0, w - 36.0);
    const tickStart = Math.min(0.45, 18.0 / w);
    const tickFull = Math.min(0.48, (18.0 + tickSpan * (9.0 / Math.max(1, Geometry.horizonTickCount - 1))) / w);
    this.horizonTicksMaskLayer.locations = [tickStart, tickFull, 1.0 - tickFull, 1.0 - tickStart];

    // Far hills ridge + clipped sparse diagonal hatching (occluded behind foreground cottage)
    this.farHillsOcclusionMask.path = Geometry.rooftopOcclusionPath(w, h);
    this.farHillsClipLayer.path = Geometry.farHillsClipPath(w);
    this.farHillsHatchLayer.path = Geometry.farHillsHatchPath(w);
    this.farHillsStrokeLayer.path = Geometry.farHillsRidgePath(w);

    // Rooftop, chimney smoke curls & warm night attic window dot
    this.rooftopLayer.path = Geometry.rooftopStrokePath(w);
    this.rooftopDetailLayer.path = Geometry.rooftopDetailPath(w);

    const chimney = Geometry.chimneyTop(w);
    for (const curl of this.smokeLayers) {
      curl.position = chimney;
    }

    const winRect = Geometry.litWindowRect(w);
    this.litWindowLayer.path = CGPath.roundedRect(winRect, 0.5, 0.5);
    const winGlowR = 5.5;
    this.litWindowGlowLayer.frame = rect(rectMidX(winRect) - winGlowR, rectMidY(winRect) - winGlowR, winGlowR * 2, winGlowR * 2);

    // Telegraph poles, wires & two perched ink birds
    this.telegraphPoleLayer.path = Geometry.telegraphPolesPath(w);
    const wires = Geometry.telegraphWires(w);
    const isAwaiting = this.weather.kind === "awaiting";
    this.telegraphWireLayer.path = isAwaiting ? wires.breeze[0]! : wires.idle;

    const leftBirdPos = Geometry.upperWirePositions(w, Geometry.birdLeftT);
    const rightBirdPos = Geometry.upperWirePositions(w, Geometry.birdRightT);
    this.birdLeftLayer.position = isAwaiting ? leftBirdPos.breeze[0]! : leftBirdPos.idle;
    this.birdRightLayer.position = isAwaiting ? rightBirdPos.breeze[0]! : rightBirdPos.idle;

    // Rain planes, droplets & horizon ripples
    const farPaths = Geometry.rainPlanePaths(w, false);
    this.rainFarLayers.forEach((layer, i) => {
      layer.path = farPaths[i]!;
    });
    const nearPaths = Geometry.rainPlanePaths(w, true);
    this.rainNearLayers.forEach((layer, i) => {
      layer.path = nearPaths[i]!;
    });
    this.dropletLayers.forEach((drop, i) => {
      const spec = Geometry.droplets[i]!;
      drop.position = pt(rounded(w * spec.xNorm), spec.startY);
    });
    this.rippleLayers.forEach((ripple, i) => {
      const spec = Geometry.sillRipples[i]!;
      ripple.position = pt(rounded(w * spec.xNorm), Geometry.horizonY + spec.yOffset);
    });

    // Hanging doll anchor (kept inside unfeathered horizontal & vertical sweet spot)
    this.dollSwingA.position = pt(rounded(w * 0.7), 5.5);

    this.lastLayoutSize = { width: size.width, height: size.height };

    if (this.requestedAnimating && this.inWindow) {
      if (this.hasActiveLoopAnimations) {
        this.stopLoopAnimations();
      } else {
        this.stopAllAnimations();
      }
      if (this.loopEpoch === 0) {
        this.loopEpoch = CACurrentMediaTime();
      }
      this.applyStaticPose();
      this.installAnimations(capturedCloudPhases);
    } else {
      if (capturedCloudPhases && this.pausedCloudPhases) {
        this.pausedCloudPhases = capturedCloudPhases;
      }
      this.applyStaticPose();
    }
  }

  // MARK: - Appearance, Single Resolved Ink & Feathered Atmospheric Washes

  private refreshAppearanceAndColors(crossfadeDuration: number | null): void {
    this.appliedIsGlass = this.isGlass;
    const isDark = this.appearance.isDark;
    const isHighContrast = this.appearance.isHighContrast;
    const kind = this.weather.kind;
    const isGlass = this.isGlass;

    // NSColor.labelColor resolves to black (Aqua) or white (Dark Aqua); only its RGB is used.
    let inkR = isDark ? 1.0 : 0.0;
    let inkG = isDark ? 1.0 : 0.0;
    let inkB = isDark ? 1.0 : 0.0;

    // Texture mode shares the transparent engraving style with slightly warmer and ×1.15 stronger ink.
    if (!isGlass) {
      if (isDark) {
        inkR += (1.0 - inkR) * 0.16;
        inkG += (0.94 - inkG) * 0.16;
        inkB += (0.83 - inkB) * 0.16;
      } else {
        inkR += (0.28 - inkR) * 0.22;
        inkG += (0.2 - inkG) * 0.22;
        inkB += (0.13 - inkB) * 0.22;
      }
    }

    const inkScale = (isGlass ? 1.0 : 1.15) * (isHighContrast ? 1.35 : 1.0);
    const ink = (alpha: number): Color => [inkR, inkG, inkB, Math.min(1.0, Math.max(0.0, alpha * inkScale))];

    const warmGold = isDark ? { r: 0.95, g: 0.8, b: 0.48 } : { r: 0.76, g: 0.54, b: 0.2 };
    const warmInk = (alpha: number): Color => [
      inkR * 0.34 + warmGold.r * 0.66,
      inkG * 0.34 + warmGold.g * 0.66,
      inkB * 0.34 + warmGold.b * 0.66,
      Math.min(1.0, Math.max(0.0, alpha * inkScale)),
    ];

    // 1. Barely-there time-of-day wash (strictly <= 0.08 in both light and dark)
    switch (this.skyPeriod) {
      case "dawn": {
        const hex = isDark ? 0xe09a74 : 0xf2b28c;
        const peak = isDark ? 0.075 : 0.062;
        this.timeWashLayer.colors = [srgb(hex, peak), srgb(hex, peak * 0.42), srgb(hex, 0.0), srgb(hex, 0.0)];
        break;
      }
      case "day": {
        const hex = isDark ? 0x6aa4d8 : 0x82bae8;
        const peak = isDark ? 0.07 : 0.055;
        this.timeWashLayer.colors = [srgb(hex, peak), srgb(hex, peak * 0.42), srgb(hex, 0.0), srgb(hex, 0.0)];
        break;
      }
      case "dusk": {
        const centerHex = isDark ? 0xdc9470 : 0xe29b76;
        const outerHex = isDark ? 0x9676ae : 0xa482ba;
        const peak = isDark ? 0.078 : 0.065;
        this.timeWashLayer.colors = [
          srgb(centerHex, peak),
          srgb(outerHex, peak * 0.52),
          srgb(outerHex, 0.0),
          srgb(outerHex, 0.0),
        ];
        break;
      }
      case "night": {
        const hex = isDark ? 0x3a5e98 : 0x3b5b92;
        const peak = isDark ? 0.078 : 0.065;
        this.timeWashLayer.colors = [srgb(hex, peak), srgb(hex, peak * 0.44), srgb(hex, 0.0), srgb(hex, 0.0)];
        break;
      }
    }

    // 2. Event washes (strictly <= 0.10 in light and <= 0.14 in dark)
    const breezeHex = isDark ? 0x6ec2bc : 0x49949a;
    const breezePeak = isDark ? 0.115 : 0.085;
    this.breezeWashLayer.colors = [
      srgb(breezeHex, breezePeak),
      srgb(breezeHex, breezePeak * 0.44),
      srgb(breezeHex, 0.0),
      srgb(breezeHex, 0.0),
    ];

    const intensityBoost = 1.0 + 0.06 * Math.max(0, PortholeWeatherView.intensityLevel(this.weather) - 1);
    const sunHex = isDark ? 0xf7ca74 : 0xe8ad44;
    const sunPeak = Math.min(isDark ? 0.135 : 0.095, (isDark ? 0.118 : 0.082) * intensityBoost);
    this.sunGlowLayer.colors = [
      srgb(sunHex, sunPeak),
      srgb(sunHex, sunPeak * 0.44),
      srgb(sunHex, 0.0),
      srgb(sunHex, 0.0),
    ];

    const moonCoreHex = isDark ? 0xe4eeff : 0x789ece;
    const moonOuterHex = isDark ? 0xb8d2f6 : 0x648ac0;
    const moonPeak = Math.min(isDark ? 0.135 : 0.095, (isDark ? 0.12 : 0.084) * intensityBoost);
    this.moonlightGlow.colors = [
      srgb(moonCoreHex, moonPeak),
      srgb(moonOuterHex, moonPeak * 0.46),
      srgb(moonOuterHex, 0.0),
      srgb(moonOuterHex, 0.0),
    ];

    const rainHex = isDark ? 0x627f9e : 0x4a6078;
    const rainPeak = isDark ? 0.125 : 0.088;
    this.rainWashLayer.colors = [
      srgb(rainHex, rainPeak),
      srgb(rainHex, rainPeak * 0.45),
      srgb(rainHex, 0.0),
      srgb(rainHex, 0.0),
    ];

    // 3. Landscape, horizon ticks, clouds & celestial line art (ink at low alphas, fill <= 0.06)
    this.horizonLayer.strokeColor = ink(0.28);
    this.horizonTicksLayer.strokeColor = ink(0.34);

    this.farHillsStrokeLayer.strokeColor = ink(0.25);
    this.farHillsHatchLayer.strokeColor = ink(0.16);

    this.rooftopLayer.strokeColor = ink(0.4);
    this.rooftopDetailLayer.strokeColor = ink(0.2);
    for (const curl of this.smokeLayers) {
      curl.strokeColor = ink(0.28);
    }

    this.telegraphPoleLayer.strokeColor = ink(0.34);
    this.telegraphWireLayer.strokeColor = ink(0.25);
    for (const bird of [this.birdLeftLayer, this.birdRightLayer]) {
      bird.strokeColor = ink(0.44);
      bird.fillColor = ink(0.045);
    }

    this.cloudFarLayer.strokeColor = ink(0.22);
    this.cloudFarLayer.fillColor = ink(0.025);
    this.cloudNearBodyLayer.strokeColor = ink(0.35);
    this.cloudNearBodyLayer.fillColor = ink(0.04);
    this.cloudNearCreaseLayer.strokeColor = ink(0.22);

    for (const star of this.starLayers) {
      star.strokeColor = ink(0.44);
    }
    this.moonLayer.strokeColor = ink(0.46);
    this.moonLayer.fillColor = ink(0.04);
    this.fullMoonLayer.strokeColor = ink(isDark ? 0.52 : 0.48);
    this.fullMoonLayer.fillColor = srgb(isDark ? 0xecf3ff : 0xdce8fa, isDark ? 0.15 : 0.16);
    this.fullMoonMarksLayer.strokeColor = ink(0.16);

    // Lit night window dot (the single warm saturated pinpoint at night)
    this.litWindowLayer.fillColor = srgb(0xffc266, isDark ? 0.88 : 0.82);
    const winHaloPeak = isDark ? 0.14 : 0.1;
    this.litWindowGlowLayer.colors = [
      srgb(0xffb84d, winHaloPeak),
      srgb(0xffb84d, winHaloPeak * 0.35),
      srgb(0xffb84d, 0.0),
    ];

    // 4. Event ink strokes (.awaiting wind/leaves, .done warm sun & rays, .failed rain/droplets/ripples)
    for (const streak of this.windStreakLayers) {
      streak.strokeColor = ink(0.38);
    }
    for (const leaf of this.windLeafLayers) {
      leaf.strokeColor = ink(0.42);
      leaf.fillColor = ink(0.045);
    }

    this.sunDiscLayer.strokeColor = warmInk(0.44);
    this.sunDiscLayer.fillColor = warmInk(0.035);
    this.sunTicksLayer.strokeColor = warmInk(0.35);
    this.sunRayStrokeLayers.forEach((rayLayer, i) => {
      const spec = Geometry.sunRays[i]!;
      rayLayer.strokeColor = warmInk(0.36 * spec.weight * Math.min(1.12, intensityBoost));
    });

    for (const layer of this.rainFarLayers) {
      layer.strokeColor = ink(0.25);
    }
    for (const layer of this.rainNearLayers) {
      layer.strokeColor = ink(0.38);
    }
    for (const drop of this.dropletLayers) {
      drop.strokeColor = ink(0.4);
      drop.fillColor = ink(0.045);
    }
    for (const ripple of this.rippleLayers) {
      ripple.strokeColor = ink(0.36);
    }

    // 5. Hanging weather doll (fold 0.86 failed dim directly into stroke/fill alphas to avoid group-opacity offscreen pass)
    const dollDim = kind === "failed" ? 0.86 : 1.0;
    const paperHex = isGlass ? 0xffffff : isDark ? 0xf7f2e8 : 0xfcf9f2;
    const paperAlpha = (isDark ? 0.18 : 0.55) * dollDim;
    const paperFill = srgb(paperHex, paperAlpha);

    const dollInk = ink((isDark ? 0.68 : 0.56) * dollDim);
    const hatchInk = ink((isDark ? 0.54 : 0.44) * dollDim);
    const foldInk = ink((isDark ? 0.36 : 0.28) * dollDim);

    this.clothLayers.forEach((panel, index) => {
      const name = Geometry.cloth[index]!.name;
      panel.fillColor = name === "body" ? paperFill : null;
      if (name === "body") {
        panel.strokeColor = dollInk;
        panel.opacity = 1.0;
      } else if (name.startsWith("hatch")) {
        panel.strokeColor = hatchInk;
        panel.opacity = 0.68;
      } else {
        panel.strokeColor = foldInk;
        panel.opacity = 0.52;
      }
    });
    this.pleatsLayer.strokeColor = ink((isDark ? 0.88 : 0.74) * dollDim);
    this.headOutlineLayer.fillColor = paperFill;
    this.headOutlineLayer.strokeColor = dollInk;
    this.headCrescentLayer.fillColor = ink((isDark ? 0.26 : 0.22) * dollDim);
    this.neckGatherLayer.fillColor = ink((isDark ? 0.06 : 0.045) * dollDim);
    this.neckCreaseLayer.strokeColor = ink((isDark ? 0.32 : 0.24) * dollDim);
    this.eyesLayer.strokeColor = ink((isDark ? 0.76 : 0.64) * dollDim);
    this.ringLayer.strokeColor = dollInk;
    this.tieLayer.strokeColor = dollInk;
    this.dollStringLayer.strokeColor = hatchInk;

    if (crossfadeDuration !== null && crossfadeDuration > 0) {
      const fade = new CATransition();
      fade.type = "fade";
      fade.duration = crossfadeDuration;
      fade.isRemovedOnCompletion = true;
      this.scene.add(fade, "appearanceFade");
    }
  }

  // MARK: - Representative Still Pose (Exact Match to t = loopEpoch)

  private applyStaticPose(): void {
    if (!(this.bounds.width > 0 && this.bounds.height > 0)) return;
    const w = this.bounds.width;
    const kind = this.weather.kind;
    const intensity = PortholeWeatherView.intensityLevel(this.weather);
    const isNight = this.skyPeriod === "night";
    const isNightDone = isNight && kind === "done";

    this.applyStaticSkyAndLandscapePose(w, kind, isNight, isNightDone);
    this.applyStaticWeatherEffectsPose(w, kind, intensity, isNight);
    this.applyStaticDollPose(kind);
  }

  private applyStaticSkyAndLandscapePose(w: number, kind: WeatherKind, isNight: boolean, isNightDone: boolean): void {
    const S = PortholeWeatherView;
    // Atmospheric washes & night layers
    this.timeWashLayer.opacity = kind === "idle" ? 1.0 : 0.35;
    this.breezeWashLayer.opacity = kind === "awaiting" ? 1.0 : 0.0;
    this.rainWashLayer.opacity = kind === "failed" ? 1.0 : 0.0;

    this.celestialNightGroup.opacity = 1.0;
    this.starsGroup.opacity = isNight ? (kind === "failed" ? 0.26 : 1.0) : 0.0;
    const starBoost = isNightDone ? 1.15 : 1.0;
    const baseStarValues = [0.22, 0.94, 0.22];
    const starValues = baseStarValues.map((value) => Math.min(1.0, value * starBoost));
    this.starLayers.forEach((star, i) => {
      const spec = Geometry.stars[i]!;
      star.opacity = S.sampleLoop(starValues, spec.duration, spec.delay, true);
    });
    this.moonLayer.opacity = isNight && !isNightDone ? (kind === "failed" ? 0.26 : 1.0) : 0.0;
    this.fullMoonLayer.opacity = isNightDone ? 1.0 : 0.0;
    this.fullMoonMarksLayer.opacity = isNightDone ? 1.0 : 0.0;
    this.moonlightGlow.opacity = isNightDone ? 1.0 : 0.0;
    const haloScale = S.sampleLoop(S.moonlightHaloScales, S.moonlightHaloDuration, S.moonlightHaloDelay, true);
    this.moonlightGlow.transform = CATransform3DMakeScale(haloScale, haloScale, 1);
    this.litWindowContainer.opacity = isNight ? 0.92 : 0.0;
    const windowFlicker = S.sampleKeyframes(S.litWindowFlickerValues, S.litWindowFlickerKeyTimes, null, 46.0, 6.0);
    this.litWindowFlickerLayer.opacity = windowFlicker;

    // Clouds resting parallax positions (exact t = loopEpoch phases unless preserving paused cloud positions)
    const phases = this.pausedCloudPhases ?? { far: S.cloudFarDefaultPhase, near: S.cloudNearDefaultPhase };
    const farX = S.cloudX(phases.far, w, S.cloudFarMargin);
    const nearX = S.cloudX(phases.near, w, S.cloudNearMargin);
    this.cloudFarLayer.transform = CATransform3DMakeTranslation(farX, 0, 0);
    this.cloudNearGroup.transform = CATransform3DMakeTranslation(nearX, 0, 0);

    // Chimney smoke curls & perched birds at t = loopEpoch
    this.smokeGroup.opacity = kind === "failed" ? 0.38 : 1.0;
    const smokeAlphas = [0.0, 0.82, 0.5, 0.0];
    this.smokeLayers.forEach((curl, i) => {
      const spec = Geometry.smokeCurls[i]!;
      const dx = kind === "awaiting" ? spec.breezeDriftX : spec.driftX;
      const dy = kind === "awaiting" ? spec.riseY * 0.72 : spec.riseY;
      const dur = kind === "awaiting" ? spec.duration * 0.55 : spec.duration;
      const txValues = [0.0, dx * 0.42, dx];
      const tyValues = [0.0, dy * 0.52, dy];
      const tx = S.sampleLoop(txValues, dur, spec.delay, false);
      const ty = S.sampleLoop(tyValues, dur, spec.delay, false);
      const alpha = S.sampleLoop(smokeAlphas, dur, spec.delay, false);
      curl.transform = CATransform3DMakeTranslation(tx, ty, 0);
      curl.opacity = alpha;
    });

    const wires = Geometry.telegraphWires(w);
    this.telegraphWireLayer.path = kind === "awaiting" ? wires.breeze[0]! : wires.idle;

    this.birdsGroup.opacity = kind === "failed" ? 0.62 : 1.0;
    const leftBirdPos = Geometry.upperWirePositions(w, Geometry.birdLeftT);
    const rightBirdPos = Geometry.upperWirePositions(w, Geometry.birdRightT);
    this.birdLeftLayer.position = kind === "awaiting" ? leftBirdPos.breeze[0]! : leftBirdPos.idle;
    this.birdRightLayer.position = kind === "awaiting" ? rightBirdPos.breeze[0]! : rightBirdPos.idle;
    this.birdLeftLayer.transform = CATransform3DIdentity;
    this.birdRightLayer.transform = CATransform3DIdentity;
  }

  private applyStaticWeatherEffectsPose(w: number, kind: WeatherKind, intensity: number, isNight: boolean): void {
    const S = PortholeWeatherView;
    // Event group visibility
    this.breezeGroup.opacity = kind === "awaiting" ? 1.0 : 0.0;
    this.sunGroup.opacity = !isNight && kind === "done" ? 1.0 : 0.0;
    this.rainFarGroup.opacity = kind === "failed" ? 1.0 : 0.0;
    this.rainNearGroup.opacity = kind === "failed" ? 1.0 : 0.0;
    this.dropletsGroup.opacity = kind === "failed" ? 1.0 : 0.0;
    this.ripplesGroup.opacity = kind === "failed" ? 1.0 : 0.0;

    // Sun & sweeping ray strokes at t = loopEpoch
    this.sunTicksLayer.transform = CATransform3DIdentity;
    const rayAlphaValues = [0.72, 1.0, 0.72];
    this.sunRayContainers.forEach((container, i) => {
      const spec = Geometry.sunRays[i]!;
      const a0 = spec.baseAngle - spec.sweepDelta;
      const a1 = spec.baseAngle + spec.sweepDelta;
      const angleValues = [a0, a1, a0];
      const angle = S.sampleLoop(angleValues, spec.duration, spec.delay, true);
      const rayAlpha = S.sampleLoop(rayAlphaValues, spec.duration * 0.72, spec.delay, true);
      container.transform = CATransform3DMakeRotation(angle, 0, 0, 1);
      container.opacity = rayAlpha;
    });

    // Breeze streaks & leaves at t = loopEpoch
    const activeStreakCount = Math.min(this.windStreakLayers.length, 4 + Math.max(0, intensity - 1));
    const endX = w + 24.0;
    this.windStreakLayers.forEach((streak, index) => {
      const spec = Geometry.windStreaks[index]!;
      const startX = -64.0 + w * spec.startOffsetNorm * 0.25;
      const xValues = [startX, endX];
      const x = S.sampleLoop(xValues, spec.duration, spec.delay, false);
      let alpha: number;
      if (index < activeStreakCount) {
        const peak = spec.peakOpacity;
        const streakAlphaValues = [0.0, peak, spec.peakOpacity * 0.85, 0.0];
        alpha = S.sampleLoop(streakAlphaValues, spec.duration, spec.delay, false);
      } else {
        alpha = 0.0;
      }
      streak.opacity = alpha;
      streak.position = pt(x, spec.y);
      streak.transform = CATransform3DIdentity;
    });
    const leafRotValues = [-0.45, 0.32, -0.2, 0.4, -0.45];
    const leafAlphaValues = [0.0, 0.9, 0.9, 0.0];
    this.windLeafLayers.forEach((leaf, i) => {
      const spec = Geometry.windLeaves[i]!;
      const progress = S.normalizedPhase(spec.delay, spec.duration);
      leaf.position = Geometry.windLeafPosition(w, spec, progress);
      const rot = S.sampleLoop(leafRotValues, spec.duration * 0.65, spec.delay, true);
      const leafAlpha = S.sampleLoop(leafAlphaValues, spec.duration, spec.delay, false);
      leaf.transform = CATransform3DMakeRotation(rot, 0, 0, 1);
      leaf.opacity = leafAlpha;
    });

    // Rain planes, droplets & horizon ripples at t = loopEpoch
    const activeRainPlanes = Math.min(5, 3 + Math.max(0, intensity - 1));
    const planeLimit = intensity >= 2 ? 5 : activeRainPlanes;
    for (let index = 0; index < 5; index += 1) {
      const planeAlpha = index < activeRainPlanes ? 1.0 : intensity >= 2 ? 0.45 : 0.0;
      this.rainFarLayers[index]!.opacity = planeAlpha;
      this.rainNearLayers[index]!.opacity = planeAlpha;
      if (index < planeLimit) {
        const farDur = 0.92 + index * 0.08;
        const uFar = S.normalizedPhase(index * 0.19, farDur);
        this.rainFarLayers[index]!.transform = CATransform3DMakeTranslation(
          Geometry.rainCycleDriftX * uFar,
          Geometry.rainCycleHeight * uFar,
          0,
        );
        const nearDur = 0.58 + index * 0.06;
        const uNear = S.normalizedPhase(index * 0.13, nearDur);
        this.rainNearLayers[index]!.transform = CATransform3DMakeTranslation(
          Geometry.rainCycleDriftX * uNear,
          Geometry.rainCycleHeight * uNear,
          0,
        );
      } else {
        this.rainFarLayers[index]!.transform = CATransform3DIdentity;
        this.rainNearLayers[index]!.transform = CATransform3DIdentity;
      }
    }
    const dropKeyTimes = [0.0, 0.34, 1.0];
    const dropAlphaValues = [0.0, 0.85, 0.85, 0.0];
    const dropAlphaKeyTimes = [0.0, 0.16, 0.84, 1.0];
    this.dropletLayers.forEach((drop, i) => {
      const spec = Geometry.droplets[i]!;
      const slideValues = [0.0, 1.2, spec.slideDistance];
      const slideY = S.sampleKeyframes(slideValues, dropKeyTimes, ["easeOut", "easeIn"], spec.duration, spec.delay);
      const beadAlpha = S.sampleKeyframes(dropAlphaValues, dropAlphaKeyTimes, null, spec.duration, spec.delay);
      drop.opacity = beadAlpha;
      drop.transform = CATransform3DMakeTranslation(0, slideY, 0);
    });
    const rippleScaleValues = [0.22, 1.15, 1.15];
    const rippleScaleKeyTimes = [0.0, 0.68, 1.0];
    const rippleAlphaValues = [0.0, 0.86, 0.0, 0.0];
    const rippleAlphaKeyTimes = [0.0, 0.14, 0.68, 1.0];
    this.rippleLayers.forEach((ripple, i) => {
      const spec = Geometry.sillRipples[i]!;
      const scale = S.sampleKeyframes(rippleScaleValues, rippleScaleKeyTimes, ["easeOut", "linear"], spec.duration, spec.delay);
      const rippleAlpha = S.sampleKeyframes(rippleAlphaValues, rippleAlphaKeyTimes, null, spec.duration, spec.delay);
      ripple.opacity = rippleAlpha;
      ripple.transform = CATransform3DMakeScale(scale, scale, 1);
    });
  }

  private applyStaticDollPose(kind: WeatherKind): void {
    // Hanging weather doll pose & expression at t = loopEpoch (frame 0)
    this.dollRoot.opacity = 1.0;
    const swingARad = PortholeWeatherView.baseDollSwingARotation(kind, 0);
    const swingBRad =
      kind === "idle" ? (0.5 * Math.PI) / 180 : kind === "done" ? (0.7 * Math.PI) / 180 : 0.0;
    this.dollSwingA.transform = CATransform3DMakeRotation(swingARad, 0, 0, 1);
    this.dollSwingB.transform = CATransform3DMakeRotation(swingBRad, 0, 0, 1);

    const liftOffsetY = PortholeWeatherView.baseDollSwingBY(kind, 0);
    this.dollSwingB.position = pt(0, liftOffsetY);
    this.dollLift.transform = CATransform3DMakeScale(Geometry.dollScale, Geometry.dollScale, 1);

    this.dollStringLayer.path = kind === "awaiting" ? Geometry.breezeStrings[0]! : Geometry.string;
    this.headCrescentLayer.path =
      kind === "idle"
        ? Geometry.headCrescent
        : kind === "awaiting"
          ? Geometry.breezeHeadCrescent[0]!
          : kind === "done"
            ? Geometry.doneHeadCrescent
            : Geometry.failedHeadCrescent;
    this.eyesLayer.path =
      kind === "idle"
        ? Geometry.eyes
        : kind === "awaiting"
          ? Geometry.breezeEyes[0]!
          : kind === "done"
            ? Geometry.doneEyes
            : Geometry.failedEyes;
    this.ringLayer.path = kind === "awaiting" ? Geometry.breezeRing[0]! : Geometry.ring;

    this.clothLayers.forEach((panel, index) => {
      const item = Geometry.cloth[index]!;
      panel.path =
        kind === "idle" ? item.idle : kind === "awaiting" ? item.breeze[0]! : kind === "done" ? item.done : item.failed;
    });
    this.pleatClipLayer.path = this.clothLayers[0]?.path ?? null;
  }

  // MARK: - Core Animation Loops (Zero Per-Frame Main-Thread Work)

  private installAnimations(cloudPhases: CloudPhases | null = null): void {
    if (!(this.requestedAnimating && this.inWindow && this.bounds.width > 0 && this.bounds.height > 0)) return;
    this.isCurrentlyAnimating = true;
    this.pausedCloudPhases = null;

    const S = PortholeWeatherView;
    const w = this.bounds.width;
    const kind = this.weather.kind;
    const intensity = S.intensityLevel(this.weather);
    const isNight = this.skyPeriod === "night";
    const now = CACurrentMediaTime();

    // 1. Drifting line-art clouds (phase-continuous across pause/resume, resize & duration changes)
    const farDuration = kind === "awaiting" ? 22.0 : 86.0;
    const nearDuration = kind === "awaiting" ? 15.0 : 64.0;
    const resolvedFarPhase = cloudPhases?.far ?? S.cloudPhase(m41(this.cloudFarLayer.transform), w, S.cloudFarMargin);
    const resolvedNearPhase =
      cloudPhases?.near ?? S.cloudPhase(m41(this.cloudNearGroup.transform), w, S.cloudNearMargin);
    this.addCloudLoop(this.cloudFarLayer, w, S.cloudFarMargin, farDuration, resolvedFarPhase, now, kind !== "awaiting");
    this.addCloudLoop(this.cloudNearGroup, w, S.cloudNearMargin, nearDuration, resolvedNearPhase, now, kind !== "awaiting");

    // 2. Chimney smoke curls drifting up slowly (long CA loop)
    for (const curl of this.smokeLayers) {
      curl.transform = CATransform3DIdentity;
    }
    this.smokeLayers.forEach((curl, i) => {
      const spec = Geometry.smokeCurls[i]!;
      const dx = kind === "awaiting" ? spec.breezeDriftX : spec.driftX;
      const dy = kind === "awaiting" ? spec.riseY * 0.72 : spec.riseY;
      const dur = kind === "awaiting" ? spec.duration * 0.55 : spec.duration;
      this.addKeyframeLoop(curl, "transform.translation.x", [0.0, dx * 0.42, dx], dur, spec.delay, false, true);
      this.addKeyframeLoop(curl, "transform.translation.y", [0.0, dy * 0.52, dy], dur, spec.delay, false, true);
      this.addKeyframeLoop(curl, "opacity", [0.0, 0.82, 0.5, 0.0], dur, spec.delay, false, true);
    });

    // 3. Perched birds: occasional small hop on calm wire, or riding wire sway in breeze
    if (kind === "idle" || kind === "done") {
      this.installPerchedBirdLoops();
    }

    // 4. Night star crosses slow staggered twinkle & child window flicker layer (normalized 0...1)
    if (isNight) {
      const starBoost = kind === "done" ? 1.15 : 1.0;
      const starValues = [0.22, 0.94, 0.22].map((v) => Math.min(1.0, v * starBoost));
      this.starLayers.forEach((star, i) => {
        const spec = Geometry.stars[i]!;
        this.addKeyframeLoop(star, "opacity", starValues, spec.duration, spec.delay, true, true);
      });
      const litAnim = new CAKeyframeAnimation("opacity");
      litAnim.values = S.litWindowFlickerValues;
      litAnim.keyTimes = S.litWindowFlickerKeyTimes;
      litAnim.duration = 46.0;
      litAnim.repeatCount = Infinity;
      litAnim.isRemovedOnCompletion = false;
      litAnim.preferredFrameRateRange = CAFrameRateRange(10, 24, 15);
      litAnim.beginTime = this.litWindowFlickerLayer.convertTime(this.loopEpoch) - 6.0;
      this.litWindowFlickerLayer.add(litAnim, "opacity");
    }

    // 5. Doll pendulum sway & state-specific motion
    switch (kind) {
      case "idle":
        this.addKeyframeLoop(this.dollSwingA, "transform.rotation.z", [-2.2, 2.2, -2.2].map(deg), 5.0, 0, true, true);
        this.addKeyframeLoop(this.dollSwingB, "transform.rotation.z", [0.5, -0.5, 0.5].map(deg), 6.4, 0, true, true);
        break;

      case "awaiting": {
        // Wider downwind swing, string tug, fluttering cloth, swaying wire & wind-riding birds
        this.addKeyframeLoop(this.dollSwingA, "transform.rotation.z", [-4.0, -11.5, -5.5, -10.0, -4.0].map(deg), 3.2, 0, true);
        this.addKeyframeLoop(this.dollSwingB, "transform.rotation.z", [0.0, -1.8, 0.8, -1.2, 0.0].map(deg), 2.3, 0, true);
        this.addKeyframeLoop(this.dollSwingB, "position.y", [0.2, 1.5, 0.5, 1.2, 0.2], 3.2, 0, true);
        this.addKeyframeLoop(
          this.dollStringLayer,
          "path",
          [...Geometry.breezeStrings, Geometry.breezeStrings[0]!],
          3.2,
          0,
          true,
          true,
        );
        this.clothLayers.forEach((panel, index) => {
          const frames = Geometry.cloth[index]!.breeze;
          this.addKeyframeLoop(panel, "path", [...frames, frames[0]!], 3.2, 0, true, true);
        });
        const bodyFrames = Geometry.cloth[0]!.breeze;
        this.addKeyframeLoop(this.pleatClipLayer, "path", [...bodyFrames, bodyFrames[0]!], 3.2, 0, true, true);
        this.addKeyframeLoop(
          this.headCrescentLayer,
          "path",
          [...Geometry.breezeHeadCrescent, Geometry.breezeHeadCrescent[0]!],
          3.2,
          0,
          true,
          true,
        );
        this.addKeyframeLoop(this.eyesLayer, "path", [...Geometry.breezeEyes, Geometry.breezeEyes[0]!], 3.2, 0, true, true);

        const wires = Geometry.telegraphWires(w);
        this.addKeyframeLoop(this.telegraphWireLayer, "path", [...wires.breeze, wires.breeze[0]!], 2.9, 0, true, true);

        const leftPts = Geometry.upperWirePositions(w, Geometry.birdLeftT).breeze;
        const rightPts = Geometry.upperWirePositions(w, Geometry.birdRightT).breeze;
        const leftLoop = [...leftPts, leftPts[0]!];
        const rightLoop = [...rightPts, rightPts[0]!];
        this.addKeyframeLoop(this.birdLeftLayer, "position.x", leftLoop.map((p) => p.x), 2.9, 0, true, true);
        this.addKeyframeLoop(this.birdLeftLayer, "position.y", leftLoop.map((p) => p.y), 2.9, 0, true, true);
        this.addKeyframeLoop(this.birdRightLayer, "position.x", rightLoop.map((p) => p.x), 2.9, 0, true, true);
        this.addKeyframeLoop(this.birdRightLayer, "position.y", rightLoop.map((p) => p.y), 2.9, 0, true, true);

        const activeStreakCount = Math.min(this.windStreakLayers.length, 4 + Math.max(0, intensity - 1));
        for (let index = 0; index < activeStreakCount; index += 1) {
          const streak = this.windStreakLayers[index]!;
          const spec = Geometry.windStreaks[index]!;
          const startX = -64.0 + w * spec.startOffsetNorm * 0.25;
          const endX = w + 24.0;
          streak.position = pt(0, spec.y);
          this.addKeyframeLoop(streak, "position.x", [startX, endX], spec.duration, spec.delay, false);
          this.addKeyframeLoop(
            streak,
            "opacity",
            [0.0, spec.peakOpacity, spec.peakOpacity * 0.85, 0.0],
            spec.duration,
            spec.delay,
            false,
          );
        }

        this.windLeafLayers.forEach((leaf, i) => {
          const spec = Geometry.windLeaves[i]!;
          const flight = new CAKeyframeAnimation("position");
          flight.path = Geometry.windLeafRoutePath(w, spec);
          flight.duration = spec.duration;
          flight.repeatCount = Infinity;
          flight.isRemovedOnCompletion = false;
          flight.preferredFrameRateRange = CAFrameRateRange(24, 30, 30);
          flight.beginTime = leaf.convertTime(this.loopEpoch) - spec.delay;
          leaf.add(flight, "position");

          this.addKeyframeLoop(leaf, "transform.rotation.z", [-0.45, 0.32, -0.2, 0.4, -0.45], spec.duration * 0.65, spec.delay, true);
          this.addKeyframeLoop(leaf, "opacity", [0.0, 0.9, 0.9, 0.0], spec.duration, spec.delay, false);
        });
        break;
      }

      case "done":
        // Cheerful gentle doll sway + daytime corona/sunbeam loops or nighttime halo breathing
        this.addKeyframeLoop(this.dollSwingA, "transform.rotation.z", [-3.0, 2.6, -3.0].map(deg), 4.4, 0, true, true);
        this.addKeyframeLoop(this.dollSwingB, "transform.rotation.z", [0.7, -0.7, 0.7].map(deg), 5.6, 0, true, true);
        this.addKeyframeLoop(this.dollSwingB, "position.y", [0.0, -0.8, 0.0], 4.4, 0, true, true);

        if (isNight) {
          this.addKeyframeLoop(
            this.moonlightGlow,
            "transform.scale",
            S.moonlightHaloScales,
            S.moonlightHaloDuration,
            S.moonlightHaloDelay,
            true,
            true,
          );
        } else {
          this.addKeyframeLoop(this.sunTicksLayer, "transform.rotation.z", [0.0, Math.PI * 2.0], 60.0, 0, false, true);

          this.sunRayContainers.forEach((container, i) => {
            const spec = Geometry.sunRays[i]!;
            const a0 = spec.baseAngle - spec.sweepDelta;
            const a1 = spec.baseAngle + spec.sweepDelta;
            this.addKeyframeLoop(container, "transform.rotation.z", [a0, a1, a0], spec.duration, spec.delay, true, true);
            this.addKeyframeLoop(container, "opacity", [0.72, 1.0, 0.72], spec.duration * 0.72, spec.delay, true, true);
          });
        }
        break;

      case "failed": {
        // Dampened heavy droop sway + 2-plane parallax slanted rain + sliding droplets + horizon ripples
        this.addKeyframeLoop(this.dollSwingA, "transform.rotation.z", [4.1, 6.0, 4.1].map(deg), 5.8, 0, true, true);

        const cycleDX = Geometry.rainCycleDriftX;
        const cycleDY = Geometry.rainCycleHeight;
        const activeRainPlanes = Math.min(5, 3 + Math.max(0, intensity - 1));
        const planeLimit = intensity >= 2 ? 5 : activeRainPlanes;

        for (let index = 0; index < planeLimit; index += 1) {
          const farLayer = this.rainFarLayers[index]!;
          const farDurationRain = 0.92 + index * 0.08;
          this.addRainTranslationLoop(farLayer, cycleDX, cycleDY, farDurationRain, index * 0.19);

          const nearLayer = this.rainNearLayers[index]!;
          const nearDurationRain = 0.58 + index * 0.06;
          this.addRainTranslationLoop(nearLayer, cycleDX, cycleDY, nearDurationRain, index * 0.13);
        }

        for (const drop of this.dropletLayers) {
          drop.transform = CATransform3DIdentity;
        }
        this.dropletLayers.forEach((drop, i) => {
          const spec = Geometry.droplets[i]!;
          const slide = new CAKeyframeAnimation("transform.translation.y");
          slide.values = [0.0, 1.2, spec.slideDistance];
          slide.keyTimes = [0.0, 0.34, 1.0];
          slide.timingFunctions = [CAMediaTimingFunction.named("easeOut"), CAMediaTimingFunction.named("easeIn")];
          slide.duration = spec.duration;
          slide.repeatCount = Infinity;
          slide.isRemovedOnCompletion = false;
          slide.preferredFrameRateRange = CAFrameRateRange(20, 30, 24);
          slide.beginTime = drop.convertTime(this.loopEpoch) - spec.delay;
          drop.add(slide, "slideY");

          const fade = new CAKeyframeAnimation("opacity");
          fade.values = [0.0, 0.85, 0.85, 0.0];
          fade.keyTimes = [0.0, 0.16, 0.84, 1.0];
          fade.duration = spec.duration;
          fade.repeatCount = Infinity;
          fade.isRemovedOnCompletion = false;
          fade.preferredFrameRateRange = CAFrameRateRange(20, 30, 24);
          fade.beginTime = drop.convertTime(this.loopEpoch) - spec.delay;
          drop.add(fade, "beadFade");
        });

        for (const ripple of this.rippleLayers) {
          ripple.transform = CATransform3DIdentity;
        }
        this.rippleLayers.forEach((ripple, i) => {
          const spec = Geometry.sillRipples[i]!;
          const expand = new CAKeyframeAnimation("transform.scale");
          expand.values = [0.22, 1.15, 1.15];
          expand.keyTimes = [0.0, 0.68, 1.0];
          expand.timingFunctions = [CAMediaTimingFunction.named("easeOut"), CAMediaTimingFunction.named("linear")];
          expand.duration = spec.duration;
          expand.repeatCount = Infinity;
          expand.isRemovedOnCompletion = false;
          expand.preferredFrameRateRange = CAFrameRateRange(20, 30, 24);
          expand.beginTime = ripple.convertTime(this.loopEpoch) - spec.delay;
          ripple.add(expand, "expand");

          const rippleFade = new CAKeyframeAnimation("opacity");
          rippleFade.values = [0.0, 0.86, 0.0, 0.0];
          rippleFade.keyTimes = [0.0, 0.14, 0.68, 1.0];
          rippleFade.duration = spec.duration;
          rippleFade.repeatCount = Infinity;
          rippleFade.isRemovedOnCompletion = false;
          rippleFade.preferredFrameRateRange = CAFrameRateRange(20, 30, 24);
          rippleFade.beginTime = ripple.convertTime(this.loopEpoch) - spec.delay;
          ripple.add(rippleFade, "rippleFade");
        });
        break;
      }
    }
  }

  private installPerchedBirdLoops(): void {
    const lowRange = CAFrameRateRange(12, 24, 18);

    // Left bird: subtle occasional head/tail tilt
    const bob = new CAKeyframeAnimation("transform.rotation.z");
    bob.values = [0.0, 0.0, 0.09, 0.0, -0.05, 0.0, 0.0];
    bob.keyTimes = [0.0, 0.38, 0.42, 0.47, 0.51, 0.55, 1.0];
    bob.duration = 9.8;
    bob.repeatCount = Infinity;
    bob.isRemovedOnCompletion = false;
    bob.preferredFrameRateRange = lowRange;
    bob.beginTime = this.birdLeftLayer.convertTime(this.loopEpoch) - 1.5;
    this.birdLeftLayer.add(bob, "birdBob");

    // Right bird: small occasional two-step hop along the wire (12.6s loop)
    const hopTimes = [0.0, 0.72, 0.755, 0.79, 0.85, 0.885, 0.92, 1.0];
    const hopDuration = 12.6;
    const hopStart = this.birdRightLayer.convertTime(this.loopEpoch) - 3.2;

    const hopX = new CAKeyframeAnimation("transform.translation.x");
    hopX.values = [0.0, 0.0, 1.2, 2.3, 2.3, 1.1, 0.0, 0.0];
    hopX.keyTimes = hopTimes;
    hopX.duration = hopDuration;
    hopX.repeatCount = Infinity;
    hopX.isRemovedOnCompletion = false;
    hopX.preferredFrameRateRange = lowRange;
    hopX.beginTime = hopStart;
    this.birdRightLayer.add(hopX, "hopX");

    const hopY = new CAKeyframeAnimation("transform.translation.y");
    hopY.values = [0.0, 0.0, -2.2, 0.12, 0.12, -1.9, 0.0, 0.0];
    hopY.keyTimes = hopTimes;
    hopY.duration = hopDuration;
    hopY.repeatCount = Infinity;
    hopY.isRemovedOnCompletion = false;
    hopY.preferredFrameRateRange = lowRange;
    hopY.beginTime = hopStart;
    this.birdRightLayer.add(hopY, "hopY");

    const hopTilt = new CAKeyframeAnimation("transform.rotation.z");
    hopTilt.values = [0.0, 0.0, -0.14, 0.04, 0.04, 0.12, 0.0, 0.0];
    hopTilt.keyTimes = hopTimes;
    hopTilt.duration = hopDuration;
    hopTilt.repeatCount = Infinity;
    hopTilt.isRemovedOnCompletion = false;
    hopTilt.preferredFrameRateRange = lowRange;
    hopTilt.beginTime = hopStart;
    this.birdRightLayer.add(hopTilt, "hopTilt");
  }

  private addCloudLoop(
    target: CALayer,
    w: number,
    margin: number,
    duration: number,
    phase: number,
    now: number,
    lowRate: boolean,
  ): void {
    target.transform = CATransform3DIdentity;
    const anim = new CAKeyframeAnimation("transform.translation.x");
    anim.values = [-margin, w + margin];
    anim.keyTimes = [0.0, 1.0];
    anim.timingFunctions = [CAMediaTimingFunction.named("linear")];
    anim.duration = duration;
    anim.repeatCount = Infinity;
    anim.isRemovedOnCompletion = false;
    anim.preferredFrameRateRange = lowRate ? CAFrameRateRange(15, 30, 20) : CAFrameRateRange(24, 30, 30);
    anim.beginTime = target.convertTime(now) - phase * duration;
    target.add(anim, "transform.translation.x");
  }

  private addKeyframeLoop(
    target: CALayer,
    keyPath: string,
    values: readonly AnimValue[],
    duration: number,
    delay = 0,
    eased: boolean,
    lowRate = false,
  ): void {
    if (values.length < 2) return;
    const anim = new CAKeyframeAnimation(keyPath);
    anim.values = values;
    anim.keyTimes = values.map((_, i) => i / (values.length - 1));
    const timing = CAMediaTimingFunction.named(eased ? "easeInEaseOut" : "linear");
    anim.timingFunctions = values.slice(1).map(() => timing);
    anim.duration = duration;
    anim.repeatCount = Infinity;
    anim.isRemovedOnCompletion = false;
    anim.preferredFrameRateRange = lowRate ? CAFrameRateRange(15, 30, 20) : CAFrameRateRange(24, 30, 30);
    anim.beginTime = target.convertTime(this.loopEpoch) - delay;
    target.add(anim, keyPath);
  }

  private addRainTranslationLoop(target: CALayer, dx: number, dy: number, duration: number, delay: number): void {
    target.transform = CATransform3DIdentity;
    const from: Transform3D = CATransform3DIdentity;
    const to: Transform3D = CATransform3DMakeTranslation(dx, dy, 0);
    const anim = new CABasicAnimation("transform");
    anim.fromValue = from;
    anim.toValue = to;
    anim.duration = duration;
    anim.repeatCount = Infinity;
    anim.isRemovedOnCompletion = false;
    anim.timingFunction = CAMediaTimingFunction.named("linear");
    anim.preferredFrameRateRange = CAFrameRateRange(24, 30, 30);
    anim.beginTime = target.convertTime(this.loopEpoch) - delay;
    target.add(anim, "rainFall");
  }

  private addCrossfade(target: CALayer, keyPath: string, from: AnimValue, to: AnimValue, duration: number): void {
    const anim = new CABasicAnimation(keyPath);
    anim.fromValue = from;
    anim.toValue = to;
    anim.duration = duration;
    anim.isRemovedOnCompletion = true;
    anim.timingFunction = CAMediaTimingFunction.named("easeInEaseOut");
    target.add(anim, `fade-${keyPath}`);
  }

  private addAdditiveTransition(target: CALayer, keyPath: string, key: string, fromDelta: number, duration: number): void {
    const anim = new CABasicAnimation(keyPath);
    anim.isAdditive = true;
    anim.fromValue = fromDelta;
    anim.toValue = 0.0;
    anim.duration = duration;
    anim.isRemovedOnCompletion = true;
    anim.timingFunction = CAMediaTimingFunction.named("easeInEaseOut");
    target.add(anim, key);
  }

  private addPauseResumeFade(snapshot: LayerSnapshot | null): void {
    const fade = new CATransition();
    fade.type = "fade";
    fade.duration = 0.25;
    fade.timingFunction = CAMediaTimingFunction.named("easeInEaseOut");
    fade.isRemovedOnCompletion = true;
    fade.snapshot = snapshot;
    this.scene.add(fade, "pauseResumeFade");
  }

  private get hasActiveLoopAnimations(): boolean {
    if (!this.isCurrentlyAnimating) return false;
    return (
      this.cloudFarLayer.animation("transform.translation.x") !== undefined &&
      this.dollSwingA.animation("transform.rotation.z") !== undefined
    );
  }

  private static readonly preservedCrossfadeKeys = new Set<string>([
    "fade-colors",
    "fade-opacity",
    "fade-strokeColor",
    "fade-fillColor",
    "stateFade",
    "crossfade-rotation",
    "crossfade-positionY",
    "crossfade-positionX",
    "pauseResumeFade",
    "appearanceFade",
  ]);

  private stopAllAnimations(): void {
    this.isCurrentlyAnimating = false;
    this.removeAnimationsRecursively(this.layer, false);
  }

  private stopLoopAnimations(): void {
    this.isCurrentlyAnimating = false;
    this.removeAnimationsRecursively(this.layer, true);
  }

  private removeAnimationsRecursively(target: CALayer, preservingCrossfades: boolean): void {
    if (preservingCrossfades) {
      for (const key of target.animationKeys() ?? []) {
        if (!PortholeWeatherView.preservedCrossfadeKeys.has(key)) target.removeAnimation(key);
      }
    } else {
      target.removeAllAnimations();
    }
    if (target.mask) {
      this.removeAnimationsRecursively(target.mask, preservingCrossfades);
    }
    for (const child of target.sublayers) {
      this.removeAnimationsRecursively(child, preservingCrossfades);
    }
  }

  // MARK: - Cloud Phase Continuity & Exact Loop Sampling

  private static readonly cloudFarDefaultPhase = 0.28;
  private static readonly cloudNearDefaultPhase = 0.56;
  private static readonly cloudFarMargin = 48.0;
  private static readonly cloudNearMargin = 60.0;
  private static readonly moonlightHaloScales = [0.92, 1.08, 0.92];
  private static readonly moonlightHaloDuration = 5.2;
  private static readonly moonlightHaloDelay = 1.3;
  private static readonly litWindowFlickerValues = [0.9565, 1.0, 0.913, 0.0, 0.0, 0.9565];
  private static readonly litWindowFlickerKeyTimes = [0.0, 0.28, 0.54, 0.6, 0.92, 1.0];

  private captureCloudPhases(referenceWidth?: number): CloudPhases | null {
    const refW = referenceWidth ?? this.lastLayoutSize?.width ?? 0;
    if (!(this.isConfigured && refW > 0)) {
      return this.pausedCloudPhases;
    }
    if (!this.isCurrentlyAnimating && this.pausedCloudPhases) {
      return this.pausedCloudPhases;
    }
    const now = CACurrentMediaTime();
    const farAnimated = this.isCurrentlyAnimating || (this.cloudFarLayer.animationKeys()?.length ?? 0) > 0;
    const nearAnimated = this.isCurrentlyAnimating || (this.cloudNearGroup.animationKeys()?.length ?? 0) > 0;
    const farX = farAnimated ? this.cloudFarLayer.presentation(now).transform.tx : m41(this.cloudFarLayer.transform);
    const nearX = nearAnimated
      ? this.cloudNearGroup.presentation(now).transform.tx
      : m41(this.cloudNearGroup.transform);
    return {
      far: PortholeWeatherView.cloudPhase(farX, refW, PortholeWeatherView.cloudFarMargin),
      near: PortholeWeatherView.cloudPhase(nearX, refW, PortholeWeatherView.cloudNearMargin),
    };
  }

  private static cloudPhase(x: number, w: number, margin: number): number {
    const span = w + margin * 2;
    if (!(span > 0)) return 0;
    let phase = (x + margin) / span;
    phase = truncatingRemainder(phase, 1.0);
    if (phase < 0) phase += 1.0;
    return phase;
  }

  private static cloudX(phase: number, w: number, margin: number): number {
    return -margin + (w + margin * 2) * phase;
  }

  private static presentationRotationZ(target: CALayer): number {
    return target.presentation(CACurrentMediaTime()).transform.rotation;
  }

  static baseDollSwingARotation(kind: WeatherKind, elapsed: number): number {
    const S = PortholeWeatherView;
    switch (kind) {
      case "idle":
        return S.sampleLoop([-2.2, 2.2, -2.2].map(deg), 5.0, elapsed, true);
      case "awaiting":
        return S.sampleLoop([-4.0, -11.5, -5.5, -10.0, -4.0].map(deg), 3.2, elapsed, true);
      case "done":
        return S.sampleLoop([-3.0, 2.6, -3.0].map(deg), 4.4, elapsed, true);
      case "failed":
        return S.sampleLoop([4.1, 6.0, 4.1].map(deg), 5.8, elapsed, true);
    }
  }

  static baseDollSwingBY(kind: WeatherKind, elapsed: number): number {
    const S = PortholeWeatherView;
    switch (kind) {
      case "idle":
        return 0.0;
      case "awaiting":
        return S.sampleLoop([0.2, 1.5, 0.5, 1.2, 0.2], 3.2, elapsed, true);
      case "done":
        return S.sampleLoop([0.0, -0.8, 0.0], 4.4, elapsed, true);
      case "failed":
        return 1.2;
    }
  }

  static normalizedPhase(delay: number, duration: number): number {
    if (!(duration > 0)) return 0;
    let u = truncatingRemainder(delay / duration, 1.0);
    if (u < 0) u += 1.0;
    return u;
  }

  static sampleLoop(values: readonly number[], duration: number, delay: number, eased: boolean): number {
    if (values.length < 2) return values[0] ?? 0;
    const keyTimes = values.map((_, i) => i / (values.length - 1));
    const timings: SegmentTiming[] = values.slice(1).map(() => (eased ? "easeInEaseOut" : "linear"));
    return PortholeWeatherView.sampleKeyframes(values, keyTimes, timings, duration, delay);
  }

  static sampleKeyframes(
    values: readonly number[],
    keyTimes: readonly number[],
    timings: readonly SegmentTiming[] | null,
    duration: number,
    delay: number,
  ): number {
    if (!(values.length >= 2 && values.length === keyTimes.length)) return values[0] ?? 0;
    const u = PortholeWeatherView.normalizedPhase(delay, duration);
    for (let index = 1; index < keyTimes.length; index += 1) {
      if (!(u <= keyTimes[index]!)) continue;
      const t0 = keyTimes[index - 1]!;
      const t1 = keyTimes[index]!;
      const span = t1 - t0;
      const raw = span > 1e-9 ? (u - t0) / span : 0;
      const timing: SegmentTiming = timings && index - 1 < timings.length ? timings[index - 1]! : "linear";
      const f = SegmentTiming.evaluate(timing, raw);
      return values[index - 1]! + (values[index]! - values[index - 1]!) * f;
    }
    return values[values.length - 1] ?? 0;
  }

  // MARK: - Coarse 10-Minute Sky Period Timer & System Time Observers

  private updateSkyTimer(): void {
    if (!(this.inWindow && this.clockOverride === null)) {
      this.stopSkyTimer();
      return;
    }
    if (this.skyTimer !== null || typeof setInterval === "undefined") return;
    this.skyTimer = setInterval(() => this.reevaluateSkyPeriod(), 600_000);
  }

  private stopSkyTimer(): void {
    if (this.skyTimer !== null) clearInterval(this.skyTimer);
    this.skyTimer = null;
  }

  private readonly handleSystemTimeNotification = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    this.reevaluateSkyPeriod();
  };

  private startSystemTimeObservers(): void {
    if (this.isObservingSystemTime || typeof window === "undefined") return;
    this.isObservingSystemTime = true;
    // Waking the machine, a clock or time-zone change all surface as the window
    // regaining focus or visibility in Chromium.
    window.addEventListener("focus", this.handleSystemTimeNotification);
    document.addEventListener("visibilitychange", this.handleSystemTimeNotification);
  }

  private stopSystemTimeObservers(): void {
    if (!this.isObservingSystemTime || typeof window === "undefined") return;
    this.isObservingSystemTime = false;
    window.removeEventListener("focus", this.handleSystemTimeNotification);
    document.removeEventListener("visibilitychange", this.handleSystemTimeNotification);
  }

  private transitionSkyPeriod(nextPeriod: SkyPeriod): void {
    this.skyPeriod = nextPeriod;
    if (this.hasActiveLoopAnimations) {
      const now0 = CACurrentMediaTime();
      const cloudPhases = this.captureCloudPhases();
      const oldWash = this.timeWashLayer.presentation(now0).colors ?? this.timeWashLayer.colors;
      const fadeTargets = this.crossfadeStateLayers;
      const oldOpacities = fadeTargets.map((l) => l.presentation(now0).opacity);
      const oldHaloTransform = this.moonlightGlow.presentation(now0).transform;
      const wasHaloVisible = this.moonlightGlow.presentation(now0).opacity > 0.01;
      this.stopAllAnimations();
      this.refreshAppearanceAndColors(null);
      this.applyStaticPose();
      if (wasHaloVisible && this.moonlightGlow.opacity === 0) {
        this.moonlightGlow.transform = oldHaloTransform;
      }
      this.installAnimations(cloudPhases);
      const newWash = this.timeWashLayer.colors;
      if (oldWash && newWash) {
        this.addCrossfade(this.timeWashLayer, "colors", oldWash, newWash, 0.6);
      }
      fadeTargets.forEach((target, i) => {
        const oldOpacity = oldOpacities[i]!;
        if (Math.abs(oldOpacity - target.opacity) > 0.01) {
          this.addCrossfade(target, "opacity", oldOpacity, target.opacity, 0.6);
        }
      });
    } else {
      if (this.isCurrentlyAnimating) {
        this.stopAllAnimations();
      }
      this.refreshAppearanceAndColors(null);
      this.applyStaticPose();
      if (this.requestedAnimating && this.inWindow && this.bounds.width > 0 && this.bounds.height > 0) {
        if (this.loopEpoch === 0) this.loopEpoch = CACurrentMediaTime();
        this.installAnimations(this.pausedCloudPhases);
      }
    }
    this.host?.setNeedsDisplay();
  }

  private reevaluateSkyPeriod(): void {
    const nextPeriod = resolveSkyPeriod(this.clockOverride ?? new Date());
    if (nextPeriod === this.skyPeriod) return;
    this.transitionSkyPeriod(nextPeriod);
  }

  private handleClockOverrideChange(): void {
    this.updateSkyTimer();
    this.reevaluateSkyPeriod();
  }

  // MARK: - Helpers

  static intensityLevel(weather: HeroWeather): number {
    switch (weather.kind) {
      case "idle":
        return 0;
      case "awaiting":
        return Math.min(Math.max(weather.count, 1), 3);
      case "done":
        return Math.min(Math.max(weather.count, 1), 3);
      case "failed":
        return Math.min(Math.max(weather.count, 1), 4);
    }
  }
}

function sameDate(a: Date | null, b: Date | null): boolean {
  if (a === null || b === null) return a === b;
  return a.getTime() === b.getTime();
}
