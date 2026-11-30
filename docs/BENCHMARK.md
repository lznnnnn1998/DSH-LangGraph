# Benchmarking dsh-langgraph

**Date:** 2026-11-30 · **Plugin:** 1.6.1 snapshot (before the 1.7.0 changes) · **DSH:** local `deepseek-harness` checkout ·
**Model:** DeepSeek-V4.1-Flash (`deepseek-flash`) on every harness · **Host:** one macOS
machine.

Two public benchmarks and one case study. The benchmarks compare the stock DSH ordinary
loop, the plugin's ordinary loop, and Claude Code on identical tasks with the same model;
the case study shows what a composed graph costs when a human signature is part of the
work. This is a directional comparison, not a leaderboard.

## LiveCodeBench

Thirty problems from `livecodebench/code_generation_lite` (release file `test6.jsonl`, an
AtCoder slice), ten each of easy, medium and hard, chosen by a fixed seed over a hash of
the question id. The sample, the release and the source file's sha256 are pinned; the data
is downloaded, never redistributed.

The agent gets the statement as `problem.txt` and must write `solution.py`; grading runs
that program against LiveCodeBench's private tests, which the agent never sees. Each run
has an 1800s budget.

| Harness | Pass | Easy / medium / hard | Median time | Median tokens in / out |
|---|---:|---|---:|---:|
| Stock DSH (`headless`) | **29/30** | 10/10 · 10/10 · 9/10 | 23s | 9.1K / 1.5K |
| DSH + plugin (`lgh`) | **29/30** | 10/10 · 10/10 · 9/10 | 33s | 9.4K / 1.8K |
| Claude Code CLI | **29/30** | 10/10 · 10/10 · 9/10 | 21s | 148.8K / 1.1K |

Claude Code runs with `--model deepseek-flash` against DeepSeek's Anthropic-compatible
endpoint, so all three arms see the same model. Its input count includes its system prompt
and cache reads, so token columns are only comparable within a harness.

- Every harness passes 29 of 30 and misses the **same** problem, `abc397_d`, on hidden test
  39. Easy and medium are swept by all three.
- Three cells were first cut off by a 600s budget — `arc196_d` for the plugin and Claude
  Code, `arc196_c` for Claude Code — and were re-run at 1800s, where all three passed. The
  spread in the first pass was the budget, not the harness.
- Paired against stock on the same 30 problems, the plugin was faster on 13, slower on 16
  and even on 1: a median difference of **+2s** and **+27 output tokens**. No graph was
  composed during the arm — on a single-file task the plugin stays with the ordinary loop.

## SciCode

Sixty-five problems, 291 sub-steps, from `SciCode1/SciCode`. Each sub-step is one function,
and later steps may use the code written earlier; grading compares the output against the
authors' numeric targets, which the agent never sees. The protocol mirrors the official
evaluation: one agent run per sub-step, with the code already written placed above the new
file. Steps of one problem are sequential; different problems and harnesses run in
parallel.

| Harness | Steps passed | Problems with every step | Median step time |
|---|---:|---:|---:|
| Stock DSH (`headless`) | **199/291** (68.4%) | 21/65 | 60s |
| DSH + plugin (`lgh`) | **183/291** (62.9%) | 17/65 | 64s |
| Claude Code CLI | **111/291** (38.1%) | 6/65 | 115s |

- A sub-step has no visible test: the function has to exist before anything can check it,
  and a wrong sign, unit or boundary condition fails the hidden targets. This is a much
  harder sample than the three-problem pilot that preceded it.
- Pairing the two DSH arms step by step gives 169 both-pass, 78 both-fail, 30 stock-pass
  and plugin-fail, 14 the other way. The raw difference is real at the step level, but
  steps inside a problem are chained — one failure propagates to later steps — so treat it
  as directional, not as a significant gap.
- Claude Code's lower rate is mostly chain effects: its first failure in a problem tends to
  take the rest of that problem with it.

## Case study: a 12-topic brief

A real DSH Web session, recorded as the demo video: read 12 topic files, extract one
Topic / Claim / Risk row per file, draft an outline, pause for a human, then write the
brief. It is the one place where a composed graph was compared against the loop on the
same work.

| Approach | Wall | Steps | Tokens | Result |
|---|---:|---:|---:|---|
| Ordinary loop + native question | 53s | 7 | 124K | correct 12-row brief |
| Coarse agent graph + gate | 1m38s | 17 | 462K | correct after a manual heading fix |
| Fine map graph + gate | 55s | 9 | 226K | correct 12 rows; gate/resume |

The fine graph is two 12-item maps (read + extract), an outline model, a human gate, a
compose model and a write. It is slower than the ordinary loop by ~2s, uses ~1.8× the
reported tokens, and is about **half** the coarse agent graph. It is the first shape where
the explicit fan-out, the human signature and the durable thread start to earn their
overhead — and even there the loop is cheaper in tokens.

## What this says

- **The plugin does not slow down ordinary work.** It matched stock DSH exactly on
  LiveCodeBench (29/30 each, same miss) and stayed within a few points on SciCode's chained
  sub-steps.
- **No graph was composed on either public benchmark.** Neither has a seam the graph tools
  are for: no unknown fan-out, no human signature, no pause across a restart. The ordinary
  loop is the default, and it stayed that way.
- **A graph is a seam tax.** In the 12-topic case the loop is still cheapest; the graph buys
  an explicit, resumable seam at a token cost. Reach for one when that seam is the work.

## Threats to validity

One run per cell, one model, one host. LiveCodeBench is 30 AtCoder problems judged in
Python; SciCode is chained sub-steps where an early failure cascades; the case study is one
Web session. Three LiveCodeBench cells were re-run after a budget change. Concurrency in the
SciCode arm (five chains at once) may have added contention. Token accounting differs by
harness and includes cache reads. Treat every difference of one or two tasks as noise.

## Data and method

- LiveCodeBench: `livecodebench/code_generation_lite`, file `test6.jsonl`, 30 problems
  chosen by a fixed seed; grading is the benchmark's private tests.
- SciCode: `SciCode1/SciCode` problems plus the official numeric targets
  (`test_data.h5`), graded with the authors' assertions.
- The harness used for both arms is kept outside this repository; the numbers above are
  produced by running the same task text, model and judge through each harness.
