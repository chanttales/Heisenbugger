#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { parseArgs, styleText } from "node:util";
import { connect, failed } from "virtax";
import type { Lab } from "./lab.ts";
import { percent, report, seconds, type Findings } from "./report.ts";
import { find, measure, type Event, type Settings } from "./search.ts";
import { interval } from "./stats.ts";
import { kept, sweep, VirtaxLab, type PointMoment } from "./virtax.ts";

const USAGE = `tipping: finds the instant a flaky failure became inevitable

  tipping find --image IMAGE --run COMMAND [options]
  tipping replay POINT [--forks 20] [--do COMMAND]
  tipping clean [--all]

find
  --image IMAGE        the OCI image the workload runs in; it needs sh, sleep and tail
  --run COMMAND        the workload; it fails when it ends with anything but 0
  --credential ID      a registry credential of the cluster's, for a private image
  --setup COMMAND      run once before the first capture
  --copy FROM:TO       copy a file or directory into the machine (repeatable)
  --env KEY=VALUE      a variable for the machine (repeatable)
  --keep-command       leave the image's own command running beside the workload
  --cpus 1             processors of each machine
  --memory 512         MiB of memory of each machine
  --limit 120          seconds after which a workload that still runs has failed
  --parallel 8         machines at once
  --hunt 500           runs to wait for a first failure
  --every 250          milliseconds between captures, to begin with
  --points 48          the most points kept of one run
  --threshold 0.5      the chance of failing that counts as past the tipping point
  --confidence 0.95    how sure to be of each moment before moving on
  --forks 24           the most forks spent on one moment
  --final 20           forks spent on each side of the answer
  --zooms 1            times to record again, more finely, from just before it tipped
  --resolution 25      milliseconds at which the answer is close enough
  --inspect COMMAND    what to look at on each side (default: the log's end and the processes)
  --egress             let forks reach the outside (off: they are copies, and would all act on it)

replay: runs forks of a kept point, and says how many failed
  --do COMMAND         run this in each fork first, to see whether it changes the outcome

clean: removes what sessions left behind; --all removes the kept points too

VIRTAX_API and VIRTAX_API_KEY say which cluster, as for vx.`;

const { values: given, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    image: { type: "string" }, credential: { type: "string" }, run: { type: "string" }, setup: { type: "string" }, do: { type: "string" }, inspect: { type: "string" },
    copy: { type: "string", multiple: true, default: [] }, env: { type: "string", multiple: true, default: [] },
    cpus: { type: "string", default: "1" }, memory: { type: "string", default: "512" }, limit: { type: "string", default: "120" },
    parallel: { type: "string", default: "8" }, hunt: { type: "string", default: "500" }, every: { type: "string", default: "250" },
    points: { type: "string", default: "48" }, threshold: { type: "string", default: "0.5" }, confidence: { type: "string", default: "0.95" },
    forks: { type: "string" }, final: { type: "string", default: "20" }, zooms: { type: "string", default: "1" },
    resolution: { type: "string", default: "25" }, "keep-command": { type: "boolean", default: false },
    egress: { type: "boolean", default: false }, all: { type: "boolean", default: false }, help: { type: "boolean", short: "h", default: false },
  },
});

class Wrong extends Error {}

function number(name: keyof typeof given, { least = 0, most = Infinity, whole = true, otherwise }: { least?: number; most?: number; whole?: boolean; otherwise?: number } = {}): number {
  const raw = given[name];
  const value = raw === undefined ? otherwise! : Number(raw);
  if (!Number.isFinite(value) || value < least || value > most || (whole && !Number.isInteger(value))) throw new Wrong(`--${name} is not a number it can be: ${String(raw)}`);
  return value;
}

const say = (line = "") => process.stderr.write(`${line}\n`);
const dim = (text: string) => styleText("dim", text, { stream: process.stderr });
const bold = (text: string) => styleText("bold", text, { stream: process.stderr });

function bar(failed: number, of: number): string {
  const filled = Math.round((failed / of) * 20);
  return "█".repeat(filled) + dim("░".repeat(20 - filled));
}

