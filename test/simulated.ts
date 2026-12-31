import { setTimeout as sleep } from "node:timers/promises";
import type { Lab, Moment, Recording, Run } from "../src/lab.ts";

export interface SimMoment extends Moment {
  readonly tippedAt: number | undefined;
}

/** A seeded generator, so that a failing test fails again. */
export function dice(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/**
 * A workload of `length` ms in which something goes wrong at a random instant, with a constant hazard, and shows only
 * at the end, with chance `fatal`. Every moment knows the truth, so a test can check an answer against it.
 */
export class SimLab implements Lab<SimMoment> {
  readonly live = new Set<string>();
  running = 0;
  mostRunning = 0;
  runs = 0;
  #ids = 0;
  readonly #random: () => number;
  readonly world: { length: number; base: number; fatal?: number; failsFast?: boolean };

  constructor(world: { length: number; base: number; fatal?: number; failsFast?: boolean }, seed = 1) {
    this.world = world;
    this.#random = dice(seed);
  }

  moment(at: number, tippedAt?: number): SimMoment {
    const id = `m${++this.#ids}`;
    this.live.add(id);
    return { id, at, tippedAt };
  }

  async run(from: SimMoment, { record, signal }: { record?: Recording; signal: AbortSignal }): Promise<Run<SimMoment>> {
    this.runs++;
    this.running++;
    this.mostRunning = Math.max(this.mostRunning, this.running);
    try {
      const { length, base, fatal = 1, failsFast } = this.world;
      let { tippedAt } = from;
      const hazard = -Math.log(1 - base) / length;
      if (tippedAt === undefined && hazard > 0) {
        const at = from.at - Math.log(1 - this.#random()) / hazard;
        if (at < length) tippedAt = at;
      }
      const failed = tippedAt !== undefined && this.#random() < fatal;
      await sleep(failsFast && !failed ? 4 : 0, undefined, { signal });
      let trail: SimMoment[] = [];
      if (record && failed) {
        let { every } = record;
        while ((length - from.at) / every > record.most) every *= 2;
        for (let at = from.at + every; at < length; at += every) trail.push(this.moment(at, tippedAt! <= at ? tippedAt : undefined));
      }
      return { failed, why: failed ? "exit code 1" : "exit code 0", endedAt: length, trail, log: "" };
    } finally {
      this.running--;
    }
  }

  async drop(moments: readonly SimMoment[]): Promise<void> {
    for (const { id } of moments) if (!this.live.delete(id)) throw new Error(`${id} dropped twice`);
  }
}
