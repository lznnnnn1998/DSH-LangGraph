# Benchmarking dsh-langgraph

**Date:** 2026-12-19–20 (`τ-bench` Airline, baseline + P0/P1/P2 + 2-node hard gate) · 2026-12-09 (`1.7.2` LiveCodeBench
& SciCode) · 2026-11-30 (`1.6.1` / stock / Claude coding baselines) · **Plugin:** `main`
(`1.7.2` + runtime/gating upgrades, with `1.7.2` and `1.6.1` snapshots retained for
comparison) · **DSH:** local `deepseek-harness`
checkout · **Model:** DeepSeek-V4.1-Flash (`deepseek-flash`) on every harness (and user
simulator) · **Host:** one macOS machine.

Three public benchmarks: **τ-bench (Airline)** evaluates multi-turn, policy-gated workflows
where `dsh-langgraph` actually executes durable human-approval gates across OS process
restarts; **LiveCodeBench** and **SciCode** evaluate single-file / sequential coding work
as a non-regression and overhead check. This is a directional comparison, not a leaderboard.

## τ-bench (Airline)

All 50 official test tasks from `sierra-research/tau-bench` (commit `59a200c`, `airline`
domain): 30 tasks requiring one or more database mutations (booking, modifying, or
cancelling reservations, or issuing certificates) and 20 read-only, policy-deny, or
human-transfer tasks. Every task runs as a multi-turn conversation between the agent and
`tau-bench`'s official LLM user simulator (`deepseek-flash`, `temperature=0`, max 20 turns).
Each user turn launches a new `dsh headless --session-id <id>` process against an isolated
in-memory copy of the official database exposed only through `airline_api.py` over loopback
HTTP. Grading uses `tau-bench`'s official deterministic reward: exact SHA-256 match of the
final database state plus required output assertions.

Three arms ran side by side on the same day:

- **Stock DSH (`headless`)**: ordinary loop, no plugin.
- **DSH + plugin `1.7.2` (`lgh`, auto)**: identical prompt to stock; the model decides on
  its own whether to use `langgraph_*`.
- **DSH + plugin `1.7.2` (`lgh`, gated graph)**: stages database-updating calls through a
  generic 4-node GraphSpec JSON workflow (`policy-gated-action.lg.json`: `read_policy` →
  `audit` structured-output `model` node → `confirm` durable `gate` → `execute` `bash` tool
  node only when `verdict.compliant == true` and `decision == "Approve"`).

| Harness | Pass (`pass^1`) | DB-mutation / deny-transfer | Median time · turns | Median outer tokens in / out | `langgraph_*` calls |
|---|---:|---|---:|---:|---|
| Stock DSH (`headless`) | **31/50** (62.0%) | 15/30 · 16/20 | 62s · 5.5 | 17.9K / 5.4K | 0 |
| DSH + plugin `1.7.2` (`lgh`, auto) | **31/50** (62.0%) | 14/30 · 17/20 | 61s · 5.0 | 17.3K / 3.9K | 0 |
| DSH + plugin `1.7.2` (`lgh`, 4-node gated) | **29/50** (58.0%) | 12/30 · 17/20 | 69s · 5.0 | 20.8K / 5.2K | **130** (25/50 tasks) |
| DSH + plugin `main` (`lgh`, 4-node gated + P0) | **28/50** (56.0%) | 10/30 · 18/20 | 43s · 5.0 | 18.7K / 4.9K | **95** (24/50 tasks) |
| DSH + plugin `main` (`lgh`, 4-node hard-gated + P1/P2) | **27/50** (54.0%) | 9/30 · 18/20 | 55s · 5.5 | 20.0K / 6.1K | **133** (27/50 tasks) |
| DSH + plugin `main` (`lgh`, 2-node hard-gated, no `audit`) | **30/50** (60.0%) | 11/30 · 19/20 | **36s** · 5.0 | 18.6K / 4.3K | **100** (25/50 tasks) |

- **Real graph execution across restarts:** on `1.7.2`, the gated-graph arm ran **130**
  `langgraph_*` calls across 25/50 tasks (`25` `langgraph_compose`, `105` `langgraph_run`,
  `0` runtime errors), paused **49** times at `confirm` (`status: "interrupted"`), executed
  **48** resumes (**42 across separate OS process turns via `--session-id`**, `36` approvals
  and `12` rejections), and stopped **6** proposals at `audit`.
