# Tipping Point

**Finds the instant a flaky failure became inevitable, by forking a running [virtax](https://virtax.dev) machine from every moment of its life.**

A flaky test fails at second ten. The bug happened at second four, silently, and the log says nothing about it. You can rerun it a hundred times and look at the same useless last line.

Tipping Point catches one failing run while recording it as a trail of virtax points. Then it goes back along that run and asks each moment a question no log can answer: *if I carry on from here, does it still fail?* It answers by doing it, dozens of times, in forks that have the same memory, the same threads and the same open files.

- Before the damage is done, forks mostly pass.
- After it, every fork fails, however long before the symptom that is.

The place where one turns into the other is the tipping point. You get it as a time, and as two points you can start machines from: one just before, one just after. The second is a reproducer. A failure you saw once in twenty runs now happens nearly every time.

![The report of a real run: forks fail 14% of the time early on, 38% at 18 seconds, and every time at 24 seconds](docs/report.png)

That is a real run of the example below, on virtax 0.1.28:

```text
caught a failure in run 1: exit code 1 at 27.570 s, with 4 points along the way
     0.000 s  ███░░░░░░░░░░░░░░░░░    1/7  still open
    12.044 s  ███░░░░░░░░░░░░░░░░░    1/7  still open
    18.088 s  ████████░░░░░░░░░░░░    3/8  still open (budget ran out)
    24.037 s  ████████████████████    4/4  too late
tipped between 18.088 s and 24.037 s (5949 ms)
```

`tipping replay` on the point it kept then failed 6 times out of 6.

The cluster ran on an emulated processor, with no hardware virtualization under it, so everything took many times longer than it should: the workload's ten seconds took 27, and the run kept few points. The options were `--parallel 2 --every 1500 --points 8 --forks 8 --final 6 --zooms 0`, with `LEDGER_FEE_SHARE=0.002` to make the bug likelier. On a real server the defaults are far finer.

## Why it needs virtax

A debugger that records and replays shows you one execution. This needs many *different* futures of one exact state, which takes a snapshot of a whole running machine, cheap enough to take many times a second and to start fifty machines from.

| What it does | What it uses |
|---|---|
| Record a run | `machine.capture` at a steady pace while the workload runs. Nothing is copied, so the run goes on |
| Ask a moment "does it still fail?" | `disk.copy` of the point's boot disk and `machine.create` from the point, many at once |
| Keep copies from acting on the world | a private `network` with egress off, set before the first capture, so no fork is ever let out |
| Know it is over | an `exec` that waits inside the fork for the workload's exit code |
| Hand you the bug | the two points stay, named and labelled. Everything else is removed |

## Try it

You need Node 22.18 or later and a virtax cluster. [One server](https://docs.virtax.dev/setup/install/one-server) is enough.

```bash
npm install
npm link
```

```bash
export VIRTAX_API=203.0.113.10
export VIRTAX_API_KEY="$(cat .virtax-state/api-key)"
```

```bash
tipping find --image docker.io/library/python:3.13-alpine \
  --copy examples/ledger/ledger.py:/app/ledger.py \
  --run "python3 /app/ledger.py"
```

It writes `.tipping/<session>/report.html`, with the curve, both sides and the log, and `findings.json` for programs.

Then use the point it kept:

```bash
tipping replay pnt_...                       # how often does it fail from here?
tipping replay pnt_... --do "some command"   # and if I do this first?
```

`--do` turns a guess about the cause into an experiment: run something in each fork before it carries on, and see whether the outcome changes.

`tipping --help` lists every option. `tipping clean` removes what a killed session left; `--all` removes the kept points as well.

### The example

[`examples/ledger/ledger.py`](examples/ledger/ledger.py) moves money between accounts on four threads for ten seconds, then audits the books. About one run in ten fails the audit. (Spoiler: a transfer with a fee reads the balance, waits 2 ms for a quote and writes the balance back. A transfer that lands in between is lost.)

## How it works

**1. Hunt.** Boot the image once, run `--setup`, cut the network off and capture the *root*. Start many forks of the root, launch the workload in each, and record every one, because nobody knows which will fail. Nobody knows how long they run either. So when a trail is full, every other point is let go and the pace halves: it always spans the whole run, evenly, with a bounded number of points. Runs that pass throw theirs away.

**2. Bisect.** Along the failing run, let *p(t)* be the chance that a machine carried on from *t* fails. At the start it is the base rate. At the end it is 1, because the run did fail. Bisection keeps one moment below the threshold and one above it, so there is always a crossing between them. It does not need *p* to rise steadily.

**3. Zoom.** Go to the last moment that was still open, hunt for another failure from there, and record it more finely. The path stays a real one: each part carries on from the memory of the part before.

**4. Settle.** Fork each side `--final` more times for the figures in the report, look around inside both, and remove the rest.

### Being sure, cheaply

Each moment's failures are read as a Beta posterior, and forks stop as soon as that is 95% sure on which side of the threshold the moment lies. A clear moment takes four forks. Only an unclear one takes the full `--forks`, and is marked in the report if the budget ran out.

One trap is worth naming. Crashes end sooner than runs that pass. If you count results as they arrive and stop once you are sure, you stop on a sample full of crashes. Results here are counted in the order the runs were *started* ([`inOrder`](src/search.ts)), and a [test](test/search.test.ts) holds it to that.

### What a fork does and does not randomize

Forks differ in timing and scheduling, and virtax reseeds the kernel's random pool in each. A generator seeded inside your process is copied with its memory, so all forks draw the same numbers from it. That is useful to know when you read a result: if forks from the very start always agree, the failure depends on the seed, not on timing.

## Limits

- The workload has to run in one `oci` machine, and the image needs `sh`, `sleep` and `tail`.
- Forks are cut off from the network unless you pass `--egress`. Connections to the outside do not survive a fork.
- Times come from the host's clock around each call, so they are good to the latency of a virtax call, not to the microsecond.
- A fork's wall clock is set to now, so a workload that compares wall-clock times across a capture sees a jump.
- After a zoom, the tipping point is that of the newly recorded failure, which shares its past with the first one up to the zoom.
- A capture holds the machine still for an instant. That can shift a race, as any observer can.

## Development

```bash
npm run check
npm test
```

The search is tested against simulated worlds that know the true instant, and the virtax driver against the SDK's own fake control plane (`virtax/testing`).

| File | |
|---|---|
| [`src/search.ts`](src/search.ts) | hunt, bisect, zoom |
| [`src/stats.ts`](src/stats.ts) | when to stop forking |
| [`src/virtax.ts`](src/virtax.ts) | points, forks, recording, cleaning up |
| [`src/report.ts`](src/report.ts) | the report |
| [`src/cli.ts`](src/cli.ts) | the command |

## What is new

All of it was written during the virtax holiday hackathon, 21 December 2026 to 2 January 2027. It uses the `virtax` npm package and nothing else at run time.

Apache-2.0.
