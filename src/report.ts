import type { Measured, Moment, Run } from "./lab.ts";
import { interval, type Tally } from "./stats.ts";

export interface Findings {
  readonly session: string;
  readonly image: string;
  readonly run: string;
  readonly made: string;
  readonly threshold: number;
  readonly hunted: Tally;
  readonly before: Measured<Moment>;
  readonly after: Measured<Moment> | undefined;
  readonly width: number;
  readonly failure: Pick<Run<Moment>, "why" | "endedAt" | "log">;
  readonly curve: readonly (Measured<Moment> & { readonly onPath: boolean })[];
  readonly looks: { readonly before: string; readonly after: string | undefined; readonly command: string };
  readonly forks: number;
  readonly tookMs: number;
}

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
export const seconds = (ms: number) => `${(ms / 1000).toFixed(3)} s`;
export const percent = (tally: Tally) => (tally.of === 0 ? "unknown" : `${Math.round((100 * tally.failed) / tally.of)}%`);

function chart(found: Findings): string {
  const [width, height, left, right, top, bottom] = [920, 340, 52, 24, 34, 44];
  const end = found.failure.endedAt * 1.02;
  const x = (at: number) => left + (at / end) * (width - left - right);
  const y = (p: number) => top + (1 - p) * (height - top - bottom);
  const step = [100, 200, 500, 1000, 2000, 5000, 10_000, 30_000, 60_000, 300_000, 600_000].find((s) => end / s <= 10) ?? 3_600_000;
  const parts: string[] = [];
  for (const p of [0, 0.25, 0.5, 0.75, 1]) {
    parts.push(`<line class="grid" x1="${left}" x2="${width - right}" y1="${y(p)}" y2="${y(p)}"/><text class="tick" x="${left - 8}" y="${y(p) + 4}" text-anchor="end">${p * 100}%</text>`);
  }
  for (let at = 0; at <= end; at += step) parts.push(`<text class="tick" x="${x(at)}" y="${height - bottom + 18}" text-anchor="middle">${at / 1000}</text>`);
  parts.push(`<text class="tick" x="${width - right}" y="${height - 6}" text-anchor="end">seconds into the run</text>`);
  const [lo, hi] = [found.before.moment.at, found.after?.moment.at ?? found.failure.endedAt];
  const late = (lo + hi) / 2 > end * 0.6;
  parts.push(`<rect class="band" x="${x(lo)}" y="${top}" width="${Math.max(2, x(hi) - x(lo))}" height="${height - top - bottom}"/>`);
  parts.push(`<text class="mark" x="${late ? x(lo) - 6 : x(hi) + 6}" y="${top - 12}" text-anchor="${late ? "end" : "start"}">tipping point</text>`);
  parts.push(`<line class="failure" x1="${x(found.failure.endedAt)}" x2="${x(found.failure.endedAt)}" y1="${top}" y2="${height - bottom}"/>`);
  // Past the tipping point the curve is at the top, so the bottom is free.
  parts.push(`<text class="mark" x="${x(found.failure.endedAt) - 6}" y="${y(0.04)}" text-anchor="end">failure shows</text>`);
  const path = found.curve.filter((one) => one.onPath && one.of > 0);
  parts.push(`<polyline class="line" points="${path.map((one) => `${x(one.moment.at)},${y(one.failed / one.of)}`).join(" ")}"/>`);
  for (const one of found.curve) {
    if (one.of === 0) continue;
    const [low, high] = interval(one);
    const cx = x(one.moment.at);
    const label = `${seconds(one.moment.at)}: ${one.failed} of ${one.of} forks failed (90% interval ${Math.round(low * 100)} to ${Math.round(high * 100)}%)${one.onPath ? "" : ", on an earlier recording"}`;
    parts.push(`<g class="${one.onPath ? "dot" : "dot aside"}" tabindex="0" data-tip="${escape(label)}"><title>${escape(label)}</title><line x1="${cx}" x2="${cx}" y1="${y(high)}" y2="${y(low)}"/><circle cx="${cx}" cy="${y(one.failed / one.of)}" r="4.5"/><circle class="hit" cx="${cx}" cy="${y(one.failed / one.of)}" r="13"/></g>`);
  }
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Chance of failure for forks taken at each moment of the run">${parts.join("")}</svg>`;
}

