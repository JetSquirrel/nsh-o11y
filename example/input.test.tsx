import { expect, open, test } from "nsh/test";

// The chart told a mouse from a finger by guessing: until the mouse had moved over it, a drag was taken for a
// finger's, so a mouse's first drag panned instead of drawing a zoom box. It reads the pointer's type now.
const spanAfterDrag = async (platform: "macos" | "ios") => {
  const app = await open("./InputChart.tsx", { width: 800, height: 500, platform });
  await app.waitFor("id:input-plot");
  await app.wait(100);
  await app.drag("id:input-plot", { x: 200, y: 0 });
  await app.wait(100);
  return app.texts()[0];
};

test("a mouse's first drag zooms, with no mouse move before it", async () => {
  const span = await spanAfterDrag("macos");
  expect(span).toMatch(/^\d+ s$/);
  expect(parseInt(span)).toBeLessThan(400);
});

test("a finger's drag pans: the span stays", async () => {
  expect(["full", "599 s"]).toContain(await spanAfterDrag("ios"));
});
