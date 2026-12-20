/**
 * LangGraph graphs as DSH tools, with durable threads.
 *
 * A graph module exports `id`, an optional `description`, an optional `input` JSON
 * Schema for its initial state, and `build(api)` where `api` carries the LangGraph API
 * plus `helpers` and the store's `checkpointer`. `helpers.callTool(name, args)` runs a
 * real DSH tool in the calling agent's scope (same sandbox, approvals, session), so a
 * graph coordinates DSH work instead of becoming a second runtime.
 *
 * Graphs are discovered from `graphs/*.js` in this package and from `config.graphs`
 * (`[{ id, module }]`, `module` relative to this package or an absolute path).
 *
 * Runs are checkpointed in a DSH storage domain, so a thread can be resumed in a later
 * turn — or a later Host process — with `langgraph_run({ graph, thread })`, and an
 * interrupted graph resumes with `langgraph_run({ graph, thread, resume })`.
 * @module dsh-langgraph
 */

import { createHash, randomBytes } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as langgraph from '@langchain/langgraph'
import { Command } from '@langchain/langgraph'
import { InMemoryStore, MemorySaver } from '@langchain/langgraph-checkpoint'
import { DshChatModel, AIMessage, HumanMessage, SystemMessage, ToolMessage } from './dsh-chat-model.js'
import { openCheckpointStore } from './dsh-checkpointer.js'
import { openDshStore } from './dsh-store.js'
import { createTracer } from './dsh-trace.js'
import { langchainTool } from './dsh-tools.js'
import { downstreamOf, upstreamOf } from './compose/analysis.js'
import { createResolver } from './compose/resolve.js'
import { createMemorySpecStore, isSpecId, openSpecStore } from './compose/specs.js'
import { stableStringify } from './compose/template.js'
import { COMPOSE_ACTIONS, createComposeTool } from './compose/tool.js'

/**
 * Identity helper for graph modules written in TypeScript.
 *
 * It is deliberately a runtime no-op: it gives an editor the `GraphModule` type
 * from this package's declaration file without making a graph module import the
 * plugin at runtime.
 * @template {object} T
 * @param {T} module - the graph module.
 * @returns {T} the same module.
 */
export function defineGraph(module) {
  if (module === null || typeof module !== 'object') {
    throw new TypeError('defineGraph(module): module must be an object')
  }
  return module
}

/** Loader plugin name. */
export const name = 'langgraph'

/** The tool registry is the only hard dependency; storage, `llm` and the default model are looked up optionally per call. */
export const inject = ['tools']

const RUN_TOOL = 'langgraph_run'
const THREADS_TOOL = 'langgraph_threads'
const COMPOSE_TOOL = 'langgraph_compose'
const ASK_USER_TOOL = 'ask_user_question'
// How a `config.gatedTools` call gets approved. `ask` (the default): the plugin
// itself asks the user, in DSH's question card, about each exact call, so the
// model never supplies the answer. `resume`: the model resumes a paused `gate`
// with the user's chat reply, for headless sessions with no question card; the
// model relays that answer, so it is not a boundary against the model itself.
const GATE_APPROVAL_MODES = Object.freeze(['ask', 'resume'])
const APPROVE_LABEL = 'Approve'
const REJECT_LABEL = 'Reject'
// The approval card shows the arguments up to this many characters and says how
// many it left out.
const APPROVAL_PREVIEW_CHARS = 4000
// A circuit breaker, not a task budget. LangGraph shares one recursionLimit
// across the whole call chain, so a ReAct agent inside a node spends it one
// tool call at a time; at 25 a hard task dies mid-node. The real bounds on work
// are wall clock and the graph's own counters (rounds, attempts); this only
// stops a runaway cycle.
const DEFAULT_RECURSION_LIMIT = 200
let callSeq = 0

/** Tail of the in-process queue for each thread id. */
const threadQueues = new Map()

/**
 * Serialize work on one durable thread. Distinct threads stay independent; the
 * storage domain already serializes its own writes, but a graph run also reads
 * state and compiles a graph, so two runs of the same thread must not interleave.
 * @template T
 * @param {string | undefined} thread - thread id, or undefined for a one-off run.
 * @param {() => Promise<T> | T} work - work to run.
 * @returns {Promise<T>} the work's result.
 */
async function withThreadLock(thread, work) {
  if (thread === undefined) return await work()
  const previous = threadQueues.get(thread) ?? Promise.resolve()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const tail = previous.then(() => gate)
  threadQueues.set(thread, tail)
  await previous.catch(() => {})
  try {
    return await work()
  } finally {
    release()
    if (threadQueues.get(thread) === tail) threadQueues.delete(thread)
  }
}

/** JSON-safe copy of a LangGraph state object. */
function toJsonSafe(value) {
  try {
    return JSON.parse(JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? String(item) : item)))
  } catch {
    return String(value)
  }
}

/** Concatenated text of one DSH tool result's content blocks. */
function textOf(result) {
  const content = result?.content ?? []
  const text = content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
  return text.trim()
}

/** Whether a graph module returned an already-compiled graph. */
function isCompiled(graph) {
  return typeof graph?.invoke === 'function'
}

/** Remove LangGraph's interrupt carrier from a returned state map. */
function withoutInterrupts(state) {
  if (state === null || typeof state !== 'object') return state
  const { __interrupt__, ...rest } = state
  return rest
}

/** The innermost error our node wrapper annotated, or the outer error. */
function annotatedError(error) {
  let current = error
  for (let depth = 0; current !== null && current !== undefined && depth < 10; depth += 1) {
    if (current.nodeId !== undefined) return current
    current = current.cause
  }
  return error
}

/** Project a completed or interrupted state to its declared `output` fields when present. */
function projectState(values, output) {
  const safe = toJsonSafe(withoutInterrupts(values))
  if (!Array.isArray(output) || safe === null || typeof safe !== 'object' || Array.isArray(safe)) {
    return safe
  }
  return Object.fromEntries(
    output
      .filter(field => Object.prototype.hasOwnProperty.call(safe, field))
      .map(field => [field, safe[field]]),
  )
}

/** Aggregate inner model calls and token usage for one graph run. */
function createUsageTracker() {
  let modelCalls = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let totalTokens = 0
  let sawUsage = false
  return {
    record(usage) {
      modelCalls += 1
      if (usage === null || usage === undefined || typeof usage !== 'object') return
      const input = Number(usage.inputTokens ?? usage.promptTokens ?? usage.input_tokens ?? 0)
      const output = Number(usage.outputTokens ?? usage.completionTokens ?? usage.output_tokens ?? 0)
      const cacheRead = Number(usage.cacheReadTokens ?? usage.cache_read_input_tokens ?? 0)
      const cacheWrite = Number(usage.cacheWriteTokens ?? usage.cache_creation_input_tokens ?? 0)
      const total = Number(usage.totalTokens ?? usage.total_tokens ?? (input + output))
      if (Number.isFinite(input)) inputTokens += input
      if (Number.isFinite(output)) outputTokens += output
      if (Number.isFinite(cacheRead)) cacheReadTokens += cacheRead
      if (Number.isFinite(cacheWrite)) cacheWriteTokens += cacheWrite
      if (Number.isFinite(total)) totalTokens += total
      sawUsage = true
    },
    summary() {
      if (modelCalls === 0) return undefined
      return {
        modelCalls,
        ...(sawUsage ? {
          inputTokens,
          outputTokens,
          ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
          totalTokens,
        } : {}),
      }
    },
  }
}

/** Bound one failure snapshot's state by the spec's output fields and length. */
function boundedValues(values, output) {
  if (values === null || typeof values !== 'object') return values
  const picked = Array.isArray(output)
    ? Object.fromEntries(output
      .filter(field => Object.prototype.hasOwnProperty.call(values, field))
      .map(field => [field, values[field]]))
    : values
  const safe = toJsonSafe(withoutInterrupts(picked))
  let text
  try {
    text = JSON.stringify(safe)
  } catch {
    text = String(safe)
  }
  if (typeof text === 'string' && text.length > 4000) {
    return { truncated: true, preview: text.slice(0, 4000) }
  }
  return safe
}

/** Compile `config.gatedTools` entries into monotonic tool-guard matchers. */
function compileGatedRules(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return []
  return raw.map((entry, index) => {
    // The approval card is itself an `ask_user_question` call, so gating that
    // tool would make every approval wait for another approval.
    const notAskUser = (tool) => {
      if (tool === ASK_USER_TOOL) {
        throw new Error(`config.gatedTools[${index}] cannot gate ${ASK_USER_TOOL}: dsh-langgraph asks for approvals through it`)
      }
      return tool
    }
    if (typeof entry === 'string') {
      const tool = entry.trim()
      if (tool === '') throw new Error(`config.gatedTools[${index}] must be a non-empty tool name`)
      return { tool: notAskUser(tool) }
    }
    if (entry === null || typeof entry !== 'object' || typeof entry.tool !== 'string' || entry.tool.trim() === '') {
      throw new Error(`config.gatedTools[${index}] must be a tool name or { tool, arg?, match?, graph?, reason? }`)
    }
    notAskUser(entry.tool.trim())
    let pattern
    if (entry.match !== undefined) {
      if (typeof entry.match !== 'string' || entry.match === '') {
        throw new Error(`config.gatedTools[${index}].match must be a non-empty regex string`)
      }
      pattern = new RegExp(entry.match)
    }
    const arg = typeof entry.arg === 'string' && entry.arg.trim() !== '' ? entry.arg.trim() : undefined
    const graph = typeof entry.graph === 'string' && entry.graph.trim() !== '' ? entry.graph.trim() : undefined
    const reason = typeof entry.reason === 'string' && entry.reason.trim() !== '' ? entry.reason.trim() : undefined
    return {
      tool: entry.tool.trim(),
      ...(arg === undefined ? {} : { arg }),
      ...(pattern === undefined ? {} : { pattern, matchSource: entry.match }),
      ...(graph === undefined ? {} : { graph }),
      ...(reason === undefined ? {} : { reason }),
    }
  })
}

/** Return the first gated-tool rule matching one DSH tool execution, or undefined. */
function matchGatedRule(rules, execution) {
  for (const rule of rules) {
    if (rule.tool !== execution.name) continue
    if (rule.pattern === undefined) return rule
    const args = execution.arguments
    let text
    if (rule.arg !== undefined) {
      if (args === null || typeof args !== 'object') continue
      const val = args[rule.arg]
      if (val === undefined || val === null) continue
      text = typeof val === 'string' ? val : JSON.stringify(val)
    } else {
      try {
        text = typeof args === 'string' ? args : JSON.stringify(args ?? {})
      } catch {
        text = String(args ?? '')
      }
    }
    if (rule.pattern.test(text)) return rule
  }
  return undefined
}

/** Read `config.gateApproval`: `ask` (the default) or `resume`. */
function gateApprovalMode(raw) {
  if (raw === undefined) return 'ask'
  if (GATE_APPROVAL_MODES.includes(raw)) return raw
  throw new Error(`config.gateApproval must be ${GATE_APPROVAL_MODES.map(mode => `"${mode}"`).join(' or ')}`)
}

/** A short fingerprint of one call (tool and canonical arguments), shown on its approval card. */
function callDigest(toolName, args) {
  return createHash('sha256')
    .update(`${toolName}\u0000${stableStringify(args ?? {})}`)
    .digest('hex')
    .slice(0, 12)
}

