import type { Tally } from "./stats.ts";

/** One instant of a workload's life that any number of machines can carry on from. */
export interface Moment {
  readonly id: string;
  /** Milliseconds the workload had run by then, along the lineage of forks that led here. */
  readonly at: number;
}

export interface Run<M extends Moment> {
  readonly failed: boolean;
  readonly why: string;
  /** When the verdict fell, on the same clock as {@link Moment.at}. */
  readonly endedAt: number;
  /** What was recorded on the way, oldest first; empty unless asked for and unless the run failed. */
  readonly trail: readonly M[];
  readonly log: string;
}

export interface Recording {
  /** Milliseconds between moments, to begin with. */
  readonly every: number;
  /** When there would be more moments than this, every other one is let go and the pace halves. */
  readonly most: number;
}

/** What the search needs of the world. The real one is virtax; tests use a simulated one with a known answer. */
export interface Lab<M extends Moment> {
  /** Carries on from a moment in a machine of its own until there is a verdict. */
  run(from: M, options: { record?: Recording; signal: AbortSignal }): Promise<Run<M>>;
  drop(moments: readonly M[]): Promise<void>;
}

export interface Measured<M extends Moment> extends Tally {
  readonly moment: M;
  readonly side: "above" | "below";
  /** False when the budget ran out before the confidence asked for was reached. */
  readonly sure: boolean;
}
