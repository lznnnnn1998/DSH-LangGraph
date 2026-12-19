/**
 * Type declarations for `dsh-langgraph` graph modules.
 *
 * A graph module can be written in TypeScript and type-checked without importing
 * the plugin at runtime:
 *
 * ```ts
 * import type { GraphApi, GraphModule } from '@lzn1998/dsh-langgraph'
 * export const id = 'report'
 * export const input = { type: 'object' }
 * export function build({ StateGraph, Annotation, START, END, helpers }: GraphApi) { ... }
 * ```
 */
import { Annotation, Command, END, Send, START, StateGraph, getStore, interrupt } from '@langchain/langgraph'
import type { BaseCheckpointSaver, BaseStore } from '@langchain/langgraph-checkpoint'
import type { BaseChatModel } from '@langchain/core/language_models/chat_models'

/** Route options accepted by the model bridges. */
export interface ModelRouteOptions {
  provider?: string
  model?: string
  reasoningEffort?: string
}

/** Options for `helpers.chatModel`. */
export interface ChatModelOptions extends ModelRouteOptions {
  temperature?: number
  maxTokens?: number
}

/** Options for one text-only model call. */
export interface CallModelOptions extends ChatModelOptions {
  system?: string
}

/** Options for one DSH subagent delegation. */
export interface SubagentOptions {
  /** Registered subagent provider; defaults to `spawn`. */
  provider?: string
  /** Display label for the child. */
  label?: string
  /** Unique child name; omitted assigns `agent-N`. */
  name?: string
  /** Initial child directory; relative paths resolve against the parent's cwd. */
  cwd?: string
  /** Independent agent preset; only local providers support this. */
  agentPreset?: string
  /** Child model/provider overrides. */
  agentOptions?: Record<string, unknown>
  /** Object-rooted JSON Schema for the child's structured result. */
  schema?: Record<string, unknown>
}

/** One selectable answer offered to the user. */
export interface AskUserOption {
  label: string
  description?: string
}

/** One question for the native DSH question UI. */
export interface AskUserQuestion {
  /** Stable id, echoed in the answer; defaults to `q1`, `q2`, … */
  id?: string
  question: string
  header?: string
  options?: Array<string | AskUserOption>
  multi_select?: boolean
}

/** The user's answer to one question; empty `selected` with no `custom` means skip. */
export interface AskUserAnswer {
  id: string
  selected: string[]
  custom?: string
}

/** The result of one `askUser` call. */
export interface AskUserResult {
  answers: AskUserAnswer[]
}

/** The result of one DSH subagent delegation. */
export interface SubagentResult {
  /** Concatenated text blocks of the child's final output. */
  text: string
  /** The child's final content blocks, including any images. */
  output: unknown[]
  /** The validated structured result when `schema` was supplied. */
  structured?: unknown
  /** `completed` or the provider's failure stop reason. */
  stopReason: string
  /** The child's model-facing name. */
  name: string
  /** The child's Session id. */
  childId: string
}

/** The helpers bound to one run. */
export interface GraphHelpers {
  /** The calling DSH agent, when the tool was invoked by an agent. */
  readonly agent: unknown
  /** The calling session id, when known. */
  readonly sessionId: string | undefined
  /** LangChain message classes, re-exported so a graph needs no LangChain dependency. */
  readonly messages: {
    AIMessage: unknown
    HumanMessage: unknown
    SystemMessage: unknown
    ToolMessage: unknown
  }
  /** A LangChain chat model over this deployment's model route. */
  chatModel(options?: ChatModelOptions): BaseChatModel
  /** Wrap visible DSH tools as LangChain tools. */
  tools(names: string[]): unknown[]
  /** LangGraph's prebuilt ReAct agent over DSH tools and the DSH model. */
  createReactAgent(options?: Record<string, unknown>): Promise<unknown>
  /** One text completion on this deployment's model route. */
  callModel(prompt: string, options?: CallModelOptions): Promise<{ text: string; usage?: unknown }>
  /** Run one DSH tool in the calling agent's scope and return its text content. */
  callTool(name: string, args?: Record<string, unknown>): Promise<string>
  /** Ask the user through DSH's native question UI and wait for the answers. */
  askUser(questions: AskUserQuestion[]): Promise<AskUserResult>
  /** Delegate one task to a DSH subagent and await its final output. */
  subagent(prompt: string, options?: SubagentOptions): Promise<SubagentResult>
  /** The run's LangGraph long-term store; undefined when `config.store` is false. */
  store(): BaseStore | undefined
}

/** The API object passed to a graph module's `build(api)`. */
export interface GraphApi {
  readonly StateGraph: typeof StateGraph
  readonly Annotation: typeof Annotation
  readonly START: typeof START
  readonly END: typeof END
  readonly Send: typeof Send
  readonly Command: typeof Command
  readonly interrupt: typeof interrupt
  /** LangGraph's config-scoped store accessor; nodes use `getStore(config)`. */
  readonly getStore: typeof getStore
  readonly helpers: GraphHelpers
  /** The durable checkpointer the plugin compiles the graph with. */
  readonly checkpointer: BaseCheckpointSaver
  /** The run's long-term store; undefined when `config.store` is false. */
  readonly store: BaseStore | undefined
  readonly [key: string]: unknown
}

