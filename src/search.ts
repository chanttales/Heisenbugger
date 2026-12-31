import type { Lab, Measured, Moment, Recording, Run } from "./lab.ts";
import { above, side, type Side, type Tally } from "./stats.ts";

export interface Settings {
  /** Machines at once. */
  readonly parallel: number;
  /** Give up the hunt for a failure after this many runs. */
  readonly hunt: number;
  readonly record: Recording;
  /** The failure probability a moment has to cross to count as past the tipping point. */
  readonly threshold: number;
  readonly confidence: number;
  /** The most forks spent on one moment while bisecting. */
  readonly forks: number;
  /** The forks spent on each side of the answer, for the final figures. */
  readonly final: number;
  /** How many times to record again, more finely, from just before the tipping point. */
  readonly zooms: number;
  /** Stop once the tipping point is known this closely, in milliseconds. */
  readonly resolution: number;
}

export type Event<M extends Moment> =
  | { kind: "hunting"; from: M; level: number; runs: number; failed: number }
  | { kind: "caught"; run: Run<M>; level: number; runs: number }
  | { kind: "measured"; measured: Measured<M>; level: number }
  | { kind: "bracket"; before: M; after: M | undefined; width: number; level: number };

export type Outcome<M extends Moment> =
  /** Never failed in the runs given. */
  | { kind: "no-failure"; runs: number }
  /** The very first moment is past the threshold already: nothing tips, it is simply broken. */
  | { kind: "from-the-start"; curve: readonly Measured<M>[]; run: Run<M> }
  | {
      kind: "found";
      /** The last moment known from which the failure was still avoidable. */
      before: Measured<M>;
      /** The first moment known from which it was not. Missing when it tipped after the last moment recorded. */
      after: Measured<M> | undefined;
      /** The failing run the bracket lies on. */
      run: Run<M>;
      hunted: Tally;
      curve: readonly Measured<M>[];
      /** The moments that led to `run`. The others lie on runs a later recording left behind. */
      path: ReadonlySet<string>;
      width: number;
    };

/**
 * Runs `task` over and over, `parallel` at a time, and hands over the results in the order the runs were started.
 *
 * The order matters. A crash ends sooner than a run that passes, so counting results as they come in would see the
 * failures first, and a rule that stops as soon as it is sure would then stop on a biased sample.
 */
export async function inOrder<T>(
  most: number,
  parallel: number,
  task: (signal: AbortSignal) => Promise<T>,
  done: (result: T) => boolean,
  outer?: AbortSignal,
): Promise<void> {
  const stop = new AbortController();
  const signal = outer ? AbortSignal.any([stop.signal, outer]) : stop.signal;
  const running: Promise<{ value: T } | { error: unknown }>[] = [];
  let broke: { error: unknown } | undefined;
  let started = 0;
  let active = 0;
  const fill = () => {
    // A slow run at the head holds back the count, not the machines: others go on, up to a few rounds ahead of it.
    while (active < parallel && running.length < parallel * 4 && started < most && !signal.aborted) {
      started++;
      active++;
      running.push(task(signal).then((value) => ({ value }), (error: unknown) => {
        // The first thing to break ends everything at once, and is what the caller hears of, not the aborts it causes.
        broke ??= { error };
        stop.abort(error);
        return { error };
      }).finally(() => {
        active--;
        fill();
      }));
    }
  };
  try {
    for (fill(); running.length > 0; fill()) {
      const first = await running.shift()!;
      if ("error" in first) throw broke!.error;
      if (done(first.value)) return;
    }
    outer?.throwIfAborted();
  } finally {
    // Whoever is still running is told to go, and is waited for, so no machine outlives the question it was to answer.
    stop.abort(new Error("no longer needed"));
    await Promise.all(running);
  }
}

export async function measure<M extends Moment>(
  lab: Lab<M>,
  moment: M,
  settings: Pick<Settings, "parallel" | "threshold" | "confidence"> & { forks: number; whole?: boolean },
  signal?: AbortSignal,
): Promise<Measured<M>> {
  let tally: Tally = { failed: 0, of: 0 };
  let now: Side = "unsure";
  await inOrder(
    settings.forks,
    settings.parallel,
    (signal) => lab.run(moment, { signal }),
    (run) => {
      tally = { failed: tally.failed + Number(run.failed), of: tally.of + 1 };
      now = side(tally, settings.threshold, settings.confidence);
      return !settings.whole && now !== "unsure";
    },
    signal,
  );
  const sure = now !== "unsure";
  return { ...tally, moment, sure, side: now === "unsure" ? (above(tally, settings.threshold) >= 0.5 ? "above" : "below") : now };
}