export function report(found: Findings): string {
  const { before, after, failure } = found;
  const hi = after?.moment.at ?? failure.endedAt;
  const rows = found.curve.map((one) =>
    `<tr><td>${seconds(one.moment.at)}</td><td>${one.failed} of ${one.of}</td><td>${percent(one)}</td><td>${one.side}${one.sure ? "" : " (budget ran out)"}</td><td>${one.onPath ? "" : "earlier recording"}</td><td><code>${escape(one.moment.id)}</code></td></tr>`).join("\n");
  const look = (title: string, text: string | undefined) => text === undefined ? "" : `<div><h3>${title}</h3><pre>${escape(text.trimEnd() || "(nothing)")}</pre></div>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tipping point ${escape(found.session)}</title>
<style>
:root { color-scheme: light; --page: #fff; --ink: #191919; --soft: #666; --rule: #e4e4e4; --series: #257de0; --band: #0000001c; --code: #f5f5f5; }
@media (prefers-color-scheme: dark) { :root { color-scheme: dark; --page: #191919; --ink: #efefef; --soft: #9c9c9c; --rule: #333; --series: #338ced; --band: #ffffff2b; --code: #242424; } }
body { margin: 0 auto; max-width: 960px; padding: 40px 20px 64px; background: var(--page); color: var(--ink); font: 16px/1.5 system-ui, sans-serif; }
h1 { font-size: 30px; line-height: 1.2; margin: 0 0 8px; text-wrap: balance; } h2 { font-size: 19px; margin: 40px 0 8px; } h3 { font-size: 15px; margin: 0 0 6px; }
p { max-width: 68ch; margin: 8px 0; } .soft { color: var(--soft); }
pre, code { font: 13px/1.5 ui-monospace, monospace; } pre { background: var(--code); padding: 12px; overflow: auto; max-height: 320px; margin: 0; }
svg { width: 100%; height: auto; overflow: visible; margin-top: 20px; } .scroll { overflow-x: auto; } .scroll svg { min-width: 600px; }
.grid { stroke: var(--rule); } .tick { fill: var(--soft); font-size: 12px; } .mark { fill: var(--ink); font-size: 13px; }
.band { fill: var(--band); } .failure { stroke: var(--soft); stroke-dasharray: 3 4; } .line { fill: none; stroke: var(--series); stroke-width: 2; stroke-linejoin: round; }
.dot line { stroke: var(--series); stroke-width: 2; opacity: .35; } .dot circle { fill: var(--series); stroke: var(--page); stroke-width: 2; } .aside { opacity: .35; } .dot .hit { fill: transparent; stroke: none; }
.dot:focus { outline: none; } .dot:focus circle:not(.hit), .dot:hover circle:not(.hit) { r: 6.5; }
#tip { min-height: 1.5em; margin: 0; } table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; } td, th { text-align: left; padding: 6px 12px 6px 0; border-bottom: 1px solid var(--rule); white-space: nowrap; }
.pair { display: grid; gap: 20px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); } .pair > div { min-width: 0; }
</style></head><body>
<h1>It was inevitable ${seconds(failure.endedAt - hi)} before it showed</h1>
<p>Forks taken at ${seconds(before.moment.at)} failed ${percent(before)} of the time. ${after ? `Forks taken at ${seconds(after.moment.at)} failed ${percent(after)} of the time.` : "Every moment recorded after that led to the same place: it tipped after the last one."} The failure itself (${escape(failure.why)}) came at ${seconds(failure.endedAt)}.</p>
<p class="soft"><code>${escape(found.run)}</code> in <code>${escape(found.image)}</code>, ${escape(found.made)}. ${found.forks} machines in ${Math.round(found.tookMs / 1000)} s. The failure was caught in run ${found.hunted.of} from the start.</p>
<div class="scroll">${chart(found)}</div><p id="tip" class="soft" aria-live="polite">Chance that a machine carried on from each moment fails. Point at one for its figures.</p>
${after ? `<h2>Reproduce it</h2><p>This point holds the memory, processors and disks of the machine just after it tipped. Machines started from it fail ${percent(after)} of the time, in ${seconds(failure.endedAt - hi)}.</p><pre>tipping replay ${escape(after.moment.id)}</pre>` : ""}
<h2>What each side looked like</h2><p class="soft"><code>${escape(found.looks.command)}</code></p>
<div class="pair">${look(`Before, ${seconds(before.moment.at)}`, found.looks.before)}${look(`After, ${seconds(hi)}`, found.looks.after)}</div>
<h2>The end of the failing run's log</h2><pre>${escape(failure.log.trimEnd().split("\n").slice(-30).join("\n"))}</pre>
<h2>Every moment measured</h2><div class="scroll"><table><thead><tr><th>Moment</th><th>Failed</th><th>Rate</th><th>Against ${found.threshold * 100}%</th><th></th><th>Point</th></tr></thead><tbody>
${rows}
</tbody></table></div>
<script>
const tip = document.getElementById("tip"), idle = tip.textContent;
for (const dot of document.querySelectorAll(".dot")) {
  for (const on of ["pointerenter", "focus"]) dot.addEventListener(on, () => (tip.textContent = dot.dataset.tip));
  for (const off of ["pointerleave", "blur"]) dot.addEventListener(off, () => (tip.textContent = idle));
}
</script></body></html>
`;
}