function tell(event: Event<PointMoment>): void {
  switch (event.kind) {
    case "hunting":
      if (event.runs % 10 === 0) say(dim(`  ${event.runs} runs from ${seconds(event.from.at)}, ${event.failed} failed`));
      return;
    case "caught":
      say(`${bold("caught")} a failure in run ${event.runs}: ${event.run.why} at ${seconds(event.run.endedAt)}, with ${event.run.trail.length} points along the way`);
      return;
    case "measured": {
      const { moment, failed, of, side, sure } = event.measured;
      say(`  ${seconds(moment.at).padStart(10)}  ${bar(failed, of)}  ${`${failed}/${of}`.padStart(5)}  ${side === "above" ? "too late" : "still open"}${sure ? "" : dim(" (budget ran out)")}`);
      return;
    }
    case "bracket":
      say(`${bold("tipped")} between ${seconds(event.before.at)} and ${event.after ? seconds(event.after.at) : "the failure"} ${dim(`(${Math.round(event.width)} ms)`)}`);
  }
}

async function files(): Promise<{ path: string; data: Uint8Array; mode: number }[]> {
  const found: { path: string; data: Uint8Array; mode: number }[] = [];
  const add = async (from: string, to: string): Promise<void> => {
    const about = await stat(from);
    if (about.isDirectory()) for (const name of await readdir(from)) await add(join(from, name), posix.join(to, name));
    else found.push({ path: to, data: await readFile(from), mode: about.mode & 0o777 });
  };
  for (const pair of given.copy) {
    const cut = pair.lastIndexOf(":");
    if (cut < 1 || !pair.startsWith("/", cut + 1)) throw new Wrong(`--copy takes FROM:TO, with TO an absolute path: ${pair}`);
    await add(pair.slice(0, cut), pair.slice(cut + 1));
  }
  return found;
}

async function commandFind(signal: AbortSignal): Promise<number> {
  const { image, run } = given;
  if (!image || !run) throw new Wrong("find needs --image and --run");
  const env = Object.fromEntries(given.env.map((pair) => {
    const cut = pair.indexOf("=");
    if (cut < 1) throw new Wrong(`--env takes KEY=VALUE: ${pair}`);
    return [pair.slice(0, cut), pair.slice(cut + 1)];
  }));
  const settings: Settings = {
    parallel: number("parallel", { least: 1 }), hunt: number("hunt", { least: 1 }),
    record: { every: number("every", { least: 1 }), most: number("points", { least: 4 }) },
    threshold: number("threshold", { least: 0.01, most: 0.99, whole: false }), confidence: number("confidence", { least: 0.5, most: 0.9999, whole: false }),
    forks: number("forks", { least: 1, otherwise: 24 }), final: number("final", { least: 1 }), zooms: number("zooms"), resolution: number("resolution", { least: 1 }),
  };
  const limit = number("limit", { least: 1 }) * 1000;
  const workload = {
    image, run, credential: given.credential, setup: given.setup, files: await files(), env, limit, egress: given.egress,
    cpus: number("cpus", { least: 1 }), memoryMiB: number("memory", { least: 64 }), keepCommand: given["keep-command"],
  };
  const session = randomBytes(3).toString("hex");
  const began = performance.now();
  const client = await connect();
  let lab: VirtaxLab | undefined;
  try {
    lab = await VirtaxLab.open(client, { session, limit, egress: given.egress });
    say(`${bold("session")} ${session}: preparing ${image}`);
    const root = await lab.prepare(workload, signal);
    say(`${bold("hunting")} for a failure, ${settings.parallel} machines at a time`);
    let forks = 0;
    const counted: Lab<PointMoment> = { run: (from, options) => (forks++, lab!.run(from, options)), drop: (moments) => lab!.drop(moments) };
    const outcome = await find(counted, root, settings, tell, signal);
    if (outcome.kind === "no-failure") {
      say(`no failure in ${outcome.runs} runs. Raise --hunt, or make it likelier with more load.`);
      return 3;
    }
    if (outcome.kind === "from-the-start") {
      say(`it fails ${percent(outcome.curve[0]!)} of the time from the very start (${outcome.run.why}): nothing tips, it is simply broken.`);
      say(outcome.run.log.split("\n").slice(-10).join("\n"));
      return 4;
    }
    const command = given.inspect ?? "tail -n 8 /run/tipping/log; ps";
    const look = (moment: PointMoment) => lab!.look(moment, command, signal);
    const looks = { command, before: await look(outcome.before.moment), after: outcome.after && (await look(outcome.after.moment)) };
    await lab.keep(outcome.before.moment, `tipping ${session}: before`);
    if (outcome.after) await lab.keep(outcome.after.moment, `tipping ${session}: after`);
    const plain = ({ moment: { id, at }, ...rest }: (typeof outcome.curve)[number]) => ({ ...rest, moment: { id, at } });
    const findings: Findings = {
      session, image, run, made: new Date().toISOString(), threshold: settings.threshold, hunted: outcome.hunted,
      before: plain(outcome.before), after: outcome.after && plain(outcome.after), width: outcome.width,
      failure: { why: outcome.run.why, endedAt: outcome.run.endedAt, log: outcome.run.log },
      curve: outcome.curve.map((one) => ({ ...plain(one), onPath: outcome.path.has(one.moment.id) })),
      looks, forks, tookMs: performance.now() - began,
    };
    const folder = join(".tipping", session);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "findings.json"), `${JSON.stringify(findings, null, 2)}\n`);
    await writeFile(join(folder, "report.html"), report(findings));
    const { before, after } = outcome;
    const tippedBy = after?.moment.at ?? outcome.run.endedAt;
    say();
    say(bold(`It was inevitable ${seconds(outcome.run.endedAt - tippedBy)} before it showed.`));
    say(`  before  ${seconds(before.moment.at).padStart(10)}  fails ${percent(before).padStart(4)}  ${before.moment.id}`);
    if (after) say(`  after   ${seconds(after.moment.at).padStart(10)}  fails ${percent(after).padStart(4)}  ${after.moment.id}`);
    say(`  ${forks} machines, ${Math.round(findings.tookMs / 1000)} s; the report is ${join(folder, "report.html")}`);
    if (after) say(`  reproduce it with: tipping replay ${after.moment.id}`);
    return 0;
  } finally {
    if (signal.aborted) say("stopping, and removing what this session made");
    await lab?.close();
    await client.close();
  }
}

