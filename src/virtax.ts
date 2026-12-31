import { setTimeout as sleep } from "node:timers/promises";
import { failed, id, MiB, type Client, type Egress, type Network, type OciMachine, type OciPoint } from "virtax";
import type { Lab, Moment, Recording, Run } from "./lab.ts";

/** A moment that is a virtax point: memory, processors and disks of the machine at that instant. */
export interface PointMoment extends Moment {
  readonly point: OciPoint;
  /** Whether the workload runs in it already. Not so in the root, which every first run starts from. */
  readonly started: boolean;
}

export interface Workload {
  readonly image: string;
  /** The id of a registry credential the cluster keeps, for an image that is not public. */
  readonly credential?: string | undefined;
  /** What to run; it fails when it ends with anything but 0. */
  readonly run: string;
  /** Run once, before the root is captured. */
  readonly setup?: string | undefined;
  readonly files?: readonly { path: string; data: Uint8Array; mode: number }[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cpus: number;
  readonly memoryMiB: number;
  /** Milliseconds after which a workload that still runs is called hung, which is a failure. */
  readonly limit: number;
  /** Keep the image's own command running, for a database or a server the workload talks to. */
  readonly keepCommand?: boolean;
  /** Let forks reach the outside. Off unless asked: dozens of copies of one program would all talk to the same peers. */
  readonly egress?: boolean;
}

export interface LabOptions {
  readonly session: string;
  readonly limit: number;
  readonly egress: boolean;
  /** A command run in every fork before anything else: the "what if" of `tipping replay --do`. */
  readonly intervene?: string | undefined;
}

const DIR = "/run/tipping";
const LOG_TAIL = 200;
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const NOWHERE: Egress = false;

export const LABEL = "tipping-session";

/** Starts the workload away from the exec that asks for it, so that it is no child of a call that a fork cuts off. */
const LAUNCH = `cd ${DIR} && rm -f exit && { sh ${DIR}/run.sh </dev/null >${DIR}/log 2>&1 & }`;
const RUNNER = `sh ${DIR}/workload.sh\ncode=$?\necho $code >${DIR}/exit.new\nmv ${DIR}/exit.new ${DIR}/exit\n`;
const AWAIT = `while [ ! -f ${DIR}/exit ]; do sleep 0.05; done; cat ${DIR}/exit`;

export class VirtaxLab implements Lab<PointMoment> {
  readonly #client: Client;
  readonly #network: Network;
  readonly #options: LabOptions;
  #count = 0;

  constructor(client: Client, network: Network, options: LabOptions) {
    this.#client = client;
    this.#network = network;
    this.#options = options;
  }

  static async open(client: Client, options: LabOptions): Promise<VirtaxLab> {
    const network = await client.network.create({ name: `tipping ${options.session}`, labels: { [LABEL]: options.session } });
    return new VirtaxLab(client, network, options);
  }

  get #labels() {
    return { [LABEL]: this.#options.session };
  }

