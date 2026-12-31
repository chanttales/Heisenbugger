/**
 * How sure are we that a moment's failure probability is above a threshold, after n forks of which k failed?
 *
 * The posterior under a uniform prior is Beta(1 + k, 1 + n - k). It stays valid when we stop as soon as we are sure,
 * which is the whole point: a clear moment costs four forks and only an ambiguous one costs the full budget.
 */

const LANCZOS = [
  676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905,
  -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

function logGamma(x: number): number {
  const z = x - 1;
  let sum = 0.99999999999980993;
  LANCZOS.forEach((c, i) => (sum += c / (z + i + 1)));
  const t = z + LANCZOS.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(sum);
}

/** The regularized incomplete beta function I_x(a, b): the chance that a Beta(a, b) variable is below x. */
export function betaBelow(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  // The continued fraction converges fast only on this side of the mean.
  if (x > (a + 1) / (a + b + 2)) return 1 - betaBelow(1 - x, b, a);
  const tiny = 1e-300;
  const guard = (v: number) => (Math.abs(v) < tiny ? tiny : v);
  let c = 1;
  let d = 1 / guard(1 - ((a + b) * x) / (a + 1));
  let f = d;
  for (let m = 1; m <= 300; m++) {
    const even = (m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m));
    d = 1 / guard(1 + even * d);
    c = guard(1 + even / c);
    f *= d * c;
    const odd = (-(a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1));
    d = 1 / guard(1 + odd * d);
    c = guard(1 + odd / c);
    f *= d * c;
    if (Math.abs(d * c - 1) < 1e-13) break;
  }
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log1p(-x));
  return (front * f) / a;
}

export interface Tally {
  readonly failed: number;
  readonly of: number;
}

/** The chance that the failure probability behind this tally is above `threshold`. */
export const above = (tally: Tally, threshold: number): number =>
  1 - betaBelow(threshold, 1 + tally.failed, 1 + tally.of - tally.failed);

export type Side = "above" | "below" | "unsure";

export function side(tally: Tally, threshold: number, confidence: number): Side {
  const chance = above(tally, threshold);
  if (chance >= confidence) return "above";
  if (chance <= 1 - confidence) return "below";
  return "unsure";
}

/** The central credible interval of the failure probability. */
export function interval(tally: Tally, mass = 0.9): readonly [number, number] {
  const [a, b] = [1 + tally.failed, 1 + tally.of - tally.failed];
  const quantile = (q: number) => {
    let [lo, hi] = [0, 1];
    for (let i = 0; i < 50; i++) {
      const mid = (lo + hi) / 2;
      if (betaBelow(mid, a, b) < q) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  };
  return [quantile((1 - mass) / 2), quantile((1 + mass) / 2)];
}
