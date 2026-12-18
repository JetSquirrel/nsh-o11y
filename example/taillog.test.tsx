import { expect, open, test } from "nsh/test";

type App = Awaited<ReturnType<typeof open>>;

/** The line at the top edge of the list: the first whose text starts at or below it. */
function topLine(app: App): number {
  const top = app.layout("id:tail-lines")!.y;
  let best = -1, bestY = Infinity;
  for (const t of app.texts()) {
    if (!/^line-\d+$/.test(t)) continue;
    const l = app.layout(`text:${t}`);
    if (l && l.y >= top - 1 && l.y < bestY) { bestY = l.y; best = Number(t.slice(5)); }
  }
  return best;
}

test("newest first, scrolled down: new lines don't move the lines being read", async () => {
  const app = await open("./TailLog.tsx", { platform: "macos", width: 800, height: 600 });
  await app.waitFor("text:line-299");
  await app.scroll("id:tail-lines", 600);
  await app.wait(100);
  const before = topLine(app);
  // Scrolled down: an older line is at the top.
  expect(before).toBeLessThan(290);
  await app.press("id:more");
  await app.wait(200);
  // 20 newer lines came in above: the line read is still the one at the top.
  expect(topLine(app)).toBe(before);
});

test("newest first, at the top: new lines show at the top", async () => {
  const app = await open("./TailLog.tsx", { platform: "macos", width: 800, height: 600 });
  await app.waitFor("text:line-299");
  expect(topLine(app)).toBe(299);
  await app.press("id:more");
  await app.wait(200);
  expect(topLine(app)).toBe(319);
});

test("a store that shrinks shows the lines it has left", async () => {
  const app = await open("./TailLog.tsx", { platform: "macos", width: 800, height: 600 });
  await app.waitFor("text:line-299");
  await app.press("id:fewer");
  await app.waitFor("text:line-301");
  expect(app.texts().filter((t) => /^line-\d+$/.test(t))).toEqual(["line-301", "line-300"]);
  expect(app.texts()).toContain("2 of 2 lines");
  await app.press("id:clear");
  await app.waitFor("text:No lines match");
  expect(app.texts()).toContain("0 of 0 lines");
  await app.press("id:more");
  await app.waitFor("text:line-321");
});
