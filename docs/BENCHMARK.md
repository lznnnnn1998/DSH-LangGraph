# Benchmarking dsh-langgraph

**Date:** 2026-12-09 (`1.7.2` plugin arms) · 2026-11-30 (`1.6.1` / stock / Claude baselines) ·
**Plugin:** `1.7.2` (with the `1.6.1` snapshot retained for comparison) · **DSH:** local
`deepseek-harness` checkout · **Model:** DeepSeek-V4.1-Flash (`deepseek-flash`) on every
harness · **Host:** one macOS machine.

Two public benchmarks and one case study. The benchmarks compare the stock DSH ordinary
loop, the plugin's ordinary loop (`1.6.1` and `1.7.2`), and Claude Code on identical tasks
with the same model; the case study shows what a composed graph costs when a human signature
is part of the work. This is a directional comparison, not a leaderboard.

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
| DSH + plugin `1.7.2` (`lgh`) | **29/30** | 10/10 · 10/10 · 9/10 | 15s | 9.3K / 1.4K |
| Stock DSH (`headless`, `1.6.1` run) | **29/30** | 10/10 · 10/10 · 9/10 | 23s | 9.1K / 1.5K |
| DSH + plugin `1.6.1` (`lgh`) | **29/30** | 10/10 · 10/10 · 9/10 | 33s | 9.4K / 1.8K |
| Claude Code CLI (`1.6.1` run) | **29/30** | 10/10 · 10/10 · 9/10 | 21s | 148.8K / 1.1K |

Claude Code runs with `--model deepseek-flash` against DeepSeek's Anthropic-compatible
endpoint, so every arm sees the same model. Its input count includes its system prompt
and cache reads, so token columns are only comparable within a harness.

- Every arm passes 29 of 30 and misses the **same** problem, `abc397_d`, on hidden test
  39. Easy and medium are swept by all four rows.
- On `1.7.2`, all 30 runs exited cleanly with zero timeouts (`arc196_d` finished in 352s
  and `arc196_c` in 523s). In the 2026-11-30 baseline, three cells had first hit a 600s
  budget (`arc196_d` for the plugin and Claude Code, `arc196_c` for Claude Code) and passed
  when re-run at 1800s.
- Paired against `1.6.1` stock DSH on the same 30 problems, `1.7.2` was faster on 25 and
  slower on 5: a median difference of **-7s**, **+26 input tokens** and **-15 output
  tokens**. Paired against `1.6.1` plugin, `1.7.2` was faster on 23, slower on 6 and even
  on 1 (**-6.5s**, **-5 input tokens**, **-31 output tokens**). Cross-date wall-time gains
  likely reflect API latency as much as plugin changes; token counts stayed essentially
  flat.
- **0** `langgraph_*` tool calls were made across all 30 tasks — on a single-file task the
  plugin stays with the ordinary loop.

## SciCode

Sixty-five problems, 291 sub-steps, from `SciCode1/SciCode`. Each sub-step is one function,
and later steps may use the code written earlier; grading compares the output against the
authors' numeric targets, which the agent never sees. The protocol mirrors the official
evaluation: one agent run per sub-step, with the code already written placed above the new
file. Steps of one problem are sequential; different problems run in parallel.

| Harness | Steps passed | Problems with every step | Median step time |
|---|---:|---:|---:|
| DSH + plugin `1.7.2` (`lgh`) | **206/291** (70.8%) | 18/65 | 53s |
| Stock DSH (`headless`, `1.6.1` run) | **199/291** (68.4%) | 21/65 | 60s |
| DSH + plugin `1.6.1` (`lgh`) | **183/291** (62.9%) | 17/65 | 64s |
| Claude Code CLI (`1.6.1` run) | **111/291** (38.1%) | 6/65 | 115s |

- A sub-step has no visible test: the function has to exist before anything can check it,
  and a wrong sign, unit or boundary condition fails the hidden targets. Across all 65
  problems, **31 of 291** official test assertions (spanning 20 problems) import
  `scicode.compare.cmp`, which is not installed in this host's Python environment and
  fails identically whenever grading runs. That caps the reachable score in this setup at
  **260/291** (45/65 full problems); on those 260 gradable steps, `1.7.2` passed
  **206/260 (79.2%)**.
