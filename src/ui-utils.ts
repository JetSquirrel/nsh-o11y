/**
 * Shared internal UI helpers for the canvas-based observability components:
 * theme resolution, RAF-coalesced dual-canvas frame scheduling, spatial double-tap
 * detection, sticky pointer/touch mode tracking, and typed Canvas 2D context adaptation.
 */
import {
  Path2D,
  cleanup,
  computed,
  signal,
  type Accessor,
  type GestureResponderEvent,
} from "nsh";
import type { Ctx2D } from "./render";
import { resolveTheme } from "./theme";
import type { ChartColors, ChartTheme } from "./types";

/** Shared PathFactory for NSH Canvas 2D rendering. */
export const PATH = (d: string) => new Path2D(d);

/** Maximum interval (ms) between two taps to qualify as a double-tap. */
export const DOUBLE_CLICK_MS = 350;

/** Adapts NSH's `<Canvas>` draw context to our headless `Ctx2D` interface in one place. */
export function asCtx2D(cx: unknown): Ctx2D {
  return cx as Ctx2D;
}

/** Reactive theme derived from component color/font props and NSH's color scheme/tokens. */
export function useTheme(props: { colors?: ChartColors; fontFamily?: string; fontSize?: number }): Accessor<ChartTheme> {
  return computed<ChartTheme>(() => resolveTheme(props.colors, props.fontFamily, props.fontSize));
}

export interface FrameScheduler {
  readonly plotFrame: Accessor<number>;
  readonly overlayFrame: Accessor<number>;
  /** Schedules both plot and overlay redraws on the next animation frame. */
  invalidatePlot(): void;
  /** Schedules an overlay-only redraw on the next animation frame. */
  invalidateOverlay(): void;
}

/**
 * Coalesces plot and overlay redraws to at most one animation frame.
 * Updating both signals here avoids synchronously mutating `overlayFrame` inside plot `draw()`.
 */
export function useFrameScheduler(onPlotFrame?: () => void): FrameScheduler {
  const plotFrame = signal(0);
  const overlayFrame = signal(0);
  let plotDirty = false;
  let overlayDirty = false;
  let raf: number | undefined;

  const loop = () => {
    raf = undefined;
    const doPlot = plotDirty;
    const doOverlay = overlayDirty || doPlot;
    plotDirty = false;
    overlayDirty = false;
    if (doPlot) {
      onPlotFrame?.();
      plotFrame.update((n) => n + 1);
    }
    if (doOverlay) {
      overlayFrame.update((n) => n + 1);
    }
  };

  const wake = () => {
    if (raf === undefined) raf = requestAnimationFrame(loop);
  };

  cleanup(() => {
    if (raf !== undefined) cancelAnimationFrame(raf);
    raf = undefined;
  });

  return {
    plotFrame,
    overlayFrame,
    invalidatePlot() {
      plotDirty = true;
      wake();
    },
    invalidateOverlay() {
      overlayDirty = true;
      wake();
    },
  };
}

export interface DoubleTapTracker {
  /** Records a tap at `(x, y)` and returns true if it completes a double-tap within time and distance bounds. */
  tap(x: number, y: number): boolean;
  reset(): void;
}

/** Spatial + temporal double-tap detector (avoids spurious resets when tapping two distinct targets quickly). */
export function createDoubleTap(ms = DOUBLE_CLICK_MS, maxDist = 8): DoubleTapTracker {
  let prev: { time: number; x: number; y: number } | null = null;
  return {
    tap(x: number, y: number) {
      const now = Date.now();
      if (prev && now - prev.time < ms && Math.hypot(x - prev.x, y - prev.y) <= maxDist) {
        prev = null;
        return true;
      }
      prev = { time: now, x, y };
      return false;
    },
    reset() {
      prev = null;
    },
  };
}

export interface InputModeTracker {
  /** Called on mouse hover: switches to mouse mode without a wall-clock timeout. */
  onMouse(): void;
  /** Returns whether a gesture event should be treated as touch input. */
  isTouch(ev?: GestureResponderEvent): boolean;
}

/**
 * Sticky pointer-mode tracker: stays in mouse mode after any mouse hover (unlike a 1.5s timeout
 * that misclassifies stationary desktop mice as fingers), switching back on multi-touch.
 */
export function createInputMode(): InputModeTracker {
  let hasMouse = false;
  return {
    onMouse() {
      hasMouse = true;
    },
    isTouch(ev?: GestureResponderEvent) {
      if (ev) {
        if (ev.touches.length >= 2) {
          hasMouse = false;
          return true;
        }
        const m = ev.modifiers;
        if (m && (m.shift || m.control || m.alt || m.platform)) {
          hasMouse = true;
          return false;
        }
      }
      return !hasMouse;
    },
  };
}
