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
