/**
 * A chart that shows its visible range's span: for `input.test.tsx`, which tells a pan (the span stays) from a zoom
 * (it shrinks).
 */
import { mount, signal, Text, View } from "nsh";
import { TimeSeriesChart } from "nsh-o11y";

const x = Array.from({ length: 600 }, (_, i) => 1_700_000_000_000 + i * 1000);
const ys = [x.map((_, i) => 50 + Math.sin(i / 25) * 20)];

function App() {
  const span = signal("full");
  return (
    <View style={{ flex: 1, padding: 16, gap: 12 }}>
      <Text testID="span">{span()}</Text>
      <TimeSeriesChart
        testID="input" data={{ x, ys }} series={[{ label: "load" }]} style={{ flex: 1 }}
        onRangeChange={(r) => span.set(r ? `${Math.round((r[1] - r[0]) / 1000)} s` : "full")}
      />
    </View>
  );
}

mount(App);
