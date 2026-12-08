import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../index.js'
import { createContext, createStorageDomain, exec, fixture } from './support/harness.js'

async function setup() {
  const storage = createStorageDomain()
  const ctx = createContext(storage)
  apply(ctx, {
    graphs: [
      { id: 'time-travel', module: fixture('time-travel.js') },
      { id: 'conditional', module: fixture('conditional.js') },
      { id: 'tool-topology', module: fixture('tool-topology.js') },
    ],
  })
  return { ctx, threads: ctx.tools.get('langgraph_threads') }
}

test('topology returns JSON-safe nodes and edges without a thread', async () => {
  const { ctx, threads } = await setup()
  const topology = await threads.execute({ action: 'topology', graph: 'time-travel' }, exec())

  assert.equal(topology.graph, 'time-travel')
  assert.equal(topology.description, 'Increments a value once.')
  assert.deepEqual(topology.input, undefined)
  assert.deepEqual(topology.nodes.map(node => node.id), ['__start__', 'step', '__end__'])
  assert.deepEqual(topology.edges, [
    { source: '__start__', target: 'step' },
    { source: 'step', target: '__end__' },
  ])
  // The response is safe to serialize for a client panel.
  assert.doesNotThrow(() => JSON.stringify(topology))
  ctx.dispose()
})

test('topology compiles a graph whose build resolves a DSH tool without an agent scope', async () => {
  const { ctx, threads } = await setup()
  // The panel has no agent; build-only helpers must not require tool visibility.
  ctx.tools.getAll = () => []

  const topology = await threads.execute({ action: 'topology', graph: 'tool-topology' }, exec())
  assert.equal(topology.graph, 'tool-topology')
  assert.deepEqual(topology.nodes.map(node => node.id), ['__start__', 'report', '__end__'])
  ctx.dispose()
})

test('a run resolves helpers.tools through ctx.tools.getAll', async () => {
  const { ctx } = await setup()
  ctx.tools.getAll = () => [{
    name: 'read',
    description: 'Read a file.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
  }]

  const result = await ctx.tools.get('langgraph_run').execute({ graph: 'tool-topology' }, exec())
  assert.equal(result.status, 'completed')
  assert.equal(result.state.tools, 1)
  ctx.dispose()
})

test('topology names conditional edges and rejects unknown graphs', async () => {
  const { ctx, threads } = await setup()
  const missing = await threads.execute({ action: 'topology', graph: 'nope' }, exec())
  assert.match(missing.error, /unknown graph/)

  const noGraph = await threads.execute({ action: 'topology' }, exec())
  assert.match(noGraph.error, /`graph` is required/)

  const branching = await threads.execute({ action: 'topology', graph: 'conditional' }, exec())
  const conditionalEdges = branching.edges.filter(edge => edge.conditional === true)
  assert.deepEqual(conditionalEdges, [
    { source: 'left', target: 'right', conditional: true },
    { source: 'left', target: '__end__', conditional: true },
  ])
  ctx.dispose()
})

test('topology compiles every shipped built-in graph without llm or tool scopes, with exact conditional targets', async () => {
  const { ctx, threads } = await setup()
  const shipped = [
    'approval-gate',
    'ask-subagent',
    'ask-tools',
    'ask-user',
    'ask-workspace',
    'code-verify',
    'cross-check',
    'fanout-extract',
    'gate-write',
    'multi-draft',
    'scan-report',
    'science-step',
    'think-build-check',
    'typed-report',
  ]
  for (const id of shipped) {
    const topology = await threads.execute({ action: 'topology', graph: id }, exec())
    assert.equal(topology.error, undefined, `${id}: ${topology.error}`)
    assert.equal(topology.graph, id)
    assert.ok(topology.nodes.length >= 3, `${id} has nodes`)
  }
  const gateWrite = await threads.execute({ action: 'topology', graph: 'gate-write' }, exec())
  const approveTargets = gateWrite.edges
    .filter(edge => edge.source === 'approve' && edge.conditional === true)
    .map(edge => edge.target)
    .sort()
  assert.deepEqual(approveTargets, ['skip', 'write'])
  ctx.dispose()
})

test('composed graph topology emits only declared choice and map targets', async () => {
  const { ctx, threads } = await setup()
  const compose = ctx.tools.get('langgraph_compose')
  ctx.tools.getAll = () => [{ name: 'glob' }, { name: 'read' }]
  const spec = {
    ir: 1,
    name: 'exact-topology',
    state: {
      files: { type: 'string[]', default: [] },
      rows: { type: 'string[]', default: [], reducer: 'append' },
      ok: { type: 'boolean', default: false },
    },
    nodes: [
      { id: 'list', do: 'tool', tool: 'glob', args: { pattern: '*.js' }, out: { files: 'lines' } },
      { id: 'read', do: 'map', over: 'files', body: { do: 'tool', tool: 'read', args: { file_path: { $state: 'item' } }, out: { rows: 'text' } } },
      { id: 'check', do: 'set', values: { ok: true } },
      { id: 'done', do: 'set', values: {} },
    ],
    edges: [
      { from: 'START', to: 'list' },
      { from: 'list', to: 'read' },
      { from: 'read', to: 'check' },
      { from: 'check', to: 'done', when: { op: 'eq', args: [{ $state: 'ok' }, true] } },
      { from: 'check', to: 'END', when: true },
      { from: 'done', to: 'END' },
    ],
  }
  const composed = await compose.execute({ action: 'compose', spec }, exec('session-1'))
  assert.equal(composed.ok, true, JSON.stringify(composed.errors))

  const topology = await threads.execute({ action: 'topology', graph: composed.graph }, exec('session-1'))
  const fanoutTargets = topology.edges
    .filter(edge => edge.source === 'read__fanout' && edge.conditional === true)
    .map(edge => edge.target)
  assert.deepEqual(fanoutTargets, ['read'])
  const checkTargets = topology.edges
    .filter(edge => edge.source === 'check' && edge.conditional === true)
    .map(edge => edge.target)
    .sort()
  assert.deepEqual(checkTargets, ['__end__', 'done'])
  ctx.dispose()
})
