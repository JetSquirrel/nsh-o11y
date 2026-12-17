import { expect, open, test } from "nsh/test";

test("a series added and toggled in one handler starts hidden", async () => {
  const app = await open("./ControllerChart.tsx", { width: 800, height: 600 });
  await app.waitFor("id:driven-plot");
  await app.wait(100);
  await app.press("id:add-hidden");
  await app.wait(100);
  const shown = (i: number) => app.accessibility(`id:driven-legend-${i}`)?.selected;
  expect(shown(0)).toBe(true);
  expect(shown(1)).toBe(false);
});

test("an image exported in the handler that changes the data shows the new data", async () => {
  const app = await open("./ControllerChart.tsx", { width: 800, height: 600 });
  await app.waitFor("id:driven-plot");
  await app.wait(100);
  await app.press("id:export");
  await app.wait(500);
  // Headless runs draw no offscreen canvases: this one checks with `--target macos`, `windows`, `linux` or `web`.
  if (app.texts().some((t) => t.includes("renders no offscreen canvases"))) return;
  expect(app.texts()).toContain("new data");
});
