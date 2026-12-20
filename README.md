<div align="center">
  <img src="icon.svg" alt="dsh-langgraph" width="96">

# dsh-langgraph

**Durable, inspectable workflows for DSH.**

Pause for approval. Survive a restart. Fan out over unknown files. See the graph.
No arbitrary model-written JavaScript.

[![npm](https://img.shields.io/npm/v/@lzn1998/dsh-langgraph?style=flat-square&label=npm)](https://www.npmjs.com/package/@lzn1998/dsh-langgraph)
[![CI](https://github.com/lznnnnn1998/DSH-LangGraph/actions/workflows/ci.yml/badge.svg)](https://github.com/lznnnnn1998/DSH-LangGraph/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-263146?style=flat-square)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.2.x-7c9cff?style=flat-square)](docs/DETAIL.md)
[![LangGraph](https://img.shields.io/badge/LangGraph-1.7.x-f0abfc?style=flat-square)](docs/ECOSYSTEM.md)

[Gallery](https://lznnnnn1998.github.io/DSH-LangGraph/gallery/) · [57s real-session demo](media/dsh-langgraph-demo.webm) · [Benchmark](docs/BENCHMARK.md) · [Contract](docs/COMPOSE.md) · [npm](https://www.npmjs.com/package/@lzn1998/dsh-langgraph)

<a href="https://github.com/lznnnnn1998/DSH-LangGraph/blob/main/media/dsh-langgraph-demo.webm"><img src="https://raw.githubusercontent.com/lznnnnn1998/DSH-LangGraph/main/media/dsh-langgraph-demo.gif" alt="A real DSH session: 12 rows, a gate that pauses the run, the approval, and the graph's node table" width="800"></a>

<sub>A real DSH Web session, not a mock: 12 files → two 12-item maps → an outline → a human gate → the write. The loop is 9s; the link opens all 57s.</sub>
</div>

---

## The shape

A composed graph is a contract about seams: **state** is the ledger that survives a seam, a
**node** is a role that files one result, an **edge** is a handoff, a **map** is one role
repeated, a **gate** is a human signature. The compiler is a clerk — JSON in, a LangGraph
out, no model in the translation.

The ordinary loop is the default. Reach for a graph at a seam: a fan-out you cannot
enumerate, a human decision, or a pause that must survive a restart. The
[benchmark](docs/BENCHMARK.md) says when it does not pay.

## Install

```sh
dsh plugin --profile <name> add @lzn1998/dsh-langgraph
```

Restart that profile's host. A local checkout works too. Composed graphs need no restart —
the JSON spec is data.

## 60-second quickstart

In a DSH session:

> Read the 12 text files under `topics/` (or point me at any directory of 12 files),
> extract one Topic/Claim/Risk row per file, show me the outline, and wait for my approval
> before writing `brief.md`.

The model composes a graph with `langgraph_compose`, or runs a registered one. Either way
the run is a **durable thread**: the gate returns `status: "interrupted"`, the human
answers, and the same thread resumes. Six copyable specs live in the
[gallery](https://lznnnnn1998.github.io/DSH-LangGraph/gallery/).

## What you get

- **Durable threads.** Checkpointed in a DSH storage domain; survive a turn and a restart.
  Resume, replay, edit a state and replay, or run as a background job.
- **A human signature.** `gate` pauses with a question; `ask_user_question` works inside
  nodes. The answer is raw; options are labels.
- **Real fan-out.** `map` sends one body per item, appends in input order, handles the
  empty list, and caps items and concurrency.
- **A graph you can see.** Every run is one row in Trajectory, with nodes, tools, models
  and subagents nested underneath; a Web profile gets a LangGraph panel.
- **Failure is data.** `failedNode`, `failedScc`, `upstream`, `downstream`, `pending`,
  `lastSupersteps`, `state` and a hint. Resume, replay or fork from there.
- **DSH-native.** Nodes call the session's own tools; a real LangGraph `BaseStore` runs over
  a DSH storage domain. No DSH or LangGraph source changes.

## Gallery

| Graph | The seam | Gate |
|---|---|:---:|
| [Research brief](gallery/specs/research-brief.lg.json) | two maps, extract per file, approve an outline, write | yes |
| [Repo scan](gallery/specs/repo-scan.lg.json) | read source files in parallel, synthesize one review | no |
| [PR review](gallery/specs/pr-review.lg.json) | read the diff, draft, ask before posting | yes |
| [Incident triage](gallery/specs/incident-triage.lg.json) | read logs, classify, ask whether to page | yes |
| [Data extract](gallery/specs/data-extract.lg.json) | one JSON record per file, one JSON array | no |
| [Approval plan](gallery/specs/approval-plan.lg.json) | plan with tools, approve, execute, write | yes |
| [Policy-gated action](gallery/specs/policy-gated-action.lg.json) | freeze a command at a templated durable gate, execute only on approval | yes |

Open the [visual gallery](https://lznnnnn1998.github.io/DSH-LangGraph/gallery/) for prompts.
`path` is relative to the session workspace: copy a spec there first, or pass its JSON as
`spec`.

```sh
cp node_modules/@lzn1998/dsh-langgraph/gallery/specs/research-brief.lg.json ./research-brief.lg.json
```

```js
langgraph_compose({ action: "compose", path: "research-brief.lg.json" })
```

In a checkout, the same command works with `path: "gallery/specs/research-brief.lg.json"`.

## When not to use one

A one- or two-step task, a single tool call, or work a registered graph already matches
belongs in the ordinary loop. A graph is a seam tax, not a token discount.

## How the model is taught

`langgraph_compose({ action: "describe" })` returns, on demand: a prose **guide** (method),
a numbered **law** (MUST/MUST NOT) and a **reference**; archetype examples are returned only when you ask for them. The compiler
is deterministic; validation checks tool visibility and each tool's own argument schema
before a run. The IR ships as a JSON Schema, so a spec can carry `$schema` and an editor
completes it: [`schema/graphspec.schema.json`](schema/graphspec.schema.json).

## Reference

- `langgraph_run` — `graph`, `input`, `thread`, `checkpoint`, `resume`, `maxSteps`,
  `run_in_background`; no `graph` lists. A background run returns a DSH job id
  (`job_output`, `job_kill`).
- `langgraph_threads` — `list` | `state` | `history` | `edit` | `topology` | `delete`.
- `langgraph_compose` — `describe` | `validate` | `compose` | `list` | `get` | `delete` |
  `fork`; specs are immutable and session-owned; the first owner keeps the content id,
  and another session composing the same content gets a session-scoped id.
- Registry: `graphs/*.js` (and `.ts` on Node 24.22+) filtered by `config.builtinGraphs`, plus `config.graphs`.
- Tool gating: `config.gatedTools` registers a monotonic DSH `ctx.tools.guard()` that refuses direct
  calls to matched tools; a graph may call one only with an approval for that exact call. With
  `config.gateApproval: "ask"` (the default) the plugin asks the user in DSH's question card, so the
  model never supplies the answer. `"resume"` is for headless sessions where the user answers in
  chat: resuming an untouched paused `gate` allows one gated call, and the model relays the answer.
- Helpers: `callTool`, `askUser`, `subagent`, `callModel`, `chatModel`, `tools`,
  `createReactAgent`, `store`.
- Limits: 64 nodes, 128 edges, 64 state fields, 256 KiB spec, map items 1–100, map
  concurrency 1–16, 64 specs/session. `maxSteps` is a declared cycle budget (1–200); the
  run's circuit breaker is 200.

Read [COMPOSE](docs/COMPOSE.md), [DETAIL](docs/DETAIL.md), [CONTEXT](docs/CONTEXT.md) and
[ECOSYSTEM](docs/ECOSYSTEM.md).

## Trust boundary

The model may compose a graph; it cannot ship JavaScript. A spec is session-owned,
immutable and argument-checked. Irreversible steps belong behind a gate. Same sandbox,
approval scope and storage — no privileged execution path.

## Compatibility

DSH 0.2.x, LangGraph 1.7.x, Node 24.9+.

## Community

A small, open plugin. A star helps other DSH users find it; a gallery pull request with a
spec and a validated output is welcome.

## License

MIT. See [LICENSE](LICENSE).