- **Why `1.7.2` is higher than `1.6.1` plugin (+23 steps):** `1.7.2` completed all 291
  steps with `0` non-zero exits and `0` timeouts. In the 2026-11-30 run, a mid-run DSH
  boot-resolver error (`MODULE_NOT_FOUND` in `profile-resolution/resolver.ts`) and timeouts
  aborted 14 steps in stock DSH (13 boot errors, 1 timeout) and 18 steps in the `1.6.1`
  plugin arm (14 boot errors, 3 timeouts, 1 exit-1). Restricting paired comparisons to
  steps where both arms exited cleanly (`exit 0`):
  - **`1.7.2` vs stock DSH** (`n = 277`): **198 vs 199** passed (184 both-pass, 14 `1.7.2`
    only, 15 stock only) — effectively tied (`-1` step). Over all 291 steps: 184 both-pass,
    70 both-fail, 22 `1.7.2` only, 15 stock only; median step time **-8s** (faster on 175,
    slower on 114, even on 2) and median output **-433 tokens**.
  - **`1.7.2` vs `1.6.1` plugin** (`n = 273`): **194 vs 183** passed (170 both-pass, 24
    `1.7.2` only, 13 `1.6.1` only). Over all 291 steps: 170 both-pass, 72 both-fail, 36
    `1.7.2` only, 13 `1.6.1` only; median step time **-5s** and median tokens **-138 in /
    -131 out** (17.7K in / 7.4K out on `1.7.2` vs 17.8K / 7.3K on `1.6.1`).
- **0** `langgraph_*` tool calls were made across all 291 sub-steps.
- Claude Code's lower rate is mostly chain effects: its first failure in a problem tends to
  take the rest of that problem with it.

## Case study: a 12-topic brief

A real DSH Web session (recorded during the `1.6.1` baseline as the demo video): read 12
topic files, extract one Topic / Claim / Risk row per file, draft an outline, pause for a
human, then write the brief. It is the one place where a composed graph was compared
against the loop on the same work.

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

- **The plugin does not slow down ordinary work.** On `1.7.2` it matched stock DSH on
  LiveCodeBench (29/30 each, same single miss) and tied stock DSH on SciCode's clean-exit
  sub-steps (198/277 vs 199/277; 206/291 vs 199/291 overall), with flat token usage.
- **No graph was composed on either public benchmark.** Across all 321 ordinary coding runs
  in `1.7.2` (30 LiveCodeBench + 291 SciCode sub-steps), `langgraph_*` tools were called
  **0 times**. Neither benchmark has a seam the graph tools are for — no unknown fan-out,
  no human signature, no pause across a restart — so the ordinary loop stayed the default.
- **A graph is a seam tax.** In the 12-topic case the loop is still cheapest; the graph buys
  an explicit, resumable seam at a token cost. Reach for one when that seam is the work.

## Threats to validity

One run per cell, one model, one host.

- **Cross-date comparison:** the `1.7.2` plugin arms ran on 2026-12-09 against the same
  pinned datasets, while the stock DSH, `1.6.1` plugin and Claude Code baselines are from
  2026-11-30. Server-side latency, caching or serving updates between dates can shift
  wall-clock times independently of plugin changes.
- **Concurrency:** LiveCodeBench `1.7.2` ran five tasks in parallel (sequential in
  `1.6.1`); SciCode `1.7.2` ran five chains in parallel for the first 41 steps and ten
  chains for the remaining 250 steps (five chains in `1.6.1`).
- **Environment and tool surfaces:** 31 of 291 SciCode test assertions import
  `scicode.compare.cmp`, which is not installed on this host and fails identically on every
  arm that runs grading. DSH's `headless` and `lgh` profiles expose built-in `web_search`
  and `web_fetch` tools (invoked on 2/30 LiveCodeBench tasks and 59/291 SciCode steps in
  `1.7.2`), whereas the Claude Code arm was limited to file tools and `python3` via
  `--allowedTools`.
- **Chaining and accounting:** SciCode sub-steps are chained so an early failure cascades;
  three `1.6.1` LiveCodeBench cells were re-run after a budget change; the case study is
  one Web session; token accounting differs by harness and includes cache reads. Treat
  differences of a few tasks or steps as noise.

## Data and method

- LiveCodeBench: `livecodebench/code_generation_lite`, file `test6.jsonl`, 30 problems
  chosen by a fixed seed; grading is the benchmark's private tests.
- SciCode: `SciCode1/SciCode` problems plus the official numeric targets
  (`test_data.h5`), graded with the authors' assertions.
- The harness used for both arms is kept outside this repository; the numbers above are
  produced by running the same task text, model and judge through each harness.
