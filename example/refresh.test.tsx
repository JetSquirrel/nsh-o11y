import { expect, open, test } from "nsh/test";

test("new data under a resting pointer: the legend and onCursor follow the sample now under it", async () => {
  const app = await open("./RefreshChart.tsx", { platform: "macos", width: 800, height: 600 });
  await app.waitFor("id:refreshed-plot");
  await app.hover("id:refreshed-plot");
  await app.wait(100);
  const legend = () => { const t = app.texts(); return Number(t[t.indexOf("seconds") + 1]); };
  const cursor = () => Number(app.texts().find((_, i, t) => i > 0 && t[i - 1] === "Refresh") ?? NaN);
  const before = legend();
  // The pointer rests near the middle of the five minutes.
  expect(before).toBeGreaterThan(100);
  expect(before).toBeLessThan(200);
  expect(cursor()).toBe(before);

  // Twice the samples over the same minutes: the one under the pointer has twice the index. The legend read the old
  // index in the new data, half the time (and onCursor never heard of it).
  await app.press("id:refresh");
  await app.wait(100);
  expect(Math.abs(legend() - before)).toBeLessThanOrEqual(0.5);
  expect(cursor()).toBe(legend());

  await app.press("id:refresh");
  await app.wait(100);
  expect(legend()).toBe(before);
  expect(cursor()).toBe(before);
});