/** The module shape the plugin discovers. */
export interface GraphModule {
  /** Stable graph id used by the `langgraph_run` tool. */
  readonly id: string
  /** One-line description shown when the agent lists graphs. */
  readonly description?: string
  /** JSON Schema of the initial state, shown to the agent. */
  readonly input?: Record<string, unknown>
  /** DSH tools the graph needs; the listing reports any the agent cannot see. */
  readonly tools?: readonly string[]
  /** Circuit breaker for this graph's runs; the run tool and caller can override it. */
  readonly maxSteps?: number
  /** Optional list of state fields returned by `langgraph_run`; omitted returns full state. */
  readonly output?: readonly string[]
  /** Return an uncompiled StateGraph (preferred) or a compiled graph. */
  build(api: GraphApi): unknown | Promise<unknown>
}

/** Identity helper for a typed graph module. */
export function defineGraph<T extends GraphModule>(module: T): T

// --- composed graphs (`langgraph_compose`) -----------------------------------

/** One declared state field. */
export interface StateField {
  type: 'string' | 'number' | 'boolean' | 'json' | 'string[]' | 'number[]'
  /** Required; must match `type`. */
  default: unknown
  /** Defaults to `replace`; parallel writers need append/add/max/min/merge. */
  reducer?: 'replace' | 'append' | 'add' | 'max' | 'min' | 'merge'
}

/** A state reference; `field` or `field.path` into a json field. */
export interface StateRef {
  $state: string
}

/** One prompt part: literal text or a state reference. */
export type PromptPart = string | StateRef

/** A node argument or set value: a JSON literal or a state reference. */
export type SpecValue = unknown | StateRef

/** How a node result is written to state. */
export type Transform = 'text' | 'lines' | 'json' | 'bool' | 'number' | 'first' | 'count'

/** A guard operator. */
export type GuardOp = 'eq' | 'ne' | 'in' | 'gt' | 'gte' | 'lt' | 'lte' | 'exists' | 'and' | 'or' | 'not'

/** A guard operand: a JSON literal or a state reference. */
export type GuardOperand = unknown | StateRef

/** A structured edge guard; `and`, `or`, and `not` nest guards. */
export type Guard = true | false | { op: GuardOp; args: Array<Guard | GuardOperand> }

/** One known atomic DSH tool action. */
export interface ComposeToolNode {
  id: string
  do: 'tool'
  tool: string
  args: Record<string, SpecValue>
  out: Record<string, Transform>
}

/** One model judgment. */
export interface ComposeModelNode {
  id: string
  do: 'model'
  prompt: PromptPart[]
  system?: string
  schema?: Record<string, unknown>
  provider?: string
  model?: string
  reasoningEffort?: string
  out: Record<string, Transform>
}

/** Open work: a prose brief plus tools, run by LangGraph's prebuilt ReAct agent. */
export interface ComposeAgentNode {
  id: string
  do: 'agent'
  prompt: PromptPart[]
  tools: string[]
  provider?: string
  model?: string
  reasoningEffort?: string
  out: Record<string, Transform>
}

/** A human decision through LangGraph `interrupt()`. */
export interface ComposeGateNode {
  id: string
  do: 'gate'
  question: string | PromptPart[]
  options?: string[]
  out: Record<string, Transform>
}

/** A DSH child session. */
export interface ComposeSubagentNode {
  id: string
  do: 'subagent'
  prompt: PromptPart[]
  schema?: Record<string, unknown>
  out: Record<string, Transform>
}

/** A map body; its `id` is optional and ignored. */
export type ComposeMapBody =
  | (Omit<ComposeToolNode, 'id'> & { id?: string })
  | (Omit<ComposeModelNode, 'id'> & { id?: string })
  | (Omit<ComposeAgentNode, 'id'> & { id?: string })
  | (Omit<ComposeSubagentNode, 'id'> & { id?: string })

/** Dynamic fan-out over a string[] or number[] field. */
export interface ComposeMapNode {
  id: string
  do: 'map'
  over: string
  body: ComposeMapBody
  maxItems?: number
  maxConcurrency?: number
}

/** A literal state update. */
export interface ComposeSetNode {
  id: string
  do: 'set'
  values: Record<string, SpecValue>
}

/** Any node the compiler accepts. */
export type ComposeNode =
  | ComposeToolNode
  | ComposeModelNode
  | ComposeAgentNode
  | ComposeGateNode
  | ComposeMapNode
  | ComposeSetNode
  | ComposeSubagentNode

/** One edge. `from` is a node id or `START`; `to` is a node id or `END`. */
export interface ComposeEdge {
  from: string
  to: string
  when?: Guard
}

/** The strict JSON IR accepted by `langgraph_compose`. */
export interface GraphSpec {
  $schema?: string
  ir: 1
  name?: string
  description?: string
  state: Record<string, StateField>
  nodes: ComposeNode[]
  edges: ComposeEdge[]
  output?: string[]
  maxSteps?: number
}

/** Actions accepted by `langgraph_compose`. */
export type ComposeAction = 'describe' | 'validate' | 'compose' | 'list' | 'get' | 'delete' | 'fork'