- **Effect of the P0 runtime optimizations (`main`, gated + P0):** projecting `spec.output`
  on `interrupted` and `completed` returns (so the 6.1 KB `policy` state field is no longer
  replayed into the outer context), rendering `gate.question` templates from state,
  exposing inner model usage in `report.usage`, and surfacing `pendingInterruptedThreads`
  cut the seam tax sharply while keeping pass rate within single-trial noise (**28/50** vs
  **29/50**; **18/20** on deny/transfer tasks):
  - Across all 50 tasks vs `1.7.2` gated: total outer input tokens fell **20.1%**
    (`1,238.6K → 989.1K`), `langgraph_*` calls dropped from **130 → 95** (`33` interrupts,
    `32` resumes / `28` cross-process, `4` audit rejections, `2` `pendingInterruptedThreads`
    warnings), and median episode time dropped from **69s → 43s** (paired median `-8.1s`,
    faster on 35/50).
  - On the **23 tasks where both gated arms ran LangGraph**: median wall time dropped
    **38%** from **119.3s → 73.5s** (matching stock DSH's **72.8s**; paired `-47.0s` vs
    `1.7.2` gated, `+5.0s` vs stock), and total outer input tokens fell **28.1%**
    (`746.4K → 536.7K`; median `30.3K → 22.7K`, paired `-4.4K` in/task).
  - **Measured inner graph tokens (`report.usage`):** across all 50 tasks, the inner
    `audit` model node made **36** calls totaling **33.8K input**, **38.8K output**, and
    **49.5K cache-read** tokens — previously hidden from `langgraph_run` reports.
- **Zero-regression and conservative auto-triggering:** `dsh-plugin` (auto) tied stock DSH
  at **31/50** (27 both-pass, 15 both-fail, 4 each way; median `-1.5s`, `-0.2K in / -0.5K
  out`) and made **0** autonomous `langgraph_*` calls even on multi-turn confirmation
  tasks — the current prompt leaves graph composition opt-in unless explicitly requested.
- **Hard gating via DSH `ctx.tools.guard()` and per-node reasoning routing (`main`,
  hard-gated + P1/P2):** enabling `config.gatedTools` (regex-matching DB-mutating
  `airline_api.py` calls via `--patch`) and `config.builtinGraphs: false` ran all 50 tasks
  with **0 runtime errors**, **0 false blocks** on read-only queries, **0** direct-bash DB
  bypasses across all 42 mutations (auditing raw session logs confirms `0/43`, `0/42`, and
  `0/42` real direct-bash DB mutations across all three gated runs, with `gatedTools`
  converting that from prompt-advisory into a monotonic runtime guard that blocks direct
  calls, gateless graphs, and spoofed resumes), and **44** cross-process `gate` resumes
  (**18/20** on deny/transfer tasks, **27/50** overall, median **55s**). Setting
  `reasoningEffort: "low"` on the `audit` node trimmed per-call output slightly (~961 vs
  ~1,078 out tokens/call) but triggered more false-positive audit rejections (`9` vs `4`,
  `57` vs `36` inner calls, `83.7K in / 54.8K out`), confirming that strict policy
  auditing should stay at default reasoning while reserving low reasoning for mechanical
  `map` extraction.
