# Benchmarking dsh-langgraph

**Model:** DeepSeek-V4.1-Flash (`deepseek-flash`) across all harnesses and user simulators · **Host:** single macOS machine · **Runs:** 2026-11-30 to 2026-12-20.

Three public benchmarks test two questions:
1. **Does durable gating work under real multi-turn restarts without hurting accuracy or blowing up cost?** → **τ-bench (Airline)**
2. **Does installing the plugin regress ordinary coding work?** → **LiveCodeBench** & **SciCode**

## Summary

- **Zero overhead on ordinary work:** with identical prompts, `dsh-langgraph` matches stock DSH across all three suites (**31/50** vs **31/50** on τ-bench, **29/30** vs **29/30** on LiveCodeBench, **198/277** vs **199/277** on clean-exit SciCode steps) and makes **0** autonomous `langgraph_*` calls across 371 unprompted runs.
- **Deterministic hard gating works across OS restarts:** routing database writes through the 2-node [`policy-gated-action.lg.json`](../gallery/specs/policy-gated-action.lg.json) (`confirm` gate → `execute` bash) with `config.gatedTools` achieves **30/50 (60.0%)** on τ-bench Airline (within 1 task of stock DSH), **36/36** cross-process gate resumes, **0/44** direct-bash write bypasses, **0** inner LLM tokens, and **+6.3% input / +11.7% output** total token overhead.
- **Skip redundant same-model self-audits:** an earlier 4-node spec with an inner same-model `audit` node dropped accuracy to **27–29/50** (`+25–50%` tokens) from false-positive rejections. Keep gates deterministic; reserve inner `model` verifiers for a genuinely stronger model or external rule check.

## τ-bench (Airline)

All 50 official test tasks from `sierra-research/tau-bench@59a200c` (30 requiring database mutations; 20 read-only, policy-deny, or human-transfer). Each user turn spawns a fresh `dsh headless --session-id` process against an isolated loopback `airline_api.py`, graded by official final DB hash + output assertions.

| Harness | Pass (`pass^1`) | DB-mut / non-mut | Median time · turns | Median tokens in / out | `langgraph_*` calls | Direct bash DB writes |
|---|---:|---|---:|---:|---|---:|
| Stock DSH | **31/50** (62.0%) | 15/30 · 16/20 | 62s · 5.5 | 17.9K / 5.4K | 0 | 59/59 |
| DSH + plugin (auto) | **31/50** (62.0%) | 14/30 · 17/20 | 61s · 5.0 | 17.3K / 3.9K | 0 | 46/46 |
| DSH + plugin (hard-gated) | **30/50** (60.0%) | 11/30 · 19/20 | **36s** · 5.0 | 18.6K / 4.3K | **100** (25 tasks) | **0/44** |

- **Hard-gated execution:** 37 durable `confirm` interrupts, **36/36** cross-process resumes across `--session-id` restarts (31 approvals, 5 rejections; 1 staged write never executed after the user ended the chat), `0` runtime errors, and `0/44` direct-bash DB bypasses verified in raw session logs.
- **Approval mode:** these runs predate `config.gateApproval`. Each user turn is a fresh headless
  process with no question card, so the same setup now needs `gateApproval: "resume"`: the guard
  still refuses direct writes, and the model relays the user's chat answer to the gate.
- **Total token cost (all 50 tasks):** `955.9K in / 398.7K out` (`0` inner LLM calls) vs stock `899.1K / 357.0K` (`+6.3% / +11.7%`), across 840 outer steps vs stock 809.
- **Why 2-node beats 4-node:** earlier 4-node runs with an inner same-model `audit` node scored **29/50** (`1.7.2`), **28/50** (with `spec.output` projection), and **27/50** (with `reasoningEffort: "low"` audit, 57 inner calls / 9 false rejections). Removing `audit` restored accuracy and eliminated inner LLM cost.

## LiveCodeBench

30 problems (`livecodebench/code_generation_lite`, `test6.jsonl`: 10 easy, 10 medium, 10 hard, fixed seed), graded against private tests (`1800s` budget).

| Harness | Pass | Easy / med / hard | Median time | Median tokens in / out |
|---|---:|---|---:|---:|
| DSH + plugin (`1.7.2`) | **29/30** | 10/10 · 10/10 · 9/10 | 15s | 9.3K / 1.4K |
| Stock DSH | **29/30** | 10/10 · 10/10 · 9/10 | 23s | 9.1K / 1.5K |
| Claude Code CLI | **29/30** | 10/10 · 10/10 · 9/10 | 21s | 148.8K / 1.1K |

- All three arms miss the same hard problem (`abc397_d`). DSH + plugin made **0** `langgraph_*` calls and matched stock DSH token counts (`+26 in / -15 out` paired median).

## SciCode

65 problems / 291 sequential sub-steps (`SciCode1/SciCode`), graded against official numeric targets (`test_data.h5`).

| Harness | Steps passed | Full problems | Median step time |
|---|---:|---:|---:|
| DSH + plugin (`1.7.2`) | **206/291** (70.8%) | 18/65 | 53s |
| Stock DSH | **199/291** (68.4%) | 21/65 | 60s |
| Claude Code CLI | **111/291** (38.1%) | 6/65 | 115s |

- 31 of 291 assertions import `scicode.compare.cmp` (not installed on this host), capping reachable steps at **260/291** (`1.7.2` passes **206/260 = 79.2%**).
- Restricting to the 277 steps where both DSH arms exited cleanly (stock DSH had 14 boot/timeout aborts in the earlier run), results tie: **198 vs 199** (`0` `langgraph_*` calls).

## Caveats

- Single trial per cell (`pass^1`), one model (`deepseek-flash`), one host; treat 1–3 task differences as noise (especially on τ-bench's LLM user simulator).
- DSH invokes τ-bench tools via `airline_api.py` over `bash` rather than native function-calling schemas, so arms are comparable against each other rather than external leaderboards.
- Coding baselines (Stock DSH, Claude Code) ran on 2026-11-30; `1.7.2` coding runs ran on 2026-12-09; τ-bench arms ran on 2026-12-19–20. Cross-date wall times reflect provider latency as well as code changes.
- Claude Code input tokens include system prompt and cache reads; DSH `step_end` counts outer non-cached tokens. Harnesses live outside this repo.
