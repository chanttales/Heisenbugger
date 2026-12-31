import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { find, inOrder, measure, type Settings } from "../src/search.ts";
import { SimLab } from "./simulated.ts";

const settings: Settings = {
  parallel: 8, hunt: 400, record: { every: 250, most: 48 }, threshold: 0.5, confidence: 0.95,
  forks: 24, final: 20, zooms: 2, resolution: 20,
};

test("the bracket holds the true instant, over many worlds", async () => {
  let right = 0;
  const worlds = 60;
  for (let seed = 1; seed <= worlds; seed++) {
    const lab = new SimLab({ length: 10_000, base: 0.08 }, seed);
    const found = await find(lab, lab.moment(0), settings);
    assert.equal(found.kind, "found");
    if (found.kind !== "found") continue;
    const truth = found.after?.moment.tippedAt;
    if (found.before.moment.tippedAt === undefined && (found.after === undefined || truth! > found.before.moment.at)) right++;
    assert.ok(found.width <= 250, `${found.width} ms is wider than one step of the first recording`);
  }
  assert.ok(right >= worlds * 0.95, `${right} of ${worlds}`);
});

test("only the moments of the answer stay", async () => {
  const lab = new SimLab({ length: 10_000, base: 0.1 }, 7);
  const root = lab.moment(0);
  const found = await find(lab, root, settings);
  assert.ok(found.kind === "found" && found.after);
  assert.deepEqual(lab.live, new Set([root.id, found.before.moment.id, found.after.moment.id]));
  assert.equal(lab.running, 0);
  assert.ok(lab.mostRunning <= settings.parallel);
});

test("a clear moment costs few forks", async () => {
  const lab = new SimLab({ length: 1000, base: 0 });
  const doomed = await measure(lab, lab.moment(500, 400), { ...settings, parallel: 1 });
  assert.deepEqual([doomed.failed, doomed.of, doomed.side, doomed.sure], [4, 4, "above", true]);
});

test("a failure that only grows likely is found at its threshold", async () => {
  const lab = new SimLab({ length: 10_000, base: 0.1, fatal: 0.9 }, 3);
  const found = await find(lab, lab.moment(0), settings);
  assert.ok(found.kind === "found" && found.after);
  assert.ok(found.after.failed / found.after.of > 0.6);
  assert.ok(found.before.failed / found.before.of < 0.4);
});

test("a workload that always fails has no tipping point", async () => {
  const lab = new SimLab({ length: 1000, base: 0.999 });
  assert.equal((await find(lab, lab.moment(0), settings)).kind, "from-the-start");
  assert.equal(lab.live.size, 1);
});

test("a workload that never fails is given up on", async () => {
  const lab = new SimLab({ length: 1000, base: 0 });
  assert.deepEqual(await find(lab, lab.moment(0), { ...settings, hunt: 30 }), { kind: "no-failure", runs: 30 });
});

test("failures that end sooner than passes do not bias a measurement", async () => {
  // At a true 30% a moment is below the threshold. Counted as they come in, the quick failures would say otherwise.
  let wrong = 0;
  for (let seed = 1; seed <= 100; seed++) {
    const lab = new SimLab({ length: 1000, base: 0.3, failsFast: true }, seed);
    if ((await measure(lab, lab.moment(0), { ...settings, parallel: 16 })).side === "above") wrong++;
  }
  assert.ok(wrong <= 10, `${wrong} of 100 on the wrong side`);
});

test("results come in the order the runs were started", async () => {
  const seen: number[] = [];
  let next = 0;
  await inOrder(6, 3, async () => { const n = next++; await sleep((6 - n) * 3); return n; }, (n) => { seen.push(n); return false; });
  assert.deepEqual(seen, [0, 1, 2, 3, 4, 5]);
});

test("one slow run does not leave the other machines idle", async () => {
  let [n, live, during] = [0, 0, 0];
  await inOrder(20, 4, async () => {
    const slow = n++ === 0;
    live++;
    await sleep(slow ? 100 : 5);
    if (slow) during = n;
    assert.ok(live <= 4);
    live--;
  }, () => false);
  assert.ok(during >= 12, `${during} started while the first one ran`);
});

test("a run that breaks ends the search, and every other run is waited for", async () => {
  let live = 0;
  await assert.rejects(inOrder(9, 3, async (signal) => {
    live++;
    try {
      if (live === 3) throw new Error("the cluster is gone");
      await sleep(10_000, undefined, { signal });
    } finally { live--; }
  }, () => false, AbortSignal.timeout(5000)), /gone|no longer/);
  assert.equal(live, 0);
});
