import type { Unit, TimeZone } from "./scale";

export type AxisSide = "left" | "right";

export interface AxisOptions {
  unit?: Unit; min?: number | null; max?: number | null;
  softMin?: number; softMax?: number;
}

export interface SeriesOptions {
  label: string; color?: string; width?: number; fill?: number | boolean;
  dash?: number[]; step?: boolean; spanGaps?: boolean; show?: boolean;
  unit?: Unit; axis?: AxisSide;
}

export interface Threshold {
  value: number; color?: string; label?: string; dash?: number[]; axis?: AxisSide;
}

export interface Annotation {
  time: number; end?: number; label?: string; color?: string;
}

export interface ChartColors {
  background?: string; text?: string; muted?: string; grid?: string;
  cursor?: string; selection?: string; error?: string; palette?: readonly string[];
}

export interface ChartTheme {
  background: string | null; text: string; muted: string; grid: string;
  cursor: string; selection: string; error?: string; surface: string;
  palette: readonly string[]; fontFamily: string; fontSize: number;
}

/** Shared appearance and container props across all chart/telemetry components. */
export interface CommonChartProps<Style = unknown> {
  colors?: ChartColors; fontFamily?: string; fontSize?: number;
  style?: Style; class?: string; testID?: string; accessibilityLabel?: string;
}

export interface ResolvedSeries {
  index: number; label: string; color: string; width: number; fill: number;
  dash: number[] | null; step: boolean; spanGaps: boolean; show: boolean;
  unit: Unit | undefined; axis: AxisSide;
}

export interface CursorInfo {
  index: number; time: number;
  values: { label: string; color: string; value: number; text: string; show: boolean }[];
}

export type { Unit, TimeZone };