  /** Boots the image, prepares it, and captures the instant before the workload starts. */
  async prepare(workload: Workload, signal?: AbortSignal): Promise<PointMoment> {
    const client = this.#client;
    const cancel = signal ? { signal } : {};
    const image = await client.image.oci(workload.image, {
      labels: this.#labels,
      ...cancel,
      ...(workload.credential ? { credentials: id.credential(workload.credential) } : {}),
    });
    const machine = await client.machine.create({
      name: `tipping ${this.#options.session} source`,
      labels: this.#labels,
      from: image,
      cpus: workload.cpus,
      memory: MiB(workload.memoryMiB),
      ...(workload.keepCommand ? {} : { command: ["sh"], args: ["-c", "while :; do sleep 3600; done"] }),
      ...(workload.env ? { env: workload.env } : {}),
      devices: [client.machine.device.net({ name: "eth0", network: this.#network })],
    });
    try {
      await client.machine.until(machine, "running", cancel);
      await this.#settled(() => this.#sh(machine, `mkdir -p ${DIR}`, signal), signal);
      for (const file of [
        ...(workload.files ?? []),
        { path: `${DIR}/workload.sh`, data: `${workload.run}\n`, mode: 0o755 },
        { path: `${DIR}/run.sh`, data: RUNNER, mode: 0o755 },
      ]) {
        await this.#sh(machine, `mkdir -p "$(dirname '${file.path.replaceAll("'", `'\\''`)}')"`, signal);
        await client.machine.fs.write(machine, file.path, file.data, { mode: file.mode, user: "root" });
      }
      if (workload.setup) await this.#sh(machine, workload.setup, signal);
      // Cut off before the root is captured, so that no fork is ever let out, even for an instant.
      if (!this.#options.egress) await client.machine.setEgress(machine, "eth0", NOWHERE);
      const point = await this.#settled(
        () => client.machine.capture(machine, this.#described("root", 0, false), { wait: true, ...cancel }), signal);
      return { id: point.id, at: 0, point, started: false };
    } finally {
      await this.#away(machine);
    }
  }

  /** A run the cluster lost is no verdict on the workload, so it is run again and never counted. */
  async run(from: PointMoment, options: { record?: Recording; signal: AbortSignal }): Promise<Run<PointMoment>> {
    for (let left = 3; ; left--) {
      try {
        return await this.#once(from, options);
      } catch (error) {
        if (options.signal.aborted || !lost(error) || left === 0) throw error;
        await sleep(1000, undefined, { signal: options.signal });
      }
    }
  }

  async #once(from: PointMoment, { record, signal }: { record?: Recording; signal: AbortSignal }): Promise<Run<PointMoment>> {
    const client = this.#client;
    const { limit, intervene } = this.#options;
    const { machine, since } = await this.#fork(from, signal);
    const recorder = record && new Recorder(record, (at) => this.#capture(machine, at, signal), (gone) => this.drop(gone));
    let kept = false;
    try {
      if (intervene) await this.#sh(machine, intervene, signal);
      if (!from.started) await this.#sh(machine, LAUNCH, signal);
      const begun = from.started ? since : performance.now();
      const clock = () => from.at + (performance.now() - begun);
      const left = Math.max(1000, limit - from.at);
      const waitedFrom = clock();
      const verdict = client.machine.exec(machine, ["sh", "-c", AWAIT], { timeout: Math.ceil(left / 1000), signal });
      const recording = recorder?.go(clock, signal);
      recording?.catch(() => {});
      let answer: Awaited<typeof verdict>;
      try {
        answer = await verdict;
      } finally {
        recorder?.stop();
      }
      await recording;
      const endedAt = clock();
      const code = text(answer.output).trim();
      // The wait may also end because it was cut off: that says nothing of the workload, and must not pass for a hang.
      if (code === "" && endedAt - waitedFrom < left) throw new Lost(`the wait inside ${machine.id} ended early, with ${answer.code}`);
      const failedRun = code !== "0";
      const why = code === "" ? `still running after ${Math.round(limit / 1000)} s` : `exit code ${code}`;
      const log = await this.#log(machine, signal);
      // A point is lost when its machine goes before all of it is in the pool, so the machine stays until they are.
      const trail = failedRun && recorder ? await this.#whole(await recorder.finish(endedAt), signal) : [];
      kept = failedRun;
      return { failed: failedRun, why, endedAt, trail, log };
    } finally {
      if (recorder && !kept) await recorder.discard();
      await this.#away(machine);
    }
  }

  async drop(moments: readonly PointMoment[]): Promise<void> {
    await Promise.all(moments.map(({ point }) => this.#surely(() => this.#client.point.remove(point)).catch(missingIsFine)));
  }

  /** Runs a command in a fork of the moment and answers with what it wrote, to see what the world looked like then. */
  async look(moment: PointMoment, command: string, signal: AbortSignal): Promise<string> {
    const { machine } = await this.#fork(moment, signal);
    try {
      const { output, errors } = await this.#client.machine.exec(machine, ["sh", "-c", command], { timeout: 20, signal });
      return text(output) + text(errors);
    } finally {
      await this.#away(machine);
    }
  }

  /** Names a moment that stays behind for people, and says so where `tipping clean` looks. */
  async keep(moment: PointMoment, name: string): Promise<void> {
    await this.#client.point.update(moment.point, { name, labels: { ...this.#described(name, moment.at, moment.started).labels, "tipping-kept": "yes" } });
  }

  async close(): Promise<void> {
    await sweep(this.#client, this.#options.session, { keep: true });
  }

  #described(what: string, at: number, started: boolean) {
    return {
      name: `tipping ${this.#options.session} ${what}`,
      labels: {
        ...this.#labels,
        "tipping-at": String(Math.round(at)),
        "tipping-started": started ? "yes" : "no",
        "tipping-limit": String(this.#options.limit),
      },
    };
  }

  async #capture(machine: OciMachine, at: () => number, signal: AbortSignal): Promise<PointMoment> {
    signal.throwIfAborted();
    const asked = at();
    const point = await this.#client.machine.capture(machine, this.#described(`at ${Math.round(asked)} ms`, asked, true));
    // Frozen somewhere between the call and its answer: the later end is the safe one to claim.
    return { id: point.id, at: at(), point, started: true };
  }

  /** The moments that are safely in the pool; one that could not be kept is a gap in the trail and no more. */
  async #whole(trail: readonly PointMoment[], signal: AbortSignal): Promise<PointMoment[]> {
    const ready = await Promise.all(trail.map(async (moment) => {
      try {
        await this.#surely(() => this.#client.waitForReady(moment.point, { signal }), signal);
        return moment;
      } catch (error) {
        if (!failed(error) || error.failure.code !== "point-failed") throw error;
        await this.drop([moment]);
        return undefined;
      }
    }));
    return ready.filter((moment) => moment !== undefined);
  }

  async #fork(from: PointMoment, signal: AbortSignal): Promise<{ machine: OciMachine; since: number }> {
    const client = this.#client;
    const { disks } = await client.waitForReady(from.point, { signal });
    // Copied here rather than by `image.point`, so that the copy has our label and can be found if we die.
    const boot = await this.#settled(() => client.disk.copy(disks["boot"]!, { labels: this.#labels }), signal);
    let machine: OciMachine | undefined;
    try {
      await client.waitForReady(boot, { signal });
      machine = await this.#settled(
        async () => client.machine.create({
          name: `tipping ${this.#options.session} fork ${++this.#count}`,
          labels: { ...this.#labels, "tipping-at": String(Math.round(from.at)) },
          from: { kind: "oci", point: from.point.id, disk: boot.id },
          devices: [client.machine.device.net({ name: "eth0", network: this.#network, ...(this.#options.egress ? {} : { egress: NOWHERE }) })],
        }), signal);
      const { id } = machine;
      await this.#surely(() => client.machine.until(id, "running", { signal }), signal);
      return { machine, since: performance.now() };
    } catch (error) {
      if (machine) await this.#away(machine);
      else await client.disk.remove(boot).catch(missingIsFine);
      throw error;
    }
  }

  async #away(machine: OciMachine): Promise<void> {
    const client = this.#client;
    try {
      // Nothing in it is worth a graceful end, and the default grace is ten seconds.
      await this.#surely(() => client.machine.stop(machine, { force: true, wait: true }));
      await this.#surely(() => client.machine.remove(machine, { disks: "all" }));
    } catch (error) {
      missingIsFine(error);
    }
  }

  async #sh(machine: OciMachine, command: string, signal?: AbortSignal): Promise<string> {
    const { code, output, errors } = await this.#client.machine.exec(machine, ["sh", "-c", command], signal ? { signal } : {});
    if (code !== 0) throw new Error(`\`${command}\` ended with ${code} in the machine:\n${text(errors) || text(output)}`);
    return text(output);
  }

  async #log(machine: OciMachine, signal: AbortSignal): Promise<string> {
    return this.#sh(machine, `tail -n ${LOG_TAIL} ${DIR}/log`, signal);
  }

  /** Like {@link #settled}, for what does no harm when done twice: it is asked again too when the answer was lost on the way. */
  #surely<T>(ask: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.#settled(ask, signal, true);
  }

  /** Tries again what the cluster refuses only for now: no room while other forks run, a point or disk still being kept. */
  async #settled<T>(ask: () => Promise<T>, signal?: AbortSignal, twiceIsFine = false): Promise<T> {
    for (let wait = 50, tries = 0; ; tries++, wait = Math.min(wait * 1.6, 2000)) {
      try {
        return await ask();
      } catch (error) {
        const passing = failed(error) && (error.failure.code === "no-room" || error.failure.code === "not-ready" ||
          error.failure.code === "disk-not-let-go" || error.failure.code === "wrong-phase" || error.failure.code === "unreachable");
        if (signal?.aborted || tries >= 30 || !(passing || (twiceIsFine && lost(error)))) throw error;
        await sleep(wait, undefined, signal ? { signal } : {});
      }
    }
  }
}

/** A run that ended without telling how the workload did. */
class Lost extends Error {}

/** Whether the cluster, or the way to it, failed us, rather than refusing what we asked. */
function lost(error: unknown): boolean {
  return error instanceof Lost || (failed(error, "unavailable") && error.failure.code !== "cancelled" && error.failure.code !== "closed");
}

function missingIsFine(error: unknown): void {
  if (!failed(error, "missing")) throw error;
}

/**
 * Captures moments of a running machine at a steady pace, however long it turns out to run.
 *
 * Nobody knows beforehand when a run will end. So when the trail is full, every other moment is let go and the pace
 * halves: the trail always spans the whole run, evenly, with between `most / 2` and `most` moments.
 */
export class Recorder<M extends Moment & { readonly point?: OciPoint }> {
  #trail: M[] = [];
  #every: number;
  readonly #most: number;
  readonly #capture: (at: () => number) => Promise<M>;
  readonly #drop: (moments: M[]) => Promise<void>;
  readonly #dropping: Promise<void>[] = [];
  readonly #stopped = new AbortController();

  constructor(recording: Recording, capture: (at: () => number) => Promise<M>, drop: (moments: M[]) => Promise<void>) {
    this.#every = recording.every;
    this.#most = Math.max(2, recording.most);
    this.#capture = capture;
    this.#drop = drop;
  }

  get every(): number {
    return this.#every;
  }

  async go(clock: () => number, signal: AbortSignal): Promise<void> {
    const until = AbortSignal.any([signal, this.#stopped.signal]);
    let next = clock() + this.#every;
    let misses = 0;
    while (!until.aborted) {
      await sleep(Math.max(0, next - clock()), undefined, { signal: until }).catch(() => {});
      if (until.aborted) return;
      try {
        this.#trail.push(await this.#capture(clock));
        misses = 0;
      } catch (error) {
        // One refused capture is a gap in the trail. A machine that takes none at all is worth hearing about.
        if (until.aborted) return;
        if (++misses >= 5) throw error;
      }
      if (this.#trail.length >= this.#most) {
        const gone = this.#trail.filter((_, i) => i % 2 === 0);
        this.#trail = this.#trail.filter((_, i) => i % 2 === 1);
        this.#every *= 2;
        this.#dropping.push(this.#drop(gone).catch(() => {}));
      }
      next = Math.max(clock(), next + this.#every);
    }
  }

  stop(): void {
    this.#stopped.abort();
  }

  async finish(endedAt: number): Promise<M[]> {
    await Promise.all(this.#dropping);
    const late = this.#trail.filter((moment) => moment.at >= endedAt);
    await this.#drop(late);
    this.#trail = this.#trail.filter((moment) => moment.at < endedAt);
    return this.#trail;
  }

  async discard(): Promise<void> {
    this.stop();
    await Promise.all(this.#dropping);
    await this.#drop(this.#trail).catch(() => {});
    this.#trail = [];
  }
}

/** Removes what sessions left behind: every machine, disk and network of theirs, and their points unless kept. */
export async function sweep(client: Client, session: string | undefined, { keep }: { keep: boolean }): Promise<number> {
  const ours = (thing: { labels?: Readonly<Record<string, string>> | undefined }) =>
    thing.labels?.[LABEL] !== undefined && (session === undefined || thing.labels[LABEL] === session);
  let count = 0;
  const each = async <T>(things: T[], remove: (thing: T) => Promise<unknown>) => {
    const results = await Promise.allSettled(things.map(remove));
    count += results.filter((result) => result.status === "fulfilled").length;
    for (const result of results) if (result.status === "rejected") missingIsFine(result.reason);
  };
  await each((await client.machine.list()).filter(ours), async (machine) => {
    if (machine.phase !== "stopped") await client.machine.stop(machine, { force: true, wait: true });
    await client.machine.remove(machine, { disks: "all" });
  });
  await each((await client.point.list()).filter((point) => ours(point) && !(keep && point.labels?.["tipping-kept"])), (point) => client.point.remove(point));
  // A point's own disks are frozen and go with it.
  await each((await client.disk.list({ frozen: false, unused: true })).filter(ours), (disk) => client.disk.remove(disk));
  await each((await client.network.list()).filter(ours), (network) => client.network.remove(network));
  return count;
}

/** Reads back a point that an earlier session kept. */
export async function kept(client: Client, name: string): Promise<{ moment: PointMoment; limit: number }> {
  const point = await client.point.get(id.point(name));
  const at = Number(point.labels?.["tipping-at"]);
  const limit = Number(point.labels?.["tipping-limit"]);
  if (point.kind !== "oci" || !Number.isFinite(at) || !Number.isFinite(limit)) throw new Error(`${name} is not a point that tipping made`);
  return { moment: { id: point.id, at, point, started: point.labels?.["tipping-started"] === "yes" }, limit };
}