async function commandReplay(signal: AbortSignal): Promise<number> {
  const name = positionals[1];
  if (!name) throw new Wrong("replay needs a point");
  const client = await connect();
  let lab: VirtaxLab | undefined;
  try {
    const { moment, limit } = await kept(client, name);
    lab = await VirtaxLab.open(client, { session: randomBytes(3).toString("hex"), limit, egress: given.egress, intervene: given.do });
    const forks = number("forks", { least: 1, otherwise: 20 });
    say(`${forks} forks of ${name}, taken at ${seconds(moment.at)}${given.do ? `, each after \`${given.do}\`` : ""}`);
    const tally = await measure(lab, moment, { parallel: number("parallel", { least: 1 }), threshold: 0.5, confidence: 0.95, forks, whole: true }, signal);
    const [low, high] = interval(tally).map((p) => Math.round(p * 100));
    console.log(`${tally.failed} of ${tally.of} failed (${percent(tally)}; 90% interval ${low} to ${high}%)`);
    return 0;
  } finally {
    await lab?.close();
    await client.close();
  }
}

async function commandClean(): Promise<number> {
  const client = await connect();
  try {
    console.log(`removed ${await sweep(client, undefined, { keep: !given.all })} things`);
    return 0;
  } finally {
    await client.close();
  }
}

const stop = new AbortController();
for (const name of ["SIGINT", "SIGTERM"] as const) {
  process.on(name, () => {
    if (stop.signal.aborted) process.exit(130);
    stop.abort(new Error("interrupted"));
  });
}

try {
  if (given.help || positionals.length === 0) console.log(USAGE);
  else if (positionals[0] === "find") process.exitCode = await commandFind(stop.signal);
  else if (positionals[0] === "replay") process.exitCode = await commandReplay(stop.signal);
  else if (positionals[0] === "clean") process.exitCode = await commandClean();
  else throw new Wrong(`there is no command ${positionals[0]}; see tipping --help`);
} catch (error) {
  if (stop.signal.aborted) process.exitCode = 130;
  else {
    say(`tipping: ${error instanceof Error ? error.message : String(error)}${failed(error) ? ` (${error.failure.code})` : ""}`);
    process.exitCode = error instanceof Wrong ? 2 : 1;
  }
}
