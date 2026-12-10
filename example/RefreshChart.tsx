/**
 * A chart whose data is replaced while the pointer rests on it, as a dashboard's refresh does: for `refresh.test.tsx`.
 * Each value is its time in seconds since the first sample, so the legend reads the time it shows. The second data
 * covers the same minutes twice as densely: the sample under the pointer has a new index.
 */
import { mount, signal, Text, View } from "nsh";
import { TimeSeriesChart, type CursorInfo } from "nsh-o11y";

const T0 = 1_700_000_000_000;
const make = (n: number, every: number) => {
  const x = Array.from({ length: n }, (_, i) => T0 + i * every);
  return { x, ys: [x.map((t) => (t - T0) / 1000)] };
};
const coarse = make(301, 1000), fine = make(601, 500);

function App() {
  const data = signal(coarse);
  const cursor = signal<CursorInfo | null>(null);
  return (
    <View style={{ flex: 1, padding: 16, gap: 12 }}>
      <View testID="refresh" role="button" onPress={() => data.set(data() === coarse ? fine : coarse)}><Text>Refresh</Text></View>
      <Text testID="cursor-time">{cursor() ? String((cursor()!.time - T0) / 1000) : "none"}</Text>
      <TimeSeriesChart testID="refreshed" data={data()} series={[{ label: "seconds" }]} unit="none" onCursor={(c) => cursor.set(c)} style={{ flex: 1 }} />
    </View>
  );
}

mount(App);