/**
 * The `ask_user_question` card for one gated call: which graph asks, the tool,
 * and the exact arguments that will run if the user approves.
 * @param {{ graph?: string, toolName: string, args: unknown, digest: string, rule: object }} call
 * @returns {object} one question for `askUser`.
 */
function approvalQuestion({ graph, toolName, args, digest, rule }) {
  let shown
  try {
    shown = JSON.stringify(args ?? {}, null, 2)
  } catch {
    shown = String(args)
  }
  if (shown.length > APPROVAL_PREVIEW_CHARS) {
    shown = `${shown.slice(0, APPROVAL_PREVIEW_CHARS)}\n… ${shown.length - APPROVAL_PREVIEW_CHARS} more characters not shown`
  }
  return {
    id: 'approve',
    header: 'Gated tool',
    question: [
      `${graph === undefined ? 'A LangGraph run' : `LangGraph graph "${graph}"`} wants to call the gated tool \`${toolName}\`.`,
      ...(rule.reason === undefined ? [] : [`Gated because: ${rule.reason}`]),
      `Arguments (call ${digest}):`,
      shown,
    ].join('\n'),
    options: [
      { label: APPROVE_LABEL, description: 'Run this exact call once' },
      { label: REJECT_LABEL, description: 'Do not run it; the graph node fails' },
    ],
  }
}

/** The guard's refusal for a gated call that carries no approval. */
function gateRequiredReason(toolName, rule, mode) {
  const via = rule.graph === undefined ? '' : ` (recommended graph: \`${rule.graph}\`)`
  const how = mode === 'resume'
    ? `Stage it after a LangGraph \`gate\` node${via}, ask the user, and resume the paused thread with their answer; one resume allows one gated call.`
    : `Call it from a LangGraph graph${via}; the user approves each exact call in DSH's question card before it runs.`
  return `Tool "${toolName}" is gated by dsh-langgraph and cannot be called directly. ${how}`
}

/** Format active gated-tool rules for the model-facing system prompt. */
function formatGatedGuidance(gatedRules, mode = 'ask') {
  if (!Array.isArray(gatedRules) || gatedRules.length === 0) return undefined
  const lines = gatedRules.map(rule => {
    const scope = rule.matchSource === undefined
      ? `\`${rule.tool}\``
      : `\`${rule.tool}\` (${rule.arg === undefined ? 'args' : `\`${rule.arg}\``} matching \`/${rule.matchSource}/\`)`
    const via = rule.graph === undefined ? '' : ` (recommended graph: \`${rule.graph}\`)`
    return `- ${scope}${via}`
  })
  const how = mode === 'resume'
    ? 'a runtime guard blocks direct calls; stage them after a LangGraph `gate` node and resume the paused thread only with the user\'s actual answer; one resume allows one gated call'
    : 'a runtime guard blocks direct calls; call them from a LangGraph graph, and the user approves each exact call in DSH\'s question card before it runs'
  return `Gated tools (${how}):\n${lines.join('\n')}`
}

/** One-line rendering of a graph's input schema for the agent-facing listing. */
function describeInput(entry) {
  if (entry.input === undefined) return undefined
  try {
    return JSON.stringify(entry.input)
  } catch {
    return undefined
  }
}

/**
 * Render the model-facing graph guidance. It is a system-prompt section rather
 * than a second tool: the model should know which graphs exist before deciding
 * to call `langgraph_run`. Input schemas stay out of the prompt; the tool's
 * no-argument listing returns them on demand.
 * @param {Map<string, object>} registry - graph registry.
 * @param {boolean} ready - whether the initial registry scan has completed.
 * @param {object[]} [gatedRules] - compiled `config.gatedTools` rules.
 * @param {'ask' | 'resume'} [gateApproval] - how a gated call is approved.
 * @returns {string} section text.
 */
export function renderGraphPrompt(registry, ready, gatedRules = [], gateApproval = 'ask') {
  const intro = 'LangGraph graphs are named graphs run by `langgraph_run`. A graph is either '
    + 'profile-registered or composed with `langgraph_compose` for this session. '
    + 'They are not the `workflow` tool (`workflow` runs an ad-hoc JavaScript fan-out script).'
  // The cost ordering and the seam test belong in one paragraph of prose. A
  // bulleted ladder here reads as procedure, repeats the registry list, and
  // crowds out judgement; the law behind `describe` is where hard rules live.
  const judgement = 'Most work is cheapest in the ordinary loop, and for a single file, one command or '
    + 'a few calls that is the right answer. A registered graph earns its keep when its description '
    + 'matches and the work has a seam: it must survive a turn, fan out over a set you cannot name in '
    + 'advance, wait for a person, or retry until a command passes — and running it beats re-deriving '
    + 'its steps by hand. Compose only when the seam is this task\'s own and no registered graph covers '
    + 'it: a composed graph is a contract about what must stay true between those moments, so start from '
    + 'the ledger and the seams rather than the boxes, and keep it coarse — open-ended work belongs in '
    + 'an agent\'s brief.'
  const composeGuidance = [
    'Before the first compose, call `langgraph_compose({ action: "describe" })`: read its guide for '
      + 'the method, then its law as the normative contract. Ask for archetype examples only if you '
      + 'need a starting shape; the guide, law and reference are the contract. The compiler is '
      + 'deterministic and never uses a model to translate the IR.',
    'A composed graph is an immutable session-owned spec, not a file and not a DSH Session; change it '
      + 'by composing a new spec. It does not appear in the registered list: call '
      + '`langgraph_compose({ action: "list" })` or `langgraph_run` with no graph. Use ordinary DSH tools '
      + 'for one-off or still-unclear work; a shape worth reusing belongs in a profile graph module.',
    'If a composed run fails, its structured result carries the recovery hint; follow that or inspect '
      + 'the graph rather than guessing.',
  ]
  const threadGuidance = 'A LangGraph thread is a durable checkpoint chain for one graph run, not a DSH Session. '
    + 'Use `langgraph_threads` to list, inspect, time-travel, or delete threads, or read a graph\'s topology.'
  const gatedGuidance = formatGatedGuidance(gatedRules, gateApproval)
  const discovery = 'Call it with no `graph` to list the registered graphs, composed graphs, and their input schemas.'
  const base = [intro, judgement, ...composeGuidance, threadGuidance, ...(gatedGuidance === undefined ? [] : [gatedGuidance])]
  if (!ready) {
    return [...base, discovery].join('\n\n')
  }
  const available = [...registry.values()]
    .filter(entry => entry.error === undefined)
    .sort((left, right) => left.id.localeCompare(right.id))
  if (available.length === 0) {
    return [
      ...base,
      'No graph is registered yet; call it with no `graph` to re-check, or compose one with `langgraph_compose`.',
      'Omit `graph` to list input schemas, or composed graphs in this session.',
    ].join('\n\n')
  }
  const limit = 24
  const lines = available.slice(0, limit).map(entry => {
    const description = typeof entry.description === 'string' ? entry.description.replace(/\s+/g, ' ').trim() : ''
    return `- ${entry.id}${description === '' ? '' : `: ${description}`}`
  })
  if (available.length > limit) {
    lines.push(`- … and ${available.length - limit} more; call \`langgraph_run\` with no graph for the full list.`)
  }
  return [
    ...base,
    `Registered graphs:\n${lines.join('\n')}`,
    'A graph runs only with the DSH tools it needs; `langgraph_run` with no graph says which of them this agent cannot see.',
    'Omit `graph` to list input schemas, or composed graphs in this session.',
  ].join('\n\n')
}

/**
 * Register the graph tools and the graph registry for one activation.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin's context.
 * @param {{ graphs?: { id?: string, module: string }[], recursionLimit?: number, model?: { provider?: string, model?: string, reasoningEffort?: string }, store?: boolean, retention?: number }} [config]
 *   row config: extra graph modules, the default LangGraph recursion limit, the
 *   model route graph nodes use through `helpers.callModel` (defaults to this
 *   deployment's selected model), whether graphs get a long-term BaseStore
 *   (`store: false` passes none), and how many checkpoints each thread keeps
 *   (default 200; `0` is unlimited).
 */
