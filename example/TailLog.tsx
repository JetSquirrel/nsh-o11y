/**
 * A LogView, newest first, that a button feeds 20 newer lines, others replace with 2 or clear: for `taillog.test.tsx`. Each message names its line.
 */
import { mount, Text, View } from "nsh";
import { LogStore, LogView, type LogEntry } from "nsh-o11y";

const T0 = 1_700_000_000_000;
let next = 0;
const lines = (n: number): LogEntry[] => Array.from({ length: n }, () => { const i = next++; return { time: T0 + i * 1000, level: "info", message: `line-${i}` }; });
const store = LogStore.from(lines(300));

function App() {
  return (
    <View style={{ flex: 1, padding: 16, gap: 8 }}>
      <View testID="more" role="button" onPress={() => store.append(lines(20))}><Text>More</Text></View>
      <View testID="fewer" role="button" onPress={() => store.setEntries(lines(2))}><Text>Fewer</Text></View>
      <View testID="clear" role="button" onPress={() => store.clear()}><Text>Clear</Text></View>
      <LogView testID="tail" data={store} histogram={false} style={{ flex: 1 }} />
    </View>
  );
}

mount(App);
