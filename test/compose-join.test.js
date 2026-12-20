import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import * as langgraph from '@langchain/langgraph'
import { MemorySaver } from '@langchain/langgraph-checkpoint'
import { analyze, joinProblems } from '../compose/analysis.js'
import { buildSpecGraph } from '../compose/build.js'
import { validateSpec } from '../compose/schema.js'

function fixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/specs/${name}.json`, import.meta.url), 'utf8'))
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * START fans out to a two-step branch (a1 -> a2) and a one-step branch (b1);
 * both meet at `merge`. Without a join, LangGraph would run `merge` twice: once
 * when b1 finishes and again when a2 does.
 */
function unevenSpec({ join = false, after = false } = {}) {
  return {
    ir: 1,
    name: 'uneven-branches',
    state: {
      a: { type: 'string', default: '' },
      b: { type: 'string', default: '' },
      merged: { type: 'string', default: '' },
      tail: { type: 'string', default: '' },
    },
    nodes: [
      { id: 'a1', do: 'set', values: { a: 'pending' } },
      { id: 'a2', do: 'tool', tool: 'read', args: { path: 'a.txt' }, out: { a: 'text' } },
      { id: 'b1', do: 'tool', tool: 'read', args: { path: 'b.txt' }, out: { b: 'text' } },
      {
        id: 'merge',
        do: 'model',
        prompt: ['A=', { $state: 'a' }, ' B=', { $state: 'b' }],
        out: { merged: 'text' },
        ...(join ? { join: true } : {}),
      },
      ...(after ? [{ id: 'after', do: 'set', values: { tail: 'done' } }] : []),
    ],
    edges: [
      { from: 'START', to: 'a1' },
      { from: 'START', to: 'b1' },
      { from: 'a1', to: 'a2' },
      { from: 'a2', to: 'merge' },
      { from: 'b1', to: 'merge' },
      ...(after
        ? [{ from: 'merge', to: 'after' }, { from: 'after', to: 'END' }]
        : [{ from: 'merge', to: 'END' }]),
    ],
  }
}

/** One branch loops (write <-> count) while the other (side) takes one step. */
function loopBranchSpec() {
  return {
    ir: 1,
    state: {
      attempts: { type: 'number', default: 0 },
      draft: { type: 'string', default: '' },
      other: { type: 'string', default: '' },
      done: { type: 'boolean', default: false },
    },
    nodes: [
      { id: 'write', do: 'tool', tool: 'read', args: { path: 'draft.txt' }, out: { draft: 'text' } },
      { id: 'count', do: 'tool', tool: 'count', args: { value: { $state: 'attempts' } }, out: { attempts: 'number' } },
      { id: 'side', do: 'set', values: { other: 'side' } },
      { id: 'merge', do: 'set', values: { done: true } },
    ],
    edges: [
      { from: 'START', to: 'write' },
      { from: 'START', to: 'side' },
      { from: 'write', to: 'count' },
      { from: 'count', to: 'write', when: { op: 'lt', args: [{ $state: 'attempts' }, 3] } },
      { from: 'count', to: 'merge', when: true },
      { from: 'side', to: 'merge' },
      { from: 'merge', to: 'END' },
    ],
    maxSteps: 30,
  }
}

/** A map branch next to a straight branch of `straightSteps` set nodes; both meet at `meet`. */
function mapBranchSpec(straightSteps) {
  const straight = Array.from({ length: straightSteps }, (_, index) => ({
    id: `s${index + 1}`,
    do: 'set',
    values: { note: `s${index + 1}` },
  }))
  return {
    ir: 1,
    state: {
      files: { type: 'string[]', default: ['a.js'] },
      reports: { type: 'string[]', default: [], reducer: 'append' },
      note: { type: 'string', default: '' },
      summary: { type: 'string', default: '' },
    },
    nodes: [
      {
        id: 'read',
        do: 'map',
        over: 'files',
        body: { do: 'tool', tool: 'read', args: { path: { $state: 'item' } }, out: { reports: 'text' } },
      },
      ...straight,
      { id: 'meet', do: 'set', values: { summary: 'met' } },
    ],
    edges: [
      { from: 'START', to: 'read' },
      { from: 'START', to: 's1' },
      ...straight.slice(1).map((node, index) => ({ from: straight[index].id, to: node.id })),
      { from: straight.at(-1).id, to: 'meet' },
      { from: 'read', to: 'meet' },
      { from: 'meet', to: 'END' },
    ],
  }
}

test('rejects parallel branches that reach a node at different steps', () => {
  const result = validateSpec(unevenSpec())
  assert.equal(result.ok, false)
  const problem = result.errors.find(error => error.path === 'nodes.merge')
  assert.ok(problem, JSON.stringify(result.errors))
  assert.match(problem.message, /parallel branches from "START" reach "merge" at different steps/)
  assert.match(problem.message, /via "a1" after 2 steps, via "b1" after 1 step/)
  assert.match(problem.message, /"join": true/)
  assert.equal(problem.expected, 'join: true')
})

test('reports where uneven branches first meet, not every node after it', () => {
  const spec = unevenSpec({ after: true })
  assert.deepEqual(joinProblems(spec, analyze(spec)).map(problem => problem.path), ['nodes.merge'])
})

test('accepts uneven branches that meet at a join', () => {
  const result = validateSpec(unevenSpec({ join: true, after: true }))
  assert.equal(result.ok, true, JSON.stringify(result.errors))
})

test('equal-length branches and choice merges need no join', () => {
  const parallel = validateSpec(fixture('parallel'))
  assert.equal(parallel.ok, true, JSON.stringify(parallel.errors))

  const choice = {
    ir: 1,
    state: {
      pick: { type: 'string', default: 'a' },
      note: { type: 'string', default: '' },
    },
    nodes: [
      { id: 'decide', do: 'set', values: { note: 'decide' } },
      { id: 'p1', do: 'set', values: { note: 'p1' } },
      { id: 'p2', do: 'set', values: { note: 'p2' } },
      { id: 'q', do: 'set', values: { note: 'q' } },
      { id: 'merge', do: 'set', values: { note: 'merge' } },
    ],
    edges: [
      { from: 'START', to: 'decide' },
      { from: 'decide', to: 'p1', when: { op: 'eq', args: [{ $state: 'pick' }, 'a'] } },
      { from: 'decide', to: 'q', when: true },
      { from: 'p1', to: 'p2' },
      { from: 'p2', to: 'merge' },
      { from: 'q', to: 'merge' },
      { from: 'merge', to: 'END' },
    ],
  }
  const result = validateSpec(choice)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
})

test('a branch with a loop needs a join placed after the loop exits', () => {
  const looped = validateSpec(loopBranchSpec())
  assert.equal(looped.ok, false)
  const problem = looped.errors.find(error => error.path === 'nodes.merge')
  assert.ok(problem, JSON.stringify(looped.errors))
  assert.match(problem.message, /via "side" after 1 step, via "write" after a loop/)

  // The loop exits through a choice, so joining `merge` directly is rejected...
  const direct = loopBranchSpec()
  direct.nodes.find(node => node.id === 'merge').join = true
  const directResult = validateSpec(direct)
  assert.ok(directResult.errors.some(error => error.path === 'nodes.merge.join' && /must be unconditional/.test(error.message)),
    JSON.stringify(directResult.errors))

  // ...and the fix sends the exit to one node, then joins that node.
  const fixed = loopBranchSpec()
  fixed.nodes.push({ id: 'finish', do: 'set', values: { draft: 'final' } })
  fixed.edges = fixed.edges.map(edge => (edge.from === 'count' && edge.to === 'merge'
    ? { from: 'count', to: 'finish', when: true }
    : edge))
  fixed.edges.push({ from: 'finish', to: 'merge' })
  fixed.nodes.find(node => node.id === 'merge').join = true
  const fixedResult = validateSpec(fixed)
  assert.equal(fixedResult.ok, true, JSON.stringify(fixedResult.errors))
})

test('a join takes no START input, warns with one input, and needs a boolean', () => {
  const fromStart = unevenSpec({ join: true })
  fromStart.edges.push({ from: 'START', to: 'merge' })
  const startResult = validateSpec(fromStart)
  assert.ok(startResult.errors.some(error => error.path === 'nodes.merge.join' && /cannot take an edge from START/.test(error.message)),
    JSON.stringify(startResult.errors))

  const single = {
    ir: 1,
    state: { note: { type: 'string', default: '' } },
    nodes: [
      { id: 'first', do: 'set', values: { note: 'first' } },
      { id: 'second', do: 'set', values: { note: 'second' }, join: true },
    ],
    edges: [
      { from: 'START', to: 'first' },
      { from: 'first', to: 'second' },
      { from: 'second', to: 'END' },
    ],
  }
  const singleResult = validateSpec(single)
  assert.equal(singleResult.ok, true, JSON.stringify(singleResult.errors))
  assert.ok(singleResult.warnings.some(warning => warning.code === 'join-single-input'))

  const typed = clone(single)
  typed.nodes[1].join = 'yes'
  const typedResult = validateSpec(typed)
  assert.ok(typedResult.errors.some(error => error.path === 'nodes[1].join'), JSON.stringify(typedResult.errors))
})

test('a join input on a loop that avoids the join is rejected; a loop through the join is fine', () => {
  const avoiding = {
    ir: 1,
    state: {
      n: { type: 'number', default: 0 },
      left: { type: 'string', default: '' },
      right: { type: 'string', default: '' },
      out: { type: 'string', default: '' },
    },
    nodes: [
      { id: 'spin', do: 'tool', tool: 'count', args: { value: { $state: 'n' } }, out: { n: 'number' } },
      { id: 'again', do: 'set', values: { left: 'again' } },
      { id: 'other', do: 'set', values: { right: 'other' } },
      { id: 'meet', do: 'set', values: { out: 'met' }, join: true },
    ],
    edges: [
      { from: 'START', to: 'spin' },
      { from: 'START', to: 'other' },
      { from: 'spin', to: 'meet' },
      { from: 'spin', to: 'again' },
      { from: 'again', to: 'spin', when: { op: 'lt', args: [{ $state: 'n' }, 3] } },
      { from: 'again', to: 'END', when: true },
      { from: 'other', to: 'meet' },
      { from: 'meet', to: 'END' },
    ],
    maxSteps: 30,
  }
  const problems = joinProblems(avoiding, analyze(avoiding))
  assert.equal(problems.length, 1, JSON.stringify(problems))
  assert.equal(problems[0].path, 'nodes.meet.join')
  assert.match(problems[0].message, /join input "spin" is on a loop that does not pass through "meet"/)

  const through = {
    ir: 1,
    state: {
      round: { type: 'number', default: 0 },
      a: { type: 'string', default: '' },
      b: { type: 'string', default: '' },
      summary: { type: 'string', default: '' },
    },
    nodes: [
      { id: 'plan', do: 'tool', tool: 'count', args: { value: { $state: 'round' } }, out: { round: 'number' } },
      { id: 'left', do: 'set', values: { a: 'left' } },
      { id: 'right', do: 'set', values: { b: 'right' } },
      { id: 'meet', do: 'set', values: { summary: 'met' }, join: true },
    ],
    edges: [
      { from: 'START', to: 'plan' },
      { from: 'plan', to: 'left' },
      { from: 'plan', to: 'right' },
      { from: 'left', to: 'meet' },
      { from: 'right', to: 'meet' },
      { from: 'meet', to: 'plan', when: { op: 'lt', args: [{ $state: 'round' }, 3] } },
      { from: 'meet', to: 'END', when: true },
    ],
    maxSteps: 30,
  }
  const result = validateSpec(through)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
})

test('a map branch counts its dispatch, items and join as three steps', () => {
  const even = validateSpec(mapBranchSpec(3))
  assert.equal(even.ok, true, JSON.stringify(even.errors))
  const uneven = validateSpec(mapBranchSpec(1))
  assert.equal(uneven.ok, false)
  assert.ok(uneven.errors.some(error => error.path === 'nodes.meet'), JSON.stringify(uneven.errors))
})

test('a join runs once, after both uneven branches', async () => {
  const prompts = []
  const reads = []
  const helpers = {
    async callTool(name, args) {
      assert.equal(name, 'read')
      reads.push(args.path)
      return args.path === 'a.txt' ? 'A' : 'B'
    },
    async callModel(prompt) {
      prompts.push(prompt)
      return { text: 'merged' }
    },
  }
  assert.throws(
    () => buildSpecGraph({ ...langgraph, helpers }, unevenSpec()),
    /reach "merge" at different steps/,
  )
  const compiled = buildSpecGraph({ ...langgraph, helpers }, unevenSpec({ join: true }))
    .compile({ checkpointer: new MemorySaver() })
  const state = await compiled.invoke({}, { configurable: { thread_id: 'join-test' } })
  assert.deepEqual(prompts, ['A=A B=B'], 'the join ran once, with both branches done')
  assert.equal(state.merged, 'merged')
  assert.deepEqual(reads.sort(), ['a.txt', 'b.txt'])
})