- **Removing the redundant same-model `audit` node (`main`, 2-node hard-gated):** forensic
  audit of the 150 earlier 4-node gated runs showed the inner `audit` `model` node saved
  **0** tasks that stock DSH failed, while breaking **8** runs that stock DSH passed via
  false-positive rejections (e.g., hallucinating extra baggage calls or rejecting `&&`
  chains). Simplifying `gallery/specs/policy-gated-action.lg.json` to a pure deterministic
  2-node graph (`confirm` `gate` → `execute` `bash`, `0` inner LLM calls) while keeping
  monotonic `config.gatedTools` enforcement recovered both accuracy and efficiency:
  - **Pass rate rebounded to 30/50 (60.0%)** (`11/30` DB-mutation, **19/20** deny/transfer,
    highest of any arm), within 1 task of stock DSH (`31/50`). Previously `audit`-broken
    tasks (`t05`, `t06`, `t07`) all recovered to pass; inspecting the 4 remaining tasks where
    stock passed and 2-node failed (`t02`, `t04`, `t08`, `t30`) showed pure model/simulator
    variance or upstream `tau-bench` quirks rather than graph failures.
  - **Zero inner LLM overhead and near-stock outer cost:** `0` inner model calls (`0` inner
    tokens vs `57` calls / `83.7K in / 54.8K out` in 4-node P1/P2); across all 50 tasks,
    total tokens dropped to **955.9K in / 398.7K out** (`-20.6% in / -26.0% out` vs 4-node
    P1/P2 total, `+6.3% in / +11.7% out` vs stock DSH's `899.1K / 357.0K`) across **840**
    outer steps (vs `809` stock, `833` auto, `938–944` 4-node gated). On the 25 tasks that
    invoked LangGraph, median wall time fell **41.4%** vs `1.7.2` gated (**117.2s → 68.7s**,
    stock **75.2s**) and outer input tokens fell **31.7%** (`785.1K → 536.0K`, stock
    `479.8K`). Overall median episode time was **36s** (faster than `1.7.2` gated on 42/50,
    paired `-16.9s`; note cross-run wall time also reflects API latency).
  - **Full hard-gate compliance:** **100** `langgraph_*` calls (`25` compose, `73` run, `2`
    threads), **37** durable `confirm` interrupts, **36** resumes (**36/36 cross-process**
    across `--session-id` restarts; `31` approvals, `5` rejections; 1 staged action left
    unapproved when the customer ended the chat), `0` audit rejections, `0` duplicate
    pending-thread warnings, `0` runtime errors, and **0/44** real direct-bash DB mutations
    verified across all 50 raw session logs.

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

## What this says

- **Installing the plugin has zero cost on ordinary work.** Across all three public suites
  with identical prompts, `dsh-plugin 1.7.2` matched stock DSH: **31/50 vs 31/50** on
  τ-bench Airline, **29/30 vs 29/30** on LiveCodeBench, and **198/277 vs 199/277** on
  SciCode's clean-exit sub-steps (206/291 vs 199/291 overall).
- **The model does not self-select graphs under the current prompt.** Across 371 unprompted
  runs (`50` τ-bench + `30` LiveCodeBench + `291` SciCode), `langgraph_*` tools were called
  **0 times**. Graphs remain strictly opt-in until the user or workflow contract asks for a
  durable seam.
- **Durable gating works end-to-end — keep the gate deterministic, skip redundant same-model
  self-audits.** On τ-bench Airline, the initial 4-node spec with an inner same-model
  `audit` node incurred heavy seam tax (`69s` median, `1.5–2×` outer tokens on gated tasks)
  and dragged accuracy down (`29 → 28 → 27/50`) through false-positive self-rejections
  (doubled when `audit` ran at `reasoningEffort: "low"`). After the runtime upgrades on
  `main` (`spec.output` projection, `gate.question` templates, `config.gatedTools` hard
  gating via `ctx.tools.guard()`) and simplifying `policy-gated-action.lg.json` to a pure
  deterministic 2-node graph (`confirm` → `execute`, `0` inner LLM calls), accuracy
  rebounded to **30/50 (60.0%)** (within 1 task of stock DSH's **31/50**), with **36/36**
  cross-process gate resumes, **0/44** direct-bash DB bypasses, **0** inner LLM tokens, and
  only **+6.3% input / +11.7% output** total token overhead across all 50 tasks (`36s`
  median wall time). Reach for a graph when durable checkpoints, monotonic hard tool gates,
  or explicit human approval boundaries are requirements of the job — and reserve inner
  `model` audit nodes for genuinely distinct stronger verifiers or external rule checks, not
  a second copy of the same model.

## Threats to validity

One run per cell (`pass^1`), one model (`deepseek-flash`), one host.

- **Simulated user and protocol differences (τ-bench):** `tau-bench` uses an LLM user
  simulator (`deepseek-flash`, `temperature=0`), which introduces stochastic conversation
  drift even at temperature 0; `pass^1` differences of 1–3 tasks are within single-trial
  variance. DSH agents invoke the 14 official tools through `airline_api.py` via `bash`
  rather than native function-calling schemas, so results are comparable across the DSH
  arms rather than directly against published native tool-calling leaderboards.
- **Cross-date comparison (coding suites):** the `1.7.2` LiveCodeBench and SciCode arms ran
  on 2026-12-09 against the same pinned datasets, while the stock DSH, `1.6.1` plugin and
  Claude Code baselines are from 2026-11-30. The three baseline τ-bench Airline arms ran
  together on 2026-12-19 (tasks 0–32 at concurrency 10; after a quota top-up, tasks 33–49
  and task 30 gated resumed at concurrency 4, with quota-aborted rows discarded and re-run
  cleanly); the three follow-up `main` gated arms (P0, P1/P2, and 2-node hard-gated) each
  ran cleanly across all 50 tasks at concurrency 4 on 2026-12-19–20.
- **Concurrency:** LiveCodeBench `1.7.2` ran five tasks in parallel (sequential in
  `1.6.1`); SciCode `1.7.2` ran five chains in parallel for the first 41 steps and ten
  chains for the remaining 250 steps (five chains in `1.6.1`).
- **Environment and tool surfaces:** 31 of 291 SciCode test assertions import
  `scicode.compare.cmp`, which is not installed on this host and fails identically on every
  arm that runs grading. DSH's `headless` and `lgh` profiles expose built-in `web_search`
  and `web_fetch` tools (invoked on 2/30 LiveCodeBench tasks, 59/291 SciCode steps, and 2
  calls in τ-bench gated), whereas the Claude Code arm was limited to file tools and
  `python3` via `--allowedTools`.
- **Chaining and accounting:** SciCode sub-steps are chained so an early failure cascades;
  three `1.6.1` LiveCodeBench cells were re-run after a budget change; DSH `step_end`
  counts outer agent tokens (excluding inner `langgraph:model` node calls logged in
  Trajectory); Claude Code input counts include cache reads. Treat differences of a few
  tasks or steps as noise.

## Data and method

- τ-bench (Airline): `sierra-research/tau-bench` (commit `59a200c`), all 50 test tasks,
  official policy (`wiki.md`), 14 official tools, and official deterministic database-hash
  and output grader.
- LiveCodeBench: `livecodebench/code_generation_lite`, file `test6.jsonl`, 30 problems
  chosen by a fixed seed; grading is the benchmark's private tests.
- SciCode: `SciCode1/SciCode` problems plus the official numeric targets
  (`test_data.h5`), graded with the authors' assertions.
- The harness used for all three suites is kept outside this repository; the numbers above
  are produced by running the same task text, model and judge through each harness.
