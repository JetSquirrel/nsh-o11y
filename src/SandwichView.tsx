/**
 * `<SandwichView>`: one function of a profile, with what called it above and what it called below. The
 * callers are a flame growing up into the function (its root, at the bottom, is the function); the callees
 * an icicle hanging from it, its calls from every place merged. A function that shows up as many narrow
 * frames in the full flame graph (an allocator, a lock, JSON) reads here as two whole trees.
 */
import { Text, View, computed, untracked, type ViewStyle } from "nsh";
import { FlameGraph } from "./FlameGraph";
import { normalizeProfile, sandwichProfile, type ProfileNode, type ProfileTreeInput } from "./profile";
import { formatValue, type Unit } from "./scale";
import type { ChartColors } from "./types";

export interface SandwichViewProps {
  /** The whole profile, as `FlameGraph` takes it. */
  profile: ProfileNode | string | ProfileTreeInput;
  /** The function in the middle, by its frame name. */
  fn: string;
  unit?: Unit;
  rowHeight?: number;
  colorBy?: "module" | "name";
  colors?: ChartColors;
  fontFamily?: string;
  fontSize?: number;
  /** A frame in either half was zoomed to. */
  onSelect?: (node: ProfileNode) => void;
  style?: ViewStyle;
  class?: string;
  testID?: string;
}

const EMPTY_PROFILE: ProfileNode = { name: "all", value: 0, self: 0, children: [], parent: null, depth: 0 };

export function SandwichView(props: SandwichViewProps) {
  const root = computed<ProfileNode>(() => {
    const p = props.profile;
    return untracked(() => normalizeProfile(p)) ?? EMPTY_PROFILE;
  });
  const parts = computed(() => sandwichProfile(root(), props.fn));
  const hasParts = computed(() => parts() !== null);
  const share = () => {
    const s = parts();
    return s ? `${formatValue(s.callees.value, props.unit ?? "short")} · ${((s.callees.value / (root().value || 1)) * 100).toFixed(1)}% of the total` : "";
  };

  return (
    <View style={{ flexDirection: "column", gap: 4, ...props.style }} class={props.class} testID={props.testID}>
      {hasParts() ? (
        <View style={{ flex: 1, gap: 4 }}>
          <Text class="text-xs text-muted-foreground">Callers ↑</Text>
          <FlameGraph
            testID={props.testID ? `${props.testID}-callers` : undefined}
            profile={parts()?.callers ?? EMPTY_PROFILE}
            direction="up"
            toolbar={false}
            unit={props.unit}
            rowHeight={props.rowHeight}
            colorBy={props.colorBy}
            colors={props.colors}
            fontFamily={props.fontFamily}
            fontSize={props.fontSize}
            onSelect={props.onSelect}
            accessibilityLabel={`Callers of ${props.fn}`}
            style={{ flex: 1 }}
          />
          <View class="flex-row items-center" style={{ gap: 8 }}>
            <Text class="font-mono text-xs font-medium text-foreground" style={{ flex: 1, numberOfLines: 1, textOverflow: "ellipsis-start" }}>
              {props.fn}
            </Text>
            <Text class="text-xs text-muted-foreground" testID={props.testID ? `${props.testID}-total` : undefined}>
              {share()}
            </Text>
          </View>
          <FlameGraph
            testID={props.testID ? `${props.testID}-callees` : undefined}
            profile={parts()?.callees ?? EMPTY_PROFILE}
            direction="down"
            toolbar={false}
            unit={props.unit}
            rowHeight={props.rowHeight}
            colorBy={props.colorBy}
            colors={props.colors}
            fontFamily={props.fontFamily}
            fontSize={props.fontSize}
            onSelect={props.onSelect}
            accessibilityLabel={`Called by ${props.fn}`}
            style={{ flex: 1 }}
          />
          <Text class="text-xs text-muted-foreground">Callees ↓</Text>
        </View>
      ) : (
        <Text class="text-sm text-muted-foreground">{`No frame named ${props.fn}`}</Text>
      )}
    </View>
  );
}
