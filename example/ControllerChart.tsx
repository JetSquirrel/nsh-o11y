/**
 * A chart whose handlers change its props and drive its controller in one press: for `controller.test.tsx`. Since
 * NSH 0.10 an effect runs once the handler returns, so the controller's calls came before the props they follow.
 */
import { mount, signal, Text, View } from "nsh";
import { TimeSeriesChart, createChartController } from "nsh-o11y";

const x = Array.from({ length: 300 }, (_, i) => 1_700_000_000_000 + i * 1000);
const wave = (k: number) => x.map((_, i) => 100 + Math.sin(i / k) * 50);
const before = { x, ys: [wave(20), wave(9)] }, after = { x, ys: [wave(5), wave(40)] };
const bytes = async (image: Promise<Blob>) => new Uint8Array(await (await image).arrayBuffer()).join();

function App() {
  const chart = createChartController();
  const data = signal(before), series = signal([{ label: "first" }]), exported = signal("none");

  const addHidden = () => { series.set([{ label: "first" }, { label: "second" }]); chart.toggleSeries(1); };
  const swapAndExport = async () => {
    data.set(after);
    const inHandler = await bytes(chart.toImage());
    await new Promise((r) => setTimeout(r, 100));
    exported.set(inHandler === (await bytes(chart.toImage())) ? "new data" : "old data");
  };

  return (
    <View style={{ flex: 1, padding: 16, gap: 12 }}>
      <View testID="add-hidden" role="button" onPress={addHidden}><Text>Add a hidden series</Text></View>
      <View testID="export" role="button" onPress={() => void swapAndExport().catch((e) => exported.set(String(e)))}><Text>Export new data</Text></View>
      <Text testID="exported">{exported()}</Text>
      <TimeSeriesChart testID="driven" data={data()} series={series()} controller={chart} style={{ flex: 1 }} />
    </View>
  );
}

mount(App);
