import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connect, type Client } from "virtax";
import { control, Failed, type Control, type FakeExec } from "virtax/testing";
import { find } from "../src/search.ts";
import { kept, Recorder, sweep, VirtaxLab, type Workload } from "../src/virtax.ts";

let cluster: Control | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  await cluster?.close();
});

const signal = new AbortController().signal;
const workload: Workload = { image: "docker.io/library/busybox:1.37", run: "./flaky", cpus: 1, memoryMiB: 256, limit: 60_000 };
const options = { session: "test", limit: 60_000, egress: false };

/** The real client against virtax's own fake control plane, where every workload ends as `verdict` says. */
async function world(verdict: (exec: FakeExec) => Promise<string> | string, limit = options.limit) {
  cluster = await control({
    exec: async (exec) => {
      const line = exec.command.join(" ");
      if (line.includes("while [ ! -f")) return { code: 0, output: await verdict(exec) };
      if (line.includes("tail -n")) return { code: 0, output: "the log\n" };
      return { code: 0 };
    },
  });
  client = await connect({ endpoint: "api.virtax.example", apiKey: "test" });
  return { client, cluster, lab: await VirtaxLab.open(client, { ...options, limit }) };
}

const left = async (client: Client) => ({
  machines: (await client.machine.list()).length,
  disks: (await client.disk.list({ frozen: false })).filter((disk) => disk.labels?.["tipping-session"]).length,
});

test("a passing run leaves nothing behind but the root", async () => {
  const { client, lab } = await world(() => sleep(120, "0\n"));
  const root = await lab.prepare(workload);
  const run = await lab.run(root, { record: { every: 20, most: 8 }, signal });
  assert.equal(run.failed, false);
  assert.deepEqual((await client.point.list()).map((point) => point.id), [root.id]);
  assert.equal((await left(client)).machines, 0);
});

test("a failing run keeps a trail of ready points, in order and before the verdict", async () => {
  const { client, lab } = await world(() => sleep(300, "3\n"));
  const root = await lab.prepare(workload);
  const run = await lab.run(root, { record: { every: 20, most: 8 }, signal });
  assert.equal(run.why, "exit code 3");
  assert.equal(run.log, "the log\n");
  assert.ok(run.trail.length >= 2 && run.trail.length < 8, `${run.trail.length}`);
  for (const [i, moment] of run.trail.entries()) {
    assert.ok(moment.at < run.endedAt && moment.at > (run.trail[i - 1]?.at ?? 0));
    assert.equal((await client.point.get(moment.point)).ready, true);
  }
  assert.equal((await client.point.list()).length, run.trail.length + 1);
});

test("forks cannot reach the outside, and neither can the machine the root is captured of", async () => {
  let seen = 0;
  const { client, lab } = await world(async (exec) => {
    const machine = (await client.machine.list()).find((one) => one.id === exec.machine)!;
    for (const device of machine.devices) if (device.kind === "net") assert.equal(device.egress, false), seen++;
    return "0\n";
  });
  const root = await lab.prepare(workload);
  const net = root.point.shape.devices.find((device) => device.kind === "net");
  assert.equal(net?.kind === "net" && net.egress, false);
  await lab.run(root, { signal });
  assert.equal(seen, 1);
});

test("a run the cluster loses is run again, and is no verdict", async () => {
  let asked = 0;
  const { client, lab } = await world(() => {
    if (++asked === 1) throw new Failed("unavailable", "the worker went away");
    return "0\n";
  });
  const root = await lab.prepare(workload);
  assert.equal((await lab.run(root, { signal })).failed, false);
  assert.equal(asked, 2);
  assert.deepEqual(await left(client), { machines: 0, disks: 0 });
});

test("a workload that never ends has failed", async () => {
  const { lab } = await world(() => sleep(1050, ""), 1000);
  const run = await lab.run(await lab.prepare(workload), { signal });
  assert.deepEqual([run.failed, run.why], [true, "still running after 1 s"]);
});

test("an aborted run takes its machine, its disk and its points with it", async () => {
  const { client, lab } = await world(() => sleep(3000, "0\n", { ref: false }));
  const root = await lab.prepare(workload);
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error("enough")), 200);
  await assert.rejects(lab.run(root, { record: { every: 20, most: 8 }, signal: stop.signal }));
  // The disk the source was made from stays until the session closes.
  assert.deepEqual(await left(client), { machines: 0, disks: 0 });
  assert.equal((await client.point.list()).length, 1);
});

test("a whole search ends with two points a person can start machines from, and nothing else", async () => {
  // Each run from the root is dealt a fate; a fork inherits it only when it was captured after the damage was done.
  const doom = new Map<string, number>();
  let runs = 0;
  const { client, lab } = await world(async (exec) => {
    const born = performance.now();
    const machine = await client.machine.get(exec.machine as `mch_${string}`);
    const from = machine.labels?.["tipping-at"];
    const at = Number(from ?? 0);
    const inherited = at > 150;
    if (!inherited && at === 0) doom.set(exec.machine, ++runs % 5 === 0 ? 150 : Infinity);
    await sleep(Math.max(0, 400 - at - (performance.now() - born)));
    return inherited || (doom.get(exec.machine) ?? Infinity) < Infinity ? "1\n" : "0\n";
  });
  const root = await lab.prepare(workload);
  const found = await find(lab, root, {
    parallel: 4, hunt: 40, record: { every: 40, most: 16 }, threshold: 0.5, confidence: 0.95, forks: 12, final: 8, zooms: 0, resolution: 10,
  });
  assert.ok(found.kind === "found" && found.after, found.kind);
  assert.ok(found.before.moment.at <= 200 && found.after.moment.at >= 150, `${found.before.moment.at} to ${found.after.moment.at}`);
  await lab.keep(found.after.moment, "past the tipping point");
  await lab.close();
  assert.deepEqual((await client.point.list()).map((point) => point.name), ["past the tipping point"]);
  assert.deepEqual(await left(client), { machines: 0, disks: 0 });
  assert.equal((await client.network.list()).length, 0);
  const again = await kept(client, found.after.moment.id);
  assert.equal(again.moment.started, true);
  assert.ok(Math.abs(again.moment.at - found.after.moment.at) <= 1);
  await sweep(client, undefined, { keep: false });
  assert.equal((await client.point.list()).length, 0);
});

test("a long run is thinned out evenly, and always spans the whole of it", async () => {
  let now = 0;
  const gone: number[] = [];
  let n = 0;
  const recorder = new Recorder({ every: 1, most: 8 },
    async (at) => ({ id: String(n++), at: at() }),
    async (moments) => { gone.push(...moments.map((moment) => moment.at)); });
  const tick = setInterval(() => (now += 1), 1);
  const going = recorder.go(() => now, signal);
  await sleep(250);
  recorder.stop();
  await going;
  clearInterval(tick);
  const trail = await recorder.finish(now + 1);
  assert.ok(trail.length >= 3 && trail.length < 8, `${trail.length}`);
  assert.equal(trail.length + gone.length, n);
  assert.ok(trail.at(-1)!.at > now / 2);
  assert.ok(recorder.every >= 8);
});