export function apply(ctx, config) {
  const extra = Array.isArray(config?.graphs) ? config.graphs : []
  const recursionLimit = Number.isInteger(config?.recursionLimit) && config.recursionLimit >= 1
    ? config.recursionLimit
    : DEFAULT_RECURSION_LIMIT
  const configuredModel = config?.model ?? {}
  const traceEnabled = config?.trace !== false
  const promptEnabled = config?.prompt !== false
  const backgroundEnabled = config?.background !== false
  const storeEnabled = config?.store !== false
  // Keep bounded thread history by default; 0 keeps every checkpoint, which a
  // graph that time-travels further back needs.
  const retention = Number.isInteger(config?.retention) && config.retention >= 0 ? config.retention : 200
  const uiEnabled = config?.ui !== false
  const builtinGraphs = config?.builtinGraphs
  const gatedRules = compileGatedRules(config?.gatedTools)
  const gateApproval = gateApprovalMode(config?.gateApproval)
  // Fail closed: without a guard the gated tools would run unchecked while the
  // prompt tells the model they are gated.
  if (gatedRules.length > 0 && typeof ctx.tools?.guard !== 'function') {
    throw new Error('config.gatedTools needs DSH tool guards (ctx.tools.guard), which this host does not provide')
  }
  /**
   * Approved gated calls: plugin-issued call id -> tool name. Each entry lets
   * exactly one `ctx.tools.execute` call through the guard and is removed as
   * soon as that call settles.
   * @type {Map<string, string>}
   */
  const authorizedGateCalls = new Map()
  const configuredSubagentProvider = typeof config?.subagentProvider === 'string' && config.subagentProvider !== ''
    ? config.subagentProvider
    : 'spawn'
  /** id -> { id, description, input, build } | { id, error } */
  const registry = new Map()
  let scanned

  // --- durable checkpoint store -------------------------------------------------
  // The domain opens once per activation, on the first call that needs it, so a
  // `storageDomain` mounted after this plugin is still found. A profile without it
  // still gets working threads through `MemorySaver`, but they end with the process.
  let opened
  let openFailure
  let openedGraphStore
  let openedSpecStore
  let disposed = false
  ctx.effect(() => () => {
    disposed = true
    if (opened !== undefined) void opened.close()
    if (openedGraphStore !== undefined) void openedGraphStore.close()
    if (openedSpecStore !== undefined) void openedSpecStore.close()
  })

  /** @type {Promise<object | undefined> | undefined} */
  let storePromise
  /** @type {import('@langchain/langgraph-checkpoint').MemorySaver | undefined} */
  let memorySaver
  /** thread id -> { graph, sessionId } for the in-process fallback store. */
  const memoryThreads = new Map()

  /** Open the checkpoint store once, or resolve undefined when the profile has none. */
  function openStore() {
    storePromise ??= (async () => {
      const storageDomain = ctx.get('storageDomain')
      if (storageDomain === undefined) {
        openFailure = new Error('the storageDomain service is unavailable in this profile')
        return undefined
      }
      try {
        const store = await openCheckpointStore(storageDomain, { retention })
        if (disposed) {
          await store.close()
          return undefined
        }
        opened = store
        return store
      } catch (error) {
        openFailure = error
        return undefined
      }
    })()
    return storePromise
  }

  /** The saver for one run plus whether threads outlive the process. */
  async function ensureSaver() {
    const store = await openStore()
    if (store !== undefined) return { saver: store.saver, durable: true, store: store.saver }
    memorySaver ??= new MemorySaver()
    return { saver: memorySaver, durable: false, store: undefined }
  }

  // --- long-term store ----------------------------------------------------------
  // The store is a second domain, opened lazily for the same reason. A profile
  // without `storageDomain` gets an InMemoryStore, so a graph that uses memory
  // still runs; only its memories end with the process.
  /** @type {Promise<object | undefined> | undefined} */
  let graphStorePromise
  /** @type {import('@langchain/langgraph-checkpoint').InMemoryStore | undefined} */
  let memoryGraphStore

  /** Open the durable BaseStore once, or resolve undefined without a storage domain. */
  function openGraphStore() {
    graphStorePromise ??= (async () => {
      const storageDomain = ctx.get('storageDomain')
      if (storageDomain === undefined) return undefined
      try {
        const openedStore = await openDshStore(storageDomain)
        if (disposed) {
          await openedStore.close()
          return undefined
        }
        openedGraphStore = openedStore
        return openedStore.store
      } catch (error) {
        ctx.logger?.warn(`langgraph: durable store unavailable, falling back to memory: ${error?.message ?? error}`)
        return undefined
      }
    })()
    return graphStorePromise
  }

  /** The BaseStore for one run plus whether it outlives the process. */
  async function ensureGraphStore() {
    if (!storeEnabled) return { store: undefined, durableStore: false }
    const store = await openGraphStore()
    if (store !== undefined) return { store, durableStore: true }
    memoryGraphStore ??= new InMemoryStore()
    return { store: memoryGraphStore, durableStore: false }
  }

  // --- composed graph specs -----------------------------------------------------
  // A third domain, opened lazily like the others. Without `storageDomain` the
  // store is process-local, matching the in-memory checkpoint fallback. Specs do
  // not enter the registry or the system-prompt graph list; a session resolves
  // its own ids only.
  /** @type {Promise<object | undefined> | undefined} */
  let specStorePromise
  /** @type {ReturnType<typeof createMemorySpecStore> | undefined} */
  let memorySpecStore

  /** Open the durable spec store once, or resolve undefined without a storage domain. */
  function openSpecs() {
    specStorePromise ??= (async () => {
      const storageDomain = ctx.get('storageDomain')
      if (storageDomain === undefined) return undefined
      try {
        const openedStore = await openSpecStore(storageDomain)
        if (disposed) {
          await openedStore.close()
          return undefined
        }
        openedSpecStore = openedStore
        return openedStore.store
      } catch (error) {
        ctx.logger?.warn(`langgraph: composed graph store unavailable, falling back to memory: ${error?.message ?? error}`)
        return undefined
      }
    })()
    return specStorePromise
  }

  /** The spec store for this process, durable when a storage domain is mounted. */
  async function ensureSpecStore() {
    const store = await openSpecs()
    if (store !== undefined) return store
    memorySpecStore ??= createMemorySpecStore()
    return memorySpecStore
  }

  /** Resolve a registered graph or one of this session's composed specs. */
  const resolveEntry = createResolver({ registry, getStore: ensureSpecStore })

  /** Model-facing message for an id that is neither registered nor owned. */
  function unknownGraphMessage(id, withList = false) {
    if (isSpecId(id)) return `unknown or not owned composed graph "${id}"`
    return `unknown graph "${id}"${withList ? `. Registered: ${[...registry.keys()].join(', ') || '(none)'}` : ''}`
  }

  /**
   * Why this caller may not use a thread, or undefined when it may. A durable
   * thread is owned by the graph and session that created it; resuming it from
   * another session or as another graph would mix two runs' state.
   * @param {object | undefined} store - the durable saver, when one is open.
   * @param {string} thread - thread id.
   * @param {string | undefined} sessionId - calling session.
   * @param {string | undefined} graph - graph the caller wants to run.
   * @returns {string | undefined} a model-facing error.
   */
  const RESERVED_THREAD_IDS = new Set(['__proto__', 'constructor', 'prototype'])

  function threadConflict(store, thread, sessionId, graph) {
    if (RESERVED_THREAD_IDS.has(thread)) {
      return `thread id "${thread}" uses a reserved value`
    }
    let meta
    try {
      meta = store === undefined ? memoryThreads.get(thread) : store.threadMeta(thread)
    } catch (error) {
      return error?.message ?? String(error)
    }
    if (meta === undefined) return undefined
    if (typeof meta.graph === 'string' && graph !== undefined && meta.graph !== graph) {
      return `thread "${thread}" belongs to graph "${meta.graph}", not "${graph}"`
    }
    if (meta.sessionId !== null && meta.sessionId !== undefined && meta.sessionId !== sessionId) {
      return `thread "${thread}" belongs to another session`
    }
    return undefined
  }

  /**
   * Record ownership for the in-process fallback store, or return a conflict.
   * @param {string} thread - thread id.
   * @param {{ graph: string, sessionId?: string }} meta - owner facts.
   * @returns {string | undefined} a model-facing error on conflict.
   */
  function claimMemoryThread(thread, meta) {
    const conflict = threadConflict(undefined, thread, meta.sessionId, meta.graph)
    if (conflict !== undefined) return conflict
    const existing = memoryThreads.get(thread)
    if (existing === undefined) {
      memoryThreads.set(thread, { graph: meta.graph, sessionId: meta.sessionId ?? null })
    } else if (meta.sessionId !== undefined) {
      existing.sessionId = meta.sessionId
    }
    return undefined
  }

  // --- graph registry -----------------------------------------------------------
  async function scan() {
    if (scanned) return scanned
    const current = (async () => {
      const dir = new URL('./graphs/', import.meta.url)
      let files = []
      if (builtinGraphs !== false) {
        try {
          files = (await readdir(dir))
            .filter(file => file.endsWith('.js') || file.endsWith('.mjs') || (file.endsWith('.ts') && !file.endsWith('.d.ts')))
            .sort()
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
      }
      const allowedBuiltins = Array.isArray(builtinGraphs)
        ? new Set(builtinGraphs.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim()))
        : undefined
      const sources = [
        ...files.map(file => ({ module: fileURLToPath(new URL(file, dir)), builtin: true })),
        ...extra.map(entry => ({ id: entry?.id, module: entry?.module, builtin: false })),
      ]
      for (const source of sources) {
        if (typeof source.module !== 'string' || source.module === '') {
          const fallbackId = typeof source.id === 'string' && source.id !== '' ? source.id : '(invalid)'
          registry.set(fallbackId, { id: fallbackId, error: new Error('graph config entry must specify a non-empty string `module`') })
          continue
        }
        let url
        try {
          url = source.module.startsWith('.')
            ? new URL(source.module, import.meta.url)
            : pathToFileURL(source.module)
        } catch (error) {
          registry.set(source.id ?? source.module, { id: source.id ?? source.module, error })
          continue
        }
        try {
          const module = await import(url.href)
          const id = source.id ?? module.id
          if (typeof id !== 'string' || id === '') throw new Error('graph module must export a string `id`')
          if (source.builtin === true && allowedBuiltins !== undefined && !allowedBuiltins.has(id)) continue
          if (typeof module.build !== 'function') throw new Error('graph module must export `build(api)`')
          registry.set(id, {
            id,
            description: module.description,
            input: module.input,
            build: module.build,
            // A graph may declare its own circuit-breaker budget; the run tool
            // and the caller can still override it.
            ...(Number.isInteger(module.maxSteps) && module.maxSteps >= 1 ? { maxSteps: module.maxSteps } : {}),
            // The DSH tools it needs, so the listing can say when this agent
            // cannot run it. LangGraph itself knows nothing about tool scope.
            ...(Array.isArray(module.tools) ? { tools: module.tools } : {}),
            ...(Array.isArray(module.output) ? { output: module.output } : {}),
          })
        } catch (error) {
          registry.set(source.id ?? source.module, { id: source.id ?? source.module, error })
        }
      }
      return registry
    })()
    scanned = current
    current.catch(() => {
      if (scanned === current) scanned = undefined
    })
    return current
  }

  /** Resolve the model route for one call: explicit request, row config, then the deployment default. */
  function resolveRoute(requested) {
    const llm = ctx.get('llm')
    if (llm === undefined) throw new Error('the llm service is unavailable in this profile')
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.() ?? {}
    const provider = requested?.provider ?? configuredModel.provider ?? selection.provider
    const model = requested?.model ?? configuredModel.model ?? selection.model
    if (typeof provider !== 'string' || typeof model !== 'string') {
      throw new Error('no model route: set config.model.provider/model or ask for one explicitly')
    }
    const reasoningEffort = requested?.reasoningEffort ?? configuredModel.reasoningEffort ?? selection.reasoningEffort
    return { llm, provider, model, reasoningEffort }
  }

  /**
   * The tool definitions visible to one agent. DSH exposes `getAll(agent)`;
   * the `definitions` spelling is kept only for older fakes and profiles.
   * @param {object | undefined} agent - calling agent.
   * @returns {object[]} tool definitions.
   */
  function toolDefinitions(agent) {
    const tools = ctx.tools
    if (typeof tools?.getAll === 'function') return tools.getAll(agent)
    if (typeof tools?.definitions === 'function') return tools.definitions(agent)
    return []
  }

  /** Helpers bound to one run: they close over the calling agent and its cancellation. */
  function createHelpers(exec, tracer, store, options = {}) {
    const agent = exec?.agent
    const buildOnly = options.buildOnly === true
    const onUsage = typeof options.onUsage === 'function' ? options.onUsage : undefined
    const gateAuth = options.gateAuth
    const graph = typeof options.graph === 'string' ? options.graph : undefined
    const signal = exec?.signal ?? new AbortController().signal

    /**
     * Approve one gated call by registering its call id, or throw.
     *
     * `ask`: the plugin itself asks the user in DSH's question card, showing the
     * exact arguments; only an explicit "Approve" lets that one call through.
     * The answer never passes through the model, so a model that composes and
     * resumes its own gate cannot approve itself.
     *
     * `resume`: a run that answered a paused gate (see `executeRun`) may make
     * one gated call. Without that, the call goes out unapproved and the guard
     * refuses it with the gate-required reason.
     */
    async function approveGatedCall(rule, toolName, argsJson, callId) {
      if (gateApproval === 'resume') {
        if (gateAuth?.allowed !== true) return
        gateAuth.allowed = false
        authorizedGateCalls.set(callId, toolName)
        return
      }
      const args = argsJson === undefined ? {} : JSON.parse(argsJson)
      const digest = callDigest(toolName, args)
      let refusal
      try {
        const { answers } = await helpersRef.askUser([approvalQuestion({ graph, toolName, args, digest, rule })])
        const answer = answers[0]
        const approved = answer !== undefined
          && answer.selected.length === 1
          && answer.selected[0] === APPROVE_LABEL
          && (answer.custom ?? '').trim() === ''
        if (approved) {
          authorizedGateCalls.set(callId, toolName)
          return
        }
        refusal = 'the user did not approve it'
      } catch (error) {
        if (signal.aborted) throw error
        refusal = `the approval question could not be asked (${error?.message ?? error}); `
          + 'for a session without a question card, set `config.gateApproval` to "resume"'
      }
      const error = new Error(`gated tool "${toolName}" was not run: ${refusal} (call ${digest})`)
      error.name = 'LangGraphGateRejectedError'
      error.code = 'LANGGRAPH_GATE_REJECTED'
      throw error
    }

    const helpersRef = {

      agent,
      sessionId: agent?.id,
      /**
       * The LangGraph long-term store for this run. With a storage domain it is
       * durable across turns and Host processes; otherwise it is an InMemoryStore.
       * @returns {object | undefined} the BaseStore, or undefined when `config.store` is false.
       */
      store() {
        return store
      },
      /** LangChain message classes, so a graph module needs no LangChain dependency of its own. */
      messages: { AIMessage, HumanMessage, SystemMessage, ToolMessage },
      /**
       * A LangChain chat model over this deployment's model route; supports `bindTools`.
       * @param {{ provider?: string, model?: string, reasoningEffort?: string, temperature?: number, maxTokens?: number }} [options]
       * @returns {DshChatModel} the model.
       */
      chatModel(options = {}) {
        // Topology and thread-state reads only need the shape of the build, not
        // an active model route; give build-only graphs an inert chat model so
        // prebuilt ReAct graphs can still be inspected without `llm`.
        if (buildOnly) {
          return new DshChatModel({
            async *stream() {
              throw new Error('chatModel is unavailable in build-only mode')
            },
            route: { provider: 'build-only', model: 'build-only' },
            ...(options?.temperature === undefined ? {} : { temperature: options.temperature }),
            ...(options?.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
          })
        }
        const route = resolveRoute(options)
        return new DshChatModel({
          stream: options2 => route.llm.stream(options2),
          route: { provider: route.provider, model: route.model, ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }) },
          ...(options?.temperature === undefined ? {} : { temperature: options.temperature }),
          ...(options?.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
          ...(onUsage === undefined ? {} : { onUsage }),
          ...(agent === undefined ? {} : { sessionId: agent.id }),
          signal,
        })
      },
      /**
       * Wrap DSH tools as LangChain tools, so a LangGraph prebuilt agent can call them.
       * @param {string[]} names - tool names visible to this agent.
       * @returns {object[]} LangChain tools; each call runs the DSH tool in this scope.
       */
      tools(names) {
        // Topology only needs the shape of the build. A graph may call
        // helpers.tools() while building, but the panel has no agent scope and
        // cannot see the session's DSH tools; give it inert definitions instead
        // of failing the whole topology.
        if (buildOnly) {
          return names.map(toolName => langchainTool({
            name: toolName,
            description: `DSH tool ${toolName} (topology only).`,
            parameters: { type: 'object', properties: {}, additionalProperties: true },
          }, async () => ''))
        }
        const visible = new Map(toolDefinitions(agent).map(definition => [definition.name, definition]))
        const built = []
        for (const toolName of names) {
          const definition = visible.get(toolName)
          if (definition === undefined) {
            throw new Error(`tool "${toolName}" is not visible to this agent; visible: ${[...visible.keys()].sort().join(', ')}`)
          }
          // LangGraph's prebuilt ToolNode serializes its wrapper, not the tool,
          // so its callback cannot name this call. The helper knows the real
          // name; the tracer skips the unnamed callback to avoid a second row.
          built.push(langchainTool(definition, (name, args) => helpersRef.callTool(name, args)))
        }
        return built
      },
      /**
       * LangGraph's prebuilt ReAct agent, using the helpers above.
       * @param {object} options - the prebuilt options; `llm` defaults to `chatModel()`.
       * @returns {object} a compiled graph.
       */
      async createReactAgent(options = {}) {
        const { createReactAgent } = await import('@langchain/langgraph/prebuilt')
        return createReactAgent({ llm: options.llm ?? this.chatModel(), ...options })
      },
      /**
       * One text completion on this deployment's model, from inside a graph node.
       * @param {string} prompt - user text for this call.
       * @param {{ system?: string, provider?: string, model?: string, reasoningEffort?: string, temperature?: number, maxTokens?: number }} [options]
       * @returns {Promise<{ text: string, usage?: object }>}
       */
      async callModel(prompt, options = {}) {
        if (typeof prompt !== 'string' || prompt.trim() === '') throw new Error('callModel needs a non-empty prompt string')
        const route = resolveRoute(options)
        const trace = tracer?.begin('langgraph:model', {
          provider: route.provider,
          model: route.model,
          ...(options.system === undefined ? {} : { system: options.system }),
          prompt,
        })
        try {
          const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
          let text = ''
          let usage
          for await (const chunk of route.llm.stream({
            provider: route.provider,
            model: route.model,
            messages,
            ...(options.system === undefined ? {} : { system: options.system }),
            ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
            ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
            ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
            ...(agent === undefined ? {} : { sessionId: agent.id }),
            signal,
          })) {
            if (chunk.type === 'text-delta') text += chunk.text
            else if (chunk.type === 'usage') usage = chunk.usage
            else if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
              throw new Error(`model call failed: ${chunk.reason.failure?.message ?? String(chunk.reason.failure ?? 'unknown error')}`)
            }
          }
          tracer?.finish(trace, {
            content: [{ type: 'text', text: text.trim() }],
            ...(usage === undefined ? {} : { meta: { usage } }),
          })
          onUsage?.(usage)
          return { text: text.trim(), ...(usage === undefined ? {} : { usage }) }
        } catch (error) {
          tracer?.finish(trace, {
            isError: true,
            content: [{ type: 'text', text: String(error?.message ?? error) }],
            error: { name: error?.name ?? 'Error', code: 'LANGGRAPH_MODEL_ERROR' },
          })
          throw error
        }
      },
      /**
       * Run one DSH tool in the calling agent's scope and return its text content.
       * A call matching `config.gatedTools` runs only with an approval for that
       * exact call; see `approveGatedCall`.
       */
      async callTool(toolName, args = {}, options = {}) {
        // Serialize once, so an approved call runs with exactly the arguments
        // the approval showed, even if the caller mutates `args` meanwhile.
        const argsJson = JSON.stringify(args ?? {})
        const callId = `${RUN_TOOL}-${Date.now()}-${callSeq++}-${randomBytes(8).toString('hex')}`
        const gatedRule = gatedRules.length === 0
          ? undefined
          : matchGatedRule(gatedRules, { name: toolName, arguments: argsJson === undefined ? {} : JSON.parse(argsJson) })
        const trace = options.trace === false ? undefined : tracer?.begin(`langgraph:tool ${toolName}`, args)
        let batch
        try {
          if (gatedRule !== undefined) await approveGatedCall(gatedRule, toolName, argsJson, callId)
          batch = await ctx.tools.execute({
            calls: [{
              type: 'tool-call',
              id: callId,
              name: toolName,
              arguments: argsJson,
            }],
            signal,
            ...(agent === undefined ? {} : { agent }),
          })
        } catch (error) {
          tracer?.finish(trace, {
            isError: true,
            content: [{ type: 'text', text: String(error?.message ?? error) }],
            error: {
              name: error?.name ?? 'Error',
              code: error?.code === 'LANGGRAPH_GATE_REJECTED' ? error.code : 'LANGGRAPH_TOOL_ERROR',
            },
          })
          throw error
        } finally {
          authorizedGateCalls.delete(callId)
        }
        const settled = batch.results[0]?.result
        const text = textOf(settled)
        if (settled?.isError === true) {
          tracer?.finish(trace, {
            isError: true,
            content: settled?.content ?? [{ type: 'text', text }],
            ...(settled?.error?.info === undefined ? {} : { error: settled.error.info }),
          })
          throw new Error(text === '' ? `tool "${toolName}" failed` : text)
        }
        tracer?.finish(trace, { content: settled?.content ?? [{ type: 'text', text }] })
        return text
      },
      /**
       * Ask the user through DSH's native `ask_user_question` tool. The question
       * renders in the stock question UI, so no client code is needed; the call
       * blocks the node until the user answers (or the profile's wait times out).
       * @param {Array<{ id?: string, question: string, header?: string, options?: Array<string | { label: string, description?: string }>, multi_select?: boolean }>} questions
       *   one or more questions; a missing `id` becomes `q1`, `q2`, …
       * @returns {Promise<{ answers: Array<{ id: string, selected: string[], custom?: string }> }>}
       *   one answer per question; `selected: []` with no `custom` means the user skipped it.
       */
      async askUser(questions) {
        if (!Array.isArray(questions) || questions.length === 0) {
          throw new Error('askUser needs at least one question')
        }
        const normalized = questions.map((question, index) => {
          if (question === null || typeof question !== 'object') {
            throw new Error(`askUser: question ${index + 1} must be an object`)
          }
          if (typeof question.question !== 'string' || question.question.trim() === '') {
            throw new Error(`askUser: question ${index + 1} needs a non-empty \`question\``)
          }
          const id = typeof question.id === 'string' && question.id !== '' ? question.id : `q${index + 1}`
          const options = question.options === undefined ? undefined : question.options.map((option, optionIndex) => {
            if (typeof option === 'string') return { label: option }
            if (option === null || typeof option !== 'object' || typeof option.label !== 'string') {
              throw new Error(`askUser: option ${optionIndex + 1} of question "${id}" needs a label`)
            }
            return { label: option.label, ...(option.description === undefined ? {} : { description: option.description }) }
          })
          return {
            id,
            question: question.question,
            ...(question.header === undefined ? {} : { header: question.header }),
            ...(options === undefined ? {} : { options }),
            ...(question.multi_select === undefined ? {} : { multi_select: question.multi_select }),
          }
        })
        const text = await helpersRef.callTool('ask_user_question', { questions: normalized })
        let parsed
        try {
          parsed = JSON.parse(text)
        } catch {
          throw new Error(`askUser: unexpected answer format: ${text.slice(0, 500)}`)
        }
        if (!Array.isArray(parsed?.answers)) {
          throw new Error(`askUser: unexpected answer format: ${text.slice(0, 500)}`)
        }
        return {
          answers: parsed.answers.map(answer => ({
            id: String(answer?.id ?? ''),
            selected: Array.isArray(answer?.selected) ? answer.selected.map(String) : [],
            ...(typeof answer?.custom === 'string' ? { custom: answer.custom } : {}),
          })),
        }
      },
      /**
       * Delegate one task to a DSH subagent from inside a graph node.
       *
       * The child is caller-delivered: it emits no parent completion notice, and
       * this helper awaits and disposes the exact activation. The child gets its
       * own Session and tool scope, so a graph can fan work out without making
       * the graph itself the agent loop.
       * @param {string} prompt - the child's initial task.
       * @param {{ provider?: string, label?: string, name?: string, cwd?: string, agentPreset?: string, agentOptions?: object, schema?: object }} [options]
       * @returns {Promise<{ text: string, output: object[], structured?: unknown, stopReason: string, name: string, childId: string }>}
       */
      async subagent(prompt, options = {}) {
        if (typeof prompt !== 'string' || prompt.trim() === '') throw new Error('subagent needs a non-empty prompt string')
        if (agent === undefined) throw new Error('subagent needs a calling agent')
        const subagents = ctx.get('subagents')
        if (subagents === undefined) throw new Error('the subagents service is unavailable in this profile')
        const provider = typeof options.provider === 'string' && options.provider !== ''
          ? options.provider
          : configuredSubagentProvider
        // Respect the profile's delegation depth policy, the same one the
        // model-facing subagent tool resolves; a graph must not bypass it.
        const maxDepth = typeof subagents.resolveMaxDepth === 'function' ? subagents.resolveMaxDepth() : undefined
        const trace = tracer?.begin('langgraph:subagent', {
          provider,
          ...(options.label === undefined ? {} : { label: options.label }),
          ...(maxDepth === undefined ? {} : { maxDepth }),
          prompt,
        })
        let started
        let disposeChild
        try {
          started = await subagents.startActivation({
            provider,
            label: options.label ?? `langgraph:${agent.id}`,
            ...(options.name === undefined ? {} : { name: options.name }),
            prompt: [{ type: 'text', text: prompt }],
            parent: agent,
            signal,
            delivery: 'caller',
            ...(maxDepth === undefined ? {} : { maxDepth }),
            ...(options.schema === undefined ? {} : { outputSchema: options.schema }),
            ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
            ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
            ...(options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions }),
          })
          // A published activation is not cancelled by the caller signal alone;
          // dispose it on abort so cancelling the graph also stops the child.
          let disposing
          disposeChild = () => {
            disposing ??= started.dispose().catch(() => {})
            return disposing
          }
          const onAbort = () => { void disposeChild() }
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
          let result
          try {
            result = await started.result
          } finally {
            signal.removeEventListener('abort', onAbort)
          }
          const text = textOf({ content: result.output })
          const failed = result.stopReason !== 'completed'
          tracer?.finish(trace, {
            isError: failed,
            content: result.output,
            ...(failed ? { error: { name: 'SubagentError', code: `SUBAGENT_${String(result.stopReason).toUpperCase()}` } } : {}),
          })
          return {
            text,
            output: result.output,
            ...(result.structured === undefined ? {} : { structured: result.structured }),
            stopReason: result.stopReason,
            name: started.name,
            childId: started.childId,
          }
        } catch (error) {
          tracer?.finish(trace, {
            isError: true,
            content: [{ type: 'text', text: String(error?.message ?? error) }],
            error: { name: error?.name ?? 'Error', code: 'LANGGRAPH_SUBAGENT_ERROR' },
          })
          throw error
        } finally {
          if (disposeChild !== undefined) await disposeChild()
        }
      },
    }

    return helpersRef
  }

  // --- tools --------------------------------------------------------------------
  async function describeGraphs(exec) {
    await scan()
    let visible = new Set()
    try {
      visible = new Set(toolDefinitions(exec?.agent).map(definition => definition.name))
    } catch {
      // Without a tool scope the listing cannot tell; show every graph.
    }
    const lines = []
    if (registry.size === 0) {
      lines.push('No LangGraph graph is registered.')
    } else {
      lines.push(...[...registry.values()]
        .sort((left, right) => left.id.localeCompare(right.id))
        .map(entry => {
          if (entry.error !== undefined) return `- ${entry.id}: unavailable (${entry.error.message})`
          const input = describeInput(entry)
          const missing = (entry.tools ?? []).filter(name => !visible.has(name))
          return `- ${entry.id}${entry.description === undefined ? '' : `: ${entry.description}`}`
            + (input === undefined ? '' : `\n  input: ${input}`)
            + (missing.length === 0 ? '' : `\n  missing tools here: ${missing.join(', ')}`)
        }))
    }
    const sessionId = exec?.agent?.id
    if (sessionId !== undefined) {
      try {
        const specs = (await ensureSpecStore()).listSpecs(sessionId, { limit: 20 })
        if (specs.length > 0) {
          lines.push('', 'Composed graphs in this session:')
          for (const spec of specs) {
            lines.push(`- ${spec.id}`
              + (spec.name === undefined ? '' : ` (${spec.name})`)
              + (spec.description === undefined ? '' : `: ${spec.description}`))
          }
        }
      } catch (error) {
        lines.push('', `Composed graphs could not be listed: ${error?.message ?? error}`)
      }
    }
    const { durable } = await ensureSaver()
    lines.push('', durable
      ? 'Threads are durable: pass `thread` to continue a thread, `resume` to answer an interrupt.'
      : `Threads are not durable in this profile${openFailure === undefined ? '' : ` (${openFailure.message})`}: a run ends with this process.`)
    return lines.join('\n')
  }

  /**
   * Build and compile one graph.
   * @param {{ build: (api: object) => object | Promise<object> }} entry - registry entry.
   * @param {object} saver - the checkpointer for this run.
   * @param {object} helpers - run helpers.
   * @param {object | undefined} store - the BaseStore for this run.
   * @returns {Promise<object>} the compiled graph.
   */
  async function compile(entry, saver, helpers, store) {
    const built = await entry.build({ ...langgraph, helpers, checkpointer: saver, store })
    if (isCompiled(built)) return built
    if (typeof built?.compile !== 'function') {
      throw new Error(`graph "${entry.id}" build(api) must return a StateGraph or a compiled graph`)
    }
    return built.compile({ checkpointer: saver, ...(store === undefined ? {} : { store }) })
  }

  /**
   * Compile one graph and return its drawable topology, as plain JSON.
   * @param {{ id: string }} entry - registry entry.
   * @returns {Promise<object>} `{ graph, description?, input?, nodes, edges }`.
   */
  async function topologyOf(entry) {
    const { saver } = await ensureSaver()
    const { store: graphStore } = await ensureGraphStore()
    const helpers = createHelpers(undefined, undefined, graphStore, { buildOnly: true })
    const compiled = await compile(entry, saver, helpers, graphStore)
    if (typeof compiled.getGraph !== 'function' && typeof compiled.getGraphAsync !== 'function') {
      throw new Error(`graph "${entry.id}" does not expose a topology`)
    }
    const drawable = typeof compiled.getGraphAsync === 'function'
      ? await compiled.getGraphAsync()
      : compiled.getGraph()
    // `Graph.toJSON()` yields arrays; the object form is keyed by node id.
    const snapshot = typeof drawable?.toJSON === 'function' ? drawable.toJSON() : drawable
    const rawNodes = Array.isArray(snapshot?.nodes)
      ? snapshot.nodes
      : Object.entries(snapshot?.nodes ?? {}).map(([nodeId, node]) => ({ id: nodeId, ...(node ?? {}) }))
    const nodes = rawNodes.map(node => ({
      id: node?.id,
      ...(node?.type === undefined ? {} : { type: node.type }),
      ...(typeof (node?.name ?? node?.data?.name) === 'string' ? { name: node.name ?? node.data.name } : {}),
      ...(typeof (node?.description ?? node?.data?.description) === 'string'
        ? { description: node.description ?? node.data.description }
        : {}),
    }))
    const edges = (Array.isArray(snapshot?.edges) ? snapshot.edges : []).map(edge => ({
      source: edge?.source,
      target: edge?.target,
      ...(edge?.conditional === true ? { conditional: true } : {}),
    }))
    return {
      graph: entry.id,
      ...(entry.description === undefined ? {} : { description: entry.description }),
      ...(entry.input === undefined ? {} : { input: toJsonSafe(entry.input) }),
      nodes,
      edges,
    }
  }

  /** Read a composed thread's head state for a fork. */
  async function readComposedState(id, thread, sessionId) {
    const entry = await resolveEntry(id, sessionId)
    if (entry === undefined || entry.composed !== true) {
      throw new Error(`no composed graph "${id}" in this session`)
    }
    const { saver, store: checkpointStore } = await ensureSaver()
    const conflict = threadConflict(checkpointStore, thread, sessionId, id)
    if (conflict !== undefined) throw new Error(conflict)
    const { store: graphStore } = await ensureGraphStore()
    const helpers = createHelpers(undefined, undefined, graphStore, { buildOnly: true })
    const compiled = await compile(entry, saver, helpers, graphStore)
    if (typeof compiled.getState !== 'function') return undefined
    if (typeof compiled.checkpointer?.getTuple === 'function') {
      const tuple = await compiled.checkpointer.getTuple({ configurable: { thread_id: thread } }).catch(() => undefined)
      if (tuple === undefined) throw new Error(`thread "${thread}" has no state for graph "${id}"`)
    }
    const snapshot = await compiled.getState({ configurable: { thread_id: thread } })
    return toJsonSafe(withoutInterrupts(snapshot?.values ?? {}))
  }

  // --- compose tool ------------------------------------------------------------
  // Composed specs share the runtime with registered graphs; this tool only
  // validates, stores, previews, and forks them. `langgraph_run` executes the id.
  const composeGraph = createComposeTool({
    ensureSpecStore,
    ensureSaver,
    topologyOf,
    withThreadLock,
    getVisibleTools: exec => toolDefinitions(exec?.agent),
    getSessionId: exec => exec?.agent?.id,
    getCwd: async exec => {
      const direct = exec?.agent?.cwd ?? exec?.cwd
      if (typeof direct === 'string' && direct !== '') return direct
      if (exec?.agent === undefined) return undefined
      const workingDirectory = ctx.get('workingDirectory')
      if (typeof workingDirectory?.ensure === 'function') {
        try {
          return await workingDirectory.ensure(exec.agent, exec.signal)
        } catch {
          return undefined
        }
      }
      if (typeof workingDirectory?.get === 'function') {
        return workingDirectory.get(exec.agent)
      }
      return undefined
    },
    readStateOf: readComposedState,
    forgetResolved: id => resolveEntry.invalidate(id),
  })

  /** Bound one background job's model-facing result text. */
  function renderJobResult(result) {
    let text
    try {
      text = JSON.stringify(result, null, 2)
    } catch {
      text = String(result)
    }
    return text.length > 50000 ? `${text.slice(0, 50000)}\n… [truncated ${text.length - 50000} chars]` : text
  }

  /**
   * Build the structured failure result: the failed node's cycle, what was
   * pending, the dependency boundary, and the last few checkpoint snapshots.
   * For a composed graph the SCC/reachability sets come from its IR analysis;
   * a registered graph gets the error and thread history only.
   */
  async function failureResult({ id, entry, compiled, config, thread, checkpointed, error }) {
    const annotated = annotatedError(error)
    let failedNode = typeof annotated?.nodeId === 'string' ? annotated.nodeId : undefined
    const itemIndex = Number.isInteger(annotated?.itemIndex) ? annotated.itemIndex : undefined

    // Hidden map nodes (`<id>__fanout`, `<id>__join`) are compiler details;
    // report the spec's map id instead.
    const displayNode = node => {
      if (typeof node !== 'string') return node
      for (const mapNode of entry?.spec?.nodes ?? []) {
        if (mapNode.do !== 'map') continue
        if (node === `${mapNode.id}__fanout` || node.startsWith(`${mapNode.id}__fanout_`)) return mapNode.id
        if (node === `${mapNode.id}__join` || node.startsWith(`${mapNode.id}__join_`)) return mapNode.id
      }
      return node
    }

    const lastSupersteps = []
    let checkpoint
    let pending = []
    let state
    if (thread !== undefined && typeof compiled.getStateHistory === 'function') {
      try {
        for await (const snapshot of compiled.getStateHistory({ configurable: { thread_id: thread } })) {
          lastSupersteps.push({
            step: snapshot.metadata?.step,
            source: snapshot.metadata?.source,
            checkpoint: snapshot.config?.configurable?.checkpoint_id,
            next: toJsonSafe(snapshot.next ?? []).map(displayNode),
            tasks: (snapshot.tasks ?? []).map(task => ({
              id: displayNode(task.name ?? task.id ?? 'unknown'),
              error: task.error === undefined || task.error === null
                ? null
                : { name: task.error.name ?? 'Error', message: task.error.message ?? String(task.error) },
            })),
            values: boundedValues(snapshot.values ?? {}, entry?.output),
          })
          if (lastSupersteps.length >= 3) break
        }
      } catch {
        // History is best-effort; the failure is still reportable without it.
      }
      checkpoint = lastSupersteps[0]?.checkpoint
      const next = lastSupersteps[0]?.next
      if (Array.isArray(next) && next.length > 0) {
        pending = [...new Set(next)]
      }
      state = lastSupersteps[0]?.values
    }

    // A registered graph module has no IR wrapper to annotate its node, but
    // the boundary checkpoint names the task that held the error.
    const failedTask = lastSupersteps[0]?.tasks.find(task => task.error !== null)
    if (failedNode === undefined && failedTask !== undefined) failedNode = failedTask.id
    if (failedNode === undefined && entry?.analysis !== undefined) {
      // A choice with no matching guard throws from the path function, outside
      // the node wrapper. The message still names the source node.
      const message = typeof annotated?.message === 'string' ? annotated.message : String(error)
      const match = /no outgoing edge matched at node "([^"]+)"/.exec(message)
      if (match !== null && entry.analysis.nodes.has(match[1])) failedNode = match[1]
    }
    if (pending.length === 0 && failedNode !== undefined) pending = [failedNode]

    const analysis = entry?.analysis
    let failedScc = []
    if (analysis !== undefined && failedNode !== undefined && analysis.sccOf.has(failedNode)) {
      failedScc = [...analysis.sccs[analysis.sccOf.get(failedNode)]]
    }
    const upstream = analysis !== undefined && failedNode !== undefined
      ? upstreamOf(analysis, [failedNode]).filter(node => node !== failedNode && !failedScc.includes(node))
      : undefined
    const downstream = analysis !== undefined && failedNode !== undefined
      ? downstreamOf(analysis, failedScc.length > 0 ? failedScc : [failedNode])
      : undefined

    const annotatedNode = annotated !== null && annotated !== undefined && annotated.nodeId !== undefined
    const errorInfo = {
      name: annotatedNode
        ? (typeof annotated.name === 'string' ? annotated.name : 'Error')
        : (failedTask?.error?.name ?? (typeof annotated?.name === 'string' ? annotated.name : 'Error')),
      message: annotatedNode
        ? (typeof annotated.message === 'string' ? annotated.message : String(annotated))
        : (failedTask?.error?.message ?? (typeof annotated?.message === 'string' ? annotated.message : String(error))),
      ...(failedNode === undefined ? {} : { node: failedNode }),
      ...(itemIndex === undefined ? {} : { itemIndex }),
    }
    return {
      status: 'failed',
      graph: id,
      durable: checkpointed,
      ...(thread === undefined ? {} : { thread }),
      ...(checkpoint === undefined ? {} : { checkpoint }),
      ...(failedNode === undefined ? {} : { failedNode }),
      ...(failedScc.length === 0 ? {} : { failedScc }),
      pending,
      ...(downstream === undefined ? {} : { downstream }),
      ...(upstream === undefined ? {} : { upstream }),
      lastSupersteps,
      error: errorInfo,
      ...(state === undefined ? {} : { state }),
      hint: entry?.composed === true
        ? 'transient -> resume with the same thread; state -> edit/replay; graph -> fork the downstream and compose'
        : 'transient -> resume with the same thread; state -> edit/replay',
    }
  }

  /**
   * Execute one prepared graph run under its thread lock. Shared by the
   * foreground tool path and a background job.
   * @param {object} run - prepared run facts.
   * @returns {Promise<object>} the model-facing run result.
   */
  async function executeRun({ id, entry, compiled, store, thread, requestedThread, checkpointed, args, tracer, usageTracker, gateAuth, signal, sessionId, maxSteps, maxConcurrency }) {
    return await withThreadLock(thread, async () => {
      const findPendingInterrupted = () => {
        if (!checkpointed || requestedThread !== undefined) return []
        if (store !== undefined) {
          if (sessionId === undefined) return []
          return store.listThreads({ graph: id, sessionId, limit: 25 })
            .filter(row => row.thread !== thread && row.status === 'interrupted')
            .slice(0, 5)
            .map(row => row.thread)
        }
        const pending = []
        for (const [existingThread, meta] of memoryThreads.entries()) {
          if (existingThread === thread || meta.graph !== id || meta.status !== 'interrupted') continue
          if (sessionId !== undefined && meta.sessionId !== sessionId) continue
          pending.push(existingThread)
          if (pending.length >= 5) break
        }
        return pending
      }
      const recordStatus = async (status) => {
        if (thread === undefined) return
        if (store !== undefined && typeof store.setThreadStatus === 'function') {
          await store.setThreadStatus(thread, status).catch(() => {})
        } else {
          const existing = memoryThreads.get(thread)
          if (existing !== undefined) existing.status = status
        }
      }

      if (thread !== undefined) {
        const owner = { graph: id, ...(sessionId === undefined ? {} : { sessionId }) }
        if (store === undefined) {
          const conflict = claimMemoryThread(thread, owner)
          if (conflict !== undefined) return { error: conflict }
        } else {
          try {
            await store.claimThread(thread, owner)
          } catch (error) {
            return { error: error?.message ?? String(error) }
          }
        }
      }

      const requestedCheckpoint = typeof args?.checkpoint === 'string' && args.checkpoint.trim() !== ''
        ? args.checkpoint.trim()
        : undefined
      const config = {
        recursionLimit: Number.isInteger(args?.maxSteps) && args.maxSteps >= 1
          ? args.maxSteps
          : Number.isInteger(maxSteps) && maxSteps >= 1 ? maxSteps : recursionLimit,
        ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
        ...(thread === undefined ? {} : {
          configurable: {
            thread_id: thread,
            ...(requestedCheckpoint === undefined ? {} : { checkpoint_id: requestedCheckpoint }),
          },
        }),
        ...(signal === undefined ? {} : { signal }),
      }

      // `getState` synthesizes an empty snapshot for an unknown checkpoint id
      // instead of failing, so verify any explicit checkpoint before running,
      // regardless of whether `input` or `resume` was also provided.
      if (checkpointed && requestedCheckpoint !== undefined && typeof compiled.checkpointer?.getTuple === 'function') {
        const tuple = await compiled.checkpointer.getTuple(config).catch(() => undefined)
        if (tuple === undefined) {
          return { error: `checkpoint "${requestedCheckpoint}" was not found in thread "${thread}"` }
        }
      }

      // An explicit `resume` answers an interrupt; an explicit `input` applies new input;
      // otherwise a thread that is still mid-run continues from its last checkpoint. A
      // checkpoint id replays from that snapshot instead of the thread head.
      let input
      let mode
      if (args?.resume !== undefined) {
        input = new Command({ resume: args.resume })
        mode = 'resume'
      } else if (args?.input !== undefined && args.input !== null) {
        input = args.input
        mode = 'input'
      } else if (checkpointed && requestedThread !== undefined && typeof compiled.getState === 'function') {
        let snapshot
        try {
          snapshot = await compiled.getState(config)
        } catch {
          return {
            error: requestedCheckpoint === undefined
              ? `thread "${thread}" state could not be read for graph "${id}"`
              : `checkpoint "${requestedCheckpoint}" was not found in thread "${thread}"`,
          }
        }
        if (snapshot === undefined) {
          return {
            error: requestedCheckpoint === undefined
              ? `thread "${thread}" has no state for graph "${id}"`
              : `checkpoint "${requestedCheckpoint}" was not found in thread "${thread}"`,
          }
        }
        if (requestedCheckpoint !== undefined) {
          input = null
          mode = 'replay'
        } else if ((snapshot?.next?.length ?? 0) > 0) {
          input = null
          mode = 'continue'
        } else {
          input = {}
          mode = 'input'
        }
      } else {
        input = {}
        mode = 'input'
      }

      const pendingInterrupted = mode === 'input' ? findPendingInterrupted() : []
      // `resume` approval mode: a run that answers a paused gate may make one
      // gated call (`approveGatedCall` consumes it). The pause must be the
      // thread head exactly as a run left it: after an `edit` (checkpoint
      // source "update"), a fork, or a replay of another checkpoint, the state
      // is no longer what the user was asked about, so the resume carries no
      // approval. In `ask` mode a resume authorizes nothing; every gated call is
      // put to the user directly.
      let gateResumed = false
      if (gateApproval === 'resume' && gateAuth !== undefined && mode === 'resume' && thread !== undefined
        && requestedCheckpoint === undefined && checkpointed && typeof compiled.getState === 'function') {
        const head = await compiled.getState(config).catch(() => undefined)
        const paused = (head?.tasks ?? []).some(task => (task.interrupts?.length ?? 0) > 0)
        gateResumed = paused && head?.metadata?.source === 'loop'
      }
      if (gateAuth !== undefined) gateAuth.allowed = gateResumed
      const startedAt = Date.now()
      let output
      try {
        output = await compiled.invoke(input, { ...config, callbacks: tracer.callbacks })
      } catch (error) {
        // A cancelled run is not a graph failure; cancellation is handled by
        // the caller or by the background job's cancel path.
        if (signal?.aborted || error?.name === 'AbortError') throw error
        await recordStatus('failed')
        const failed = await failureResult({ id, entry, compiled, config, thread, checkpointed, error })
        const usageSummary = usageTracker?.summary()
        return usageSummary === undefined
          ? failed
          : { ...failed, report: { durationMs: Date.now() - startedAt, usage: usageSummary } }
      } finally {
        if (gateAuth !== undefined) gateAuth.allowed = false
      }
      const interrupts = output?.__interrupt__
      const state = projectState(output, entry?.output)
      let steps
      if (thread !== undefined && typeof compiled.getState === 'function') {
        try {
          // Read the thread head (without any replay checkpoint_id) so replays
          // report the new step count rather than the replayed snapshot's step.
          const snapshot = await compiled.getState({ configurable: { thread_id: thread } })
          if (Number.isInteger(snapshot?.metadata?.step)) steps = snapshot.metadata.step
        } catch {
          // A non-checkpointed graph has no persisted step count.
        }
      }
      const usageSummary = usageTracker?.summary()
      const report = {
        durationMs: Date.now() - startedAt,
        ...(steps === undefined ? {} : { steps }),
        ...(usageSummary === undefined ? {} : { usage: usageSummary }),
      }
      const head = {
        graph: id,
        mode,
        durable: checkpointed,
        ...(thread === undefined ? {} : { thread }),
        ...(requestedCheckpoint === undefined ? {} : { checkpoint: requestedCheckpoint }),
        ...(pendingInterrupted.length === 0 ? {} : { pendingInterruptedThreads: pendingInterrupted }),
      }
      const pendingHint = pendingInterrupted.length === 0
        ? ''
        : ` Other interrupted thread(s) for "${id}" are still waiting for resume: ${pendingInterrupted.join(', ')}. Resume or reject them before starting duplicates.`
      if (interrupts !== undefined) {
        await recordStatus('interrupted')
        return {
          ...head,
          status: 'interrupted',
          interrupts: toJsonSafe(interrupts),
          hint: `Answer with \`langgraph_run({ graph, thread, resume: <value> })\`.${pendingHint}`,
          state,
          report,
        }
      }
      await recordStatus('completed')
      return {
        ...head,
        status: 'completed',
        ...(pendingHint === '' ? {} : { hint: pendingHint.trim() }),
        state,
        report,
      }
    })
  }

  /**
   * Start one background run as a DSH job. The job owns cancellation and
   * progress; the tool returns its id immediately.
   * @param {object} run - prepared run facts.
   * @returns {object} a background handle, or a model-facing error.
   */
  function startBackgroundRun({ args, exec, entry, saver, durable, store, graphStore, id, requestedThread, thread, sessionId }) {
    const jobs = ctx.get('jobs')
    if (jobs === undefined) {
      return { error: 'background jobs are unavailable in this profile: load @deepseek-ai/dsh-jobs-local and @deepseek-ai/dsh-tool-jobs' }
    }
    const conflict = thread === undefined ? undefined : threadConflict(store, thread, sessionId, id)
    if (conflict !== undefined) return { error: conflict }
    const jobId = jobs.start({
      kind: 'langgraph',
      label: `${id}${thread === undefined ? '' : ` (${thread})`}`,
      ...(sessionId === undefined ? {} : { owner: sessionId }),
      ...(exec?.callId === undefined ? {} : {
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
      }),
      run: (job) => {
        const controller = new AbortController()
        const runExec = { ...exec, signal: controller.signal }
        const tracer = createTracer(runExec, id, traceEnabled, (event) => {
          try {
            if (event.phase === 'start') job.append(`▶ ${event.name}\n`)
            else job.append(`${event.isError ? '✗' : '✓'} ${event.name}\n`)
            job.updateProgress(event.name)
          } catch {
            // Progress is best-effort; the graph must not fail on a job write.
          }
        })
        const usageTracker = createUsageTracker()
        const gateAuth = { allowed: false }
        const helpers = createHelpers(runExec, tracer, graphStore, { onUsage: usage => usageTracker.record(usage), gateAuth, graph: id })
        const done = (async () => {
          try {
            const compiled = await compile(entry, saver, helpers, graphStore)
            const checkpointed = durable || compiled.checkpointer !== undefined
            if (requestedThread !== undefined && !checkpointed) {
              return { status: 'failed', detail: `graph "${id}" does not carry a checkpointer, so thread "${requestedThread}" cannot be continued` }
            }
            const result = await executeRun({
              id,
              entry,
              compiled,
              store,
              thread: checkpointed ? thread : undefined,
              requestedThread,
              checkpointed,
              args,
              tracer,
              usageTracker,
              gateAuth,
              signal: controller.signal,
              sessionId,
              maxSteps: entry.maxSteps,
              maxConcurrency: entry.maxConcurrency,
            })
            if (result?.status === 'failed') {
              job.updateProgress('failed')
              return {
                status: 'failed',
                detail: result.error?.message ?? 'the graph run failed',
                result: renderJobResult(result),
              }
            }
            if (result?.error !== undefined) return { status: 'failed', detail: result.error }
            job.updateProgress(result.status === 'interrupted' ? 'interrupted' : 'completed')
            return {
              status: 'completed',
              detail: result.status === 'interrupted' ? 'interrupted' : `${id} completed`,
              result: renderJobResult(result),
            }
          } catch (error) {
            if (controller.signal.aborted) {
              return { status: 'killed', detail: String(controller.signal.reason ?? 'cancelled') }
            }
            return { status: 'failed', detail: error?.message ?? String(error) }
          }
        })()
        return {
          cancel: (reason) => { controller.abort(reason ?? 'background langgraph run cancelled') },
          done,
        }
      },
    })
    return {
      kind: 'background',
      jobId,
      graph: id,
      status: 'started',
      ...(thread === undefined ? {} : { thread }),
      hint: 'The run continues as a DSH job. Read it with job_output, stop it with job_kill.',
    }
  }

  async function runGraph(args, exec) {
    await scan()
    const id = typeof args?.graph === 'string' ? args.graph.trim() : ''
    if (id === '') return { answer: await describeGraphs(exec) }
    const sessionId = exec?.agent?.id
    const entry = await resolveEntry(id, sessionId)
    if (entry === undefined) {
      return { error: unknownGraphMessage(id, true) }
    }
    if (entry.error !== undefined) {
      return { error: `graph "${id}" is unavailable: ${entry.error.message}` }
    }

    const { saver, durable, store: checkpointStore } = await ensureSaver()
    const { store: graphStore } = await ensureGraphStore()
    const requestedThread = typeof args.thread === 'string' && args.thread.trim() !== '' ? args.thread.trim() : undefined
    const requestedCheckpoint = typeof args?.checkpoint === 'string' && args.checkpoint.trim() !== '' ? args.checkpoint.trim() : undefined
    if (requestedCheckpoint !== undefined && requestedThread === undefined) {
      return { error: '`checkpoint` requires `thread`: a checkpoint id belongs to one thread' }
    }

    if (args?.run_in_background === true) {
      if (!backgroundEnabled) return { error: 'run_in_background is disabled for this plugin' }
      if (sessionId === undefined) return { error: 'background runs need a calling agent' }
      const thread = requestedThread ?? `lg_${id}_${Date.now().toString(36)}_${callSeq++}`
      return startBackgroundRun({ args, exec, entry, saver, durable, store: checkpointStore, graphStore, id, requestedThread, thread, sessionId })
    }

    const tracer = createTracer(exec, id, traceEnabled)
    const usageTracker = createUsageTracker()
    const gateAuth = { allowed: false }
    const helpers = createHelpers(exec, tracer, graphStore, { onUsage: usage => usageTracker.record(usage), gateAuth, graph: id })
    const compiled = await compile(entry, saver, helpers, graphStore)
    const checkpointed = durable || compiled.checkpointer !== undefined
    if (requestedThread !== undefined && !checkpointed) {
      return { error: `graph "${id}" does not carry a checkpointer, so thread "${requestedThread}" cannot be continued` }
    }
    const thread = checkpointed
      ? requestedThread ?? `lg_${id}_${Date.now().toString(36)}_${callSeq++}`
      : undefined
    const conflict = thread === undefined ? undefined : threadConflict(checkpointStore, thread, sessionId, id)
    if (conflict !== undefined) return { error: conflict }
    return await executeRun({
      id,
      entry,
      compiled,
      store: checkpointStore,
      thread,
      requestedThread,
      checkpointed,
      args,
      tracer,
      usageTracker,
      gateAuth,
      signal: exec?.signal,
      sessionId,
      maxSteps: entry.maxSteps,
      maxConcurrency: entry.maxConcurrency,
    })
  }

  async function manageThreads(args, exec) {
    await scan()
    const { store } = await ensureSaver()
    const sessionId = exec?.agent?.id
    const action = typeof args?.action === 'string' ? args.action : 'list'
    if (action === 'list') {
      if (store === undefined) {
        return { error: 'threads are not durable in this profile: no storage domain is mounted' }
      }
      if (args?.all !== true && sessionId === undefined) {
        return { error: 'this call has no session; pass `all: true` to list every session\'s threads' }
      }
      const threads = store.listThreads({
        graph: typeof args?.graph === 'string' && args.graph.trim() !== '' ? args.graph.trim() : undefined,
        sessionId: args?.all === true ? undefined : sessionId,
        limit: Number.isInteger(args?.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 25,
      })
      return { threads }
    }
    if (action === 'delete') {
      const thread = typeof args?.thread === 'string' ? args.thread.trim() : ''
      if (thread === '') return { error: '`thread` is required to delete a thread' }
      if (store === undefined) return { error: 'threads are not durable in this profile: no storage domain is mounted' }
      const conflict = threadConflict(store, thread, sessionId, undefined)
      if (conflict !== undefined) return { error: conflict }
      return await withThreadLock(thread, async () => {
        const recheck = threadConflict(store, thread, sessionId, undefined)
        if (recheck !== undefined) return { error: recheck }
        await store.forgetThreadRecords(thread)
        return { deleted: thread }
      })
    }
    if (action === 'topology') {
      const id = typeof args?.graph === 'string' ? args.graph.trim() : ''
      if (id === '') return { error: '`graph` is required to read a topology' }
      const entry = await resolveEntry(id, sessionId)
      if (entry === undefined) return { error: unknownGraphMessage(id) }
      if (entry.error !== undefined) return { error: `graph "${id}" is unavailable: ${entry.error.message}` }
      try {
        return await topologyOf(entry)
      } catch (error) {
        return { error: error?.message ?? String(error) }
      }
    }
    if (action === 'state' || action === 'history' || action === 'edit') {
      const id = typeof args?.graph === 'string' ? args.graph.trim() : ''
      const thread = typeof args?.thread === 'string' ? args.thread.trim() : ''
      if (id === '' || thread === '') {
        return { error: `\`graph\` and \`thread\` are required to ${action === 'edit' ? 'edit' : 'read'} a thread` }
      }
      const entry = await resolveEntry(id, sessionId)
      if (entry === undefined) return { error: unknownGraphMessage(id) }
      if (entry.error !== undefined) return { error: `graph "${id}" is unavailable: ${entry.error.message}` }
      const conflict = threadConflict(store, thread, sessionId, id)
      if (conflict !== undefined) return { error: conflict }
      const { saver } = await ensureSaver()
      const { store: graphStore } = await ensureGraphStore()
      const helpers = createHelpers(exec, undefined, graphStore, { buildOnly: true })
      const compiled = await compile(entry, saver, helpers, graphStore)
      if (typeof compiled.getState !== 'function' || compiled.checkpointer === undefined) {
        return { error: `graph "${id}" does not carry a checkpointer` }
      }
      const checkpoint = typeof args?.checkpoint === 'string' ? args.checkpoint.trim() : ''
      const checkpointConfig = {
        configurable: {
          thread_id: thread,
          ...(checkpoint === '' ? {} : { checkpoint_id: checkpoint }),
        },
      }
      // `getState` returns an empty snapshot for an unknown id; validate against
      // the saver so `state` and `edit` cannot silently act on a missing checkpoint.
      const checkpointSaver = compiled.checkpointer ?? saver
      if (checkpoint !== '' && action !== 'history' && typeof checkpointSaver?.getTuple === 'function') {
        const tuple = await checkpointSaver.getTuple(checkpointConfig).catch(() => undefined)
        if (tuple === undefined) {
          return { error: `checkpoint "${checkpoint}" was not found in thread "${thread}"` }
        }
      }

      if (action === 'history') {
        if (typeof compiled.getStateHistory !== 'function') {
          return { error: `graph "${id}" cannot list checkpoint history` }
        }
        const limit = Number.isInteger(args?.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 20
        const checkpoints = await withThreadLock(thread, async () => {
          const list = []
          for await (const snapshot of compiled.getStateHistory({ configurable: { thread_id: thread } })) {
            list.push({
              checkpoint: snapshot.config?.configurable?.checkpoint_id,
              step: snapshot.metadata?.step,
              source: snapshot.metadata?.source,
              createdAt: snapshot.createdAt,
              next: toJsonSafe(snapshot.next ?? []),
              paused: (snapshot.tasks ?? []).some(task => (task.interrupts?.length ?? 0) > 0),
            })
            if (list.length >= limit) break
          }
          return list
        })
        return {
          graph: id,
          thread,
          checkpoints,
          hint: 'Read one with `state` and its checkpoint, or replay it with `langgraph_run({ graph, thread, checkpoint })`.',
        }
      }

      if (action === 'edit') {
        const values = args?.values
        if (values === null || typeof values !== 'object' || Array.isArray(values)) {
          return { error: '`values` must be a JSON object to edit a thread state' }
        }
        if (typeof compiled.updateState !== 'function') {
          return { error: `graph "${id}" cannot update state` }
        }
        const asNode = typeof args?.asNode === 'string' && args.asNode.trim() !== '' ? args.asNode.trim() : undefined
        try {
          const { updated, snapshot } = await withThreadLock(thread, async () => {
            const nextConfig = await compiled.updateState(checkpointConfig, values, asNode)
            const nextSnapshot = await compiled.getState(nextConfig)
            return { updated: nextConfig, snapshot: nextSnapshot }
          })
          const newCheckpoint = updated?.configurable?.checkpoint_id
          return {
            graph: id,
            thread,
            checkpoint: newCheckpoint,
            ...(checkpoint === '' ? {} : { editedFrom: checkpoint }),
            values: toJsonSafe(withoutInterrupts(snapshot?.values ?? {})),
            next: toJsonSafe(snapshot?.next ?? []),
            hint: 'Replay the edit with `langgraph_run({ graph, thread, checkpoint })`.',
          }
        } catch (error) {
          return { error: error?.message ?? String(error) }
        }
      }

      let snapshot
      try {
        snapshot = await withThreadLock(thread, () => compiled.getState(checkpointConfig))
      } catch {
        snapshot = undefined
      }
      if (snapshot === undefined) {
        return {
          error: checkpoint === ''
            ? `thread "${thread}" has no state for graph "${id}"`
            : `checkpoint "${checkpoint}" was not found in thread "${thread}"`,
        }
      }
      return {
        graph: id,
        thread,
        checkpoint: checkpoint === '' ? snapshot.config?.configurable?.checkpoint_id : checkpoint,
        values: toJsonSafe(withoutInterrupts(snapshot?.values ?? {})),
        next: toJsonSafe(snapshot?.next ?? []),
        interrupts: toJsonSafe(snapshot?.tasks?.flatMap(task => task.interrupts ?? []) ?? []),
      }
    }
    return { error: `unknown action "${action}"; expected list, state, history, edit, topology, or delete` }
  }

  // --- model-facing guidance ----------------------------------------------------
  // A system-prompt section, not another tool: the model should know which
  // graphs exist before it decides to call `langgraph_run`. The section is
  // effect-owned and retires with this plugin; no DSH source is touched.
  if (promptEnabled) {
    const systemPrompt = ctx.get('systemPrompt')
    if (systemPrompt !== undefined) {
      let scannedReady = false
      void scan().then(() => { scannedReady = true }).catch(error => {
        ctx.logger?.warn(`langgraph: graph scan failed: ${error?.message ?? error}`)
      })
      // Sit after the `workflow` tool's "only when the user asks" rule and just
      // before subagent guidance. The old TOOL_WORKFLOW slot put this section
      // next to a second "workflow" rule, which read as one instruction.
      let order = 2790
      try {
        if (typeof systemPrompt.getSectionOrder === 'function') {
          order = systemPrompt.getSectionOrder('TOOL_SUBAGENT') - 10
        }
      } catch {
        // A future DSH may rename the order; 2790 is just before subagents.
      }
      ctx.effect(() => systemPrompt.section({
        name: 'tool:langgraph',
        order,
        text: () => renderGraphPrompt(registry, scannedReady, gatedRules, gateApproval),
        retirement: 'The langgraph_run graph guidance no longer applies.',
      }), 'langgraph: prompt section')
    }
  }

  // --- tool gating ---------------------------------------------------------------
  // With `config.gatedTools`, a monotonic DSH tool guard refuses every call to a
  // matched tool except a plugin-issued call that `approveGatedCall` registered:
  // direct model calls, subagent calls, and unapproved graph calls are refused.
  if (gatedRules.length > 0 && typeof ctx.tools?.guard === 'function') {
    ctx.effect(() => ctx.tools.guard((execution) => {
      if (authorizedGateCalls.get(execution.callId) === execution.name) return undefined
      const matched = matchGatedRule(gatedRules, execution)
      if (matched === undefined) return undefined
      return {
        reason: matched.reason ?? gateRequiredReason(execution.name, matched, gateApproval),
        info: { name: 'LangGraphGateRequiredError', code: 'LANGGRAPH_GATE_REQUIRED' },
      }
    }), 'langgraph: gated tools guard')
  }

  ctx.effect(() => ctx.tools.register({
    name: RUN_TOOL,
    description: 'Run one LangGraph graph by id: a registered graph or one composed with `langgraph_compose` '
      + 'in this session. Use it when the user names a graph, a graph\'s description matches the requested '
      + 'output, or the task needs a durable thread, background job, checkpoint replay, or Trajectory record; '
      + 'it is not the `workflow` tool. Omit `graph` to list graphs and input schemas. Threads are durable '
      + 'LangGraph checkpoint chains (not DSH Sessions): pass `thread` to continue one, `resume` to answer '
      + 'an interrupt, and `checkpoint` to replay a snapshot from `langgraph_threads` history. '
      + '`run_in_background` returns a DSH job id for `job_output`/`job_kill`.',
    parameters: {
      type: 'object',
      properties: {
        graph: { type: 'string', description: 'Registered or composed graph id; omit to list graphs and input schemas.' },
        input: { type: 'object', description: 'Initial graph state, as a JSON object.', additionalProperties: true },
        thread: { type: 'string', description: 'LangGraph thread to continue; omit to start a new durable thread. Not a DSH Session id.' },
        checkpoint: {
          type: 'string',
          description: 'Checkpoint id to replay from (langgraph_threads action "history"); requires `thread`.',
        },
        resume: { description: 'Value handed to an interrupted graph, resuming it where it stopped.' },
        maxSteps: { type: 'integer', description: 'Upper bound on graph supersteps for this run.' },
        ...(backgroundEnabled ? {
          run_in_background: {
            type: 'boolean',
            description: 'Run as a background DSH job: return a job id immediately instead of waiting. '
              + 'The run keeps going after this tool call; its result is read with job_output.',
          },
        } : {}),
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    },
    // Two runs are safe to overlap: the per-thread queue serializes the same
    // thread, and distinct threads share only the storage domain's own write chain.
    isConcurrencySafe: () => true,
    execute: (args, exec) => runGraph(args ?? {}, exec),
  }), 'langgraph: run tool')

  ctx.effect(() => ctx.tools.register({
    name: THREADS_TOOL,
    description: 'Manage durable LangGraph threads and a graph\'s topology, for registered and composed '
      + 'graphs. `list` (this session by default), `state` (values, next, interrupts), `history` '
      + '(checkpoint ids), `edit` (fork a checkpoint with new values), `topology` (nodes/edges), or '
      + '`delete`. A thread is a LangGraph checkpoint chain, not a DSH Session. Replay an edit with '
      + '`langgraph_run({ checkpoint })`.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'state', 'history', 'edit', 'topology', 'delete'], description: 'Defaults to list.' },
        graph: { type: 'string', description: 'Graph id; required by state, history, edit, and topology.' },
        thread: { type: 'string', description: 'LangGraph thread id; required by state, history, edit, and delete. Not a DSH Session id.' },
        checkpoint: { type: 'string', description: 'Checkpoint id for state, edit, or replay; defaults to the thread head.' },
        values: { type: 'object', description: 'State fields to write in an edit, as a JSON object.', additionalProperties: true },
        asNode: { type: 'string', description: 'Attribute an edit to this node, when the graph needs one.' },
        all: { type: 'boolean', description: 'List threads of every session, not only this one.' },
        limit: { type: 'integer', description: 'Maximum threads (default 25) or checkpoints (default 20) to return.' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    },
    execute: (args, exec) => manageThreads(args ?? {}, exec),
  }), 'langgraph: threads tool')

  ctx.effect(() => ctx.tools.register({
    name: COMPOSE_TOOL,
    description: 'Compose a session-owned LangGraph graph from a strict JSON GraphSpec, then run it with '
      + '`langgraph_run`. Actions: `describe` (the guide, law, reference and archetype examples), `validate`, '
      + '`compose`, `list`, `get`, `delete`, `fork`. Read the guide before the first compose; it is the '
      + 'whole contract. Keep the graph coarse; open-ended work belongs in an `agent` node. A composed graph is an immutable '
      + 'session spec, not a file and not a DSH Session. After a failure, `fork` from the failed node '
      + 'returns an editable downstream spec.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...COMPOSE_ACTIONS],
          description: 'describe, validate, compose, list, get, delete, or fork.',
        },
        spec: {
          type: 'object',
          description: 'The GraphSpec IR object; required by validate and compose unless `path` is given.',
          additionalProperties: true,
        },
        path: {
          type: 'string',
          description: 'Workspace-relative .json spec file; an alternative to `spec`.',
        },
        graph: {
          type: 'string',
          description: 'Composed graph id (lg_adhoc_...); required by get, delete, and fork.',
        },
        from: {
          type: 'string',
          description: 'Fork: the node to rewrite from, usually the failure result\'s `failedNode`.',
        },
        thread: {
          type: 'string',
          description: 'Fork: the thread whose head state becomes the new graph\'s input.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum composed graphs to list (default 20).',
        },
        delete_threads: {
          type: 'boolean',
          description: 'Delete the graph\'s threads with it; otherwise delete refuses while threads exist.',
        },
        examples: {
          type: 'boolean',
          description: 'Describe: include the archetype example specs; off by default.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    },
    execute: (args, exec) => composeGraph(args ?? {}, exec),
  }), 'langgraph: compose tool')

  // --- owner UI routes ----------------------------------------------------------
  // The optional client panel reads these authenticated, owner-only exact routes.
  // A headless Host has no `connection` service, so nothing is served; no DSH
  // source is touched. `config.ui: false` keeps the routes off in a Web profile.
  if (uiEnabled && typeof ctx.inject === 'function') {
    ctx.inject(['connection'], (scope) => {
      const connection = scope.get('connection')
      if (typeof connection?.fetch?.register !== 'function') return
      const json = (value, status = 200) => new Response(JSON.stringify(value), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
      scope.effect(() => connection.fetch.register({
        path: '/api/plugins/langgraph/ui',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => {
          await scan()
          const { store } = await ensureSaver()
          const byGraph = {}
          let total = 0
          if (store !== undefined) {
            for (const thread of store.listThreads({})) {
              total += 1
              const key = typeof thread.graph === 'string' ? thread.graph : '(unknown)'
              byGraph[key] = (byGraph[key] ?? 0) + 1
            }
          }
          return json({
            graphs: [...registry.values()]
              .sort((left, right) => left.id.localeCompare(right.id))
              .map(entry => entry.error === undefined
                ? {
                    id: entry.id,
                    ...(entry.description === undefined ? {} : { description: entry.description }),
                    ...(entry.input === undefined ? {} : { input: toJsonSafe(entry.input) }),
                  }
                : { id: entry.id, error: entry.error.message }),
            threads: { total, byGraph, durable: store !== undefined },
          })
        },
      }), 'langgraph: ui route')
      scope.effect(() => connection.fetch.register({
        path: '/api/plugins/langgraph/topology',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async request => {
          await scan()
          const id = new URL(request.url).searchParams.get('graph') ?? ''
          if (id === '') return json({ error: '`graph` query parameter is required' }, 400)
          // The route is already owner-only at the DSH layer; the panel may show
          // any of this user's sessions' composed graphs by id.
          const entry = await resolveEntry(id, undefined, { allSessions: true })
          if (entry === undefined) return json({ error: unknownGraphMessage(id) }, 404)
          if (entry.error !== undefined) return json({ error: `graph "${id}" is unavailable: ${entry.error.message}` }, 500)
          try {
            return json(await topologyOf(entry))
          } catch (error) {
            return json({ error: error?.message ?? String(error) }, 500)
          }
        },
      }), 'langgraph: topology route')
    })
  }
}