/** Runs from a moment until one run fails, and answers with that run and its trail. */
async function hunt<M extends Moment>(
  lab: Lab<M>, from: M, level: number, record: Recording, settings: Settings, tell: (event: Event<M>) => void, signal?: AbortSignal,
): Promise<{ run: Run<M> | undefined; tally: Tally }> {
  let caught: Run<M> | undefined;
  let tally: Tally = { failed: 0, of: 0 };
  const all: Run<M>[] = [];
  try {
    await inOrder(
      settings.hunt,
      settings.parallel,
      async (signal) => {
        const run = await lab.run(from, { record, signal });
        all.push(run);
        return run;
      },
      (run) => {
        tally = { failed: tally.failed + Number(run.failed), of: tally.of + 1 };
        tell({ kind: "hunting", from, level, runs: tally.of, failed: tally.failed });
        if (run.failed) caught = run;
        return run.failed;
      },
      signal,
    );
  } finally {
    // Others may have failed too, just after the one we keep.
    await lab.drop(all.filter((run) => run !== caught).flatMap((run) => run.trail));
  }
  if (caught) tell({ kind: "caught", run: caught, level, runs: tally.of });
  return { run: caught, tally };
}

/**
 * Finds the tipping point of a workload that sometimes fails.
 *
 * Along one failing run, let p(t) be the chance that a machine carried on from instant t fails. It starts at the
 * base rate and ends at 1, because the run did fail. Bisection keeps one moment below the threshold and one above, so
 * there is always a crossing between the two, whether or not p rises steadily in between.
 */
export async function find<M extends Moment>(
  lab: Lab<M>, root: M, settings: Settings, tell: (event: Event<M>) => void = () => {}, signal?: AbortSignal,
): Promise<Outcome<M>> {
  const curve: Measured<M>[] = [];
  const look = async (moment: M, level: number) => {
    const measured = await measure(lab, moment, settings, signal);
    curve.push(measured);
    tell({ kind: "measured", measured, level });
    return measured;
  };

  const first = await hunt(lab, root, 0, settings.record, settings, tell, signal);
  if (!first.run) return { kind: "no-failure", runs: first.tally.of };
  const start = await look(root, 0);
  if (start.side === "above") {
    await lab.drop(first.run.trail);
    return { kind: "from-the-start", curve, run: first.run };
  }

  interface Bracket { before: Measured<M>; after: Measured<M> | undefined; run: Run<M>; width: number }
  const bisect = async (from: Measured<M>, run: Run<M>, level: number): Promise<Bracket> => {
    let [before, after]: [Measured<M>, Measured<M> | undefined] = [from, undefined];
    let [lo, hi] = [-1, run.trail.length];
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      const measured = await look(run.trail[mid]!, level);
      if (measured.side === "above") [hi, after] = [mid, measured];
      else [lo, before] = [mid, measured];
    }
    const width = (after?.moment.at ?? run.endedAt) - before.moment.at;
    tell({ kind: "bracket", before: before.moment, after: after?.moment, width, level });
    return { before, after, run, width };
  };

  let best = await bisect(start, first.run, 0);
  const trash = new Set<M>(first.run.trail);
  let path: M[] = [root, ...first.run.trail];
  for (let level = 1; level <= settings.zooms && best.width > settings.resolution; level++) {
    const every = Math.max(settings.resolution / 2, best.width / settings.record.most);
    if (every >= settings.record.every) break;
    const again = await hunt(lab, best.before.moment, level, { ...settings.record, every }, settings, tell, signal);
    if (!again.run) break;
    for (const moment of again.run.trail) trash.add(moment);
    const next = await bisect(best.before, again.run, level);
    if (next.width >= best.width) continue;
    path = [...path.slice(0, path.indexOf(best.before.moment) + 1), ...again.run.trail];
    best = next;
  }

  const final = async (measured: Measured<M>) =>
    measured.of >= settings.final ? measured : { ...(await measure(lab, measured.moment, { ...settings, forks: settings.final, whole: true }, signal)), side: measured.side, sure: measured.sure };
  const before = await final(best.before);
  const after = best.after && (await final(best.after));
  for (const kept of [root, before.moment, after?.moment]) if (kept) trash.delete(kept);
  await lab.drop([...trash]);
  const last = new Map(curve.map((measured) => [measured.moment.id, measured]));
  for (const measured of [before, after]) if (measured) last.set(measured.moment.id, measured);
  return {
    kind: "found", before, after, run: best.run, hunted: first.tally, width: best.width,
    path: new Set(path.map((moment) => moment.id)),
    curve: [...last.values()].sort((a, b) => a.moment.at - b.moment.at),
  };
}
