/**
 * Smoke tests for the general-purpose registered graphs.
 *
 * Each test builds a real LangGraph with fake DSH helpers, so the wiring —
 * edges, cycles, Sends, interrupts — is exercised without a model or a host.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as langgraph from '@langchain/langgraph'
import { Command } from '@langchain/langgraph'
import { MemorySaver } from '@langchain/langgraph-checkpoint'

import { build as buildCodeVerify } from '../graphs/code-verify.js'
import { build as buildCrossCheck } from '../graphs/cross-check.js'
import { build as buildFanout } from '../graphs/fanout-extract.js'
import { build as buildGateWrite } from '../graphs/gate-write.js'
import { build as buildMultiDraft } from '../graphs/multi-draft.js'
import { build as buildScienceStep } from '../graphs/science-step.js'
import { build as buildThinkBuild } from '../graphs/think-build-check.js'

function fakeCoder(changes = ['changed the file']) {
  let index = 0
  return {
    async createReactAgent() {
      return {
        async invoke() {
          const text = changes[Math.min(index, changes.length - 1)]
          index += 1
          return { messages: [{ content: text }] }
        },
      }
    },
    chatModel: () => ({}),
    tools: () => [],
  }
}

async function run(graph, input, thread) {
  const compiled = graph.compile({ checkpointer: new MemorySaver() })
  return {
    compiled,
    state: await compiled.invoke(input, { configurable: { thread_id: thread } }),
  }
}

test('code-verify stops as soon as the tests pass', async () => {
  const calls = []
  const helpers = {
    ...fakeCoder(),
    async callTool(name, args) {
      calls.push(args.command)
      return 'all good\n__EXIT:0'
    },
  }
  const { state } = await run(
    await buildCodeVerify({ ...langgraph, helpers }),
    { task: 'add a test', testCommand: 'npm test' },
    'code-verify-pass',
  )
  assert.equal(calls.length, 1)
  assert.equal(state.passed, true)
  assert.equal(state.attempt, 1)
  assert.equal(state.summary, 'passed after 1 attempt(s)')
})

test('code-verify retries a failure up to the budget', async () => {
  const helpers = {
    ...fakeCoder(),
    async callTool() {
      return 'AssertionError\n__EXIT:1'
    },
  }
  const { state } = await run(
    await buildCodeVerify({ ...langgraph, helpers }),
    { task: 'fix it', testCommand: 'npm test', maxAttempts: 2 },
    'code-verify-fail',
  )
  assert.equal(state.attempt, 2)
  assert.equal(state.passed, false)
  assert.match(state.summary, /still failing after 2 attempt/)
  assert.match(state.testOutput, /AssertionError/)
})

test('gate-write writes only after approval', async () => {
  const written = []
  const helpers = {
    async callModel() {
      return { text: '# Draft\n\nBody.' }
    },
    async callTool(name, args) {
      assert.equal(name, 'write')
      written.push(args)
      return 'wrote the file'
    },
  }
  const graph = await buildGateWrite({ ...langgraph, helpers })
  const compiled = graph.compile({ checkpointer: new MemorySaver() })
  const config = { configurable: { thread_id: 'gate-write-approve' } }
  const paused = await compiled.invoke({ brief: 'a draft', path: 'draft.md' }, config)
  assert.ok(paused.__interrupt__ !== undefined, 'the run pauses at the gate')
  assert.equal(written.length, 0)
  const state = await compiled.invoke(new Command({ resume: 'Approve' }), config)
  assert.equal(written.length, 1)
  assert.equal(written[0].file_path, 'draft.md')
  assert.match(written[0].content, /# Draft/)
  assert.equal(state.summary, 'wrote the file')
})

test('gate-write writes nothing when rejected', async () => {
  let writes = 0
  const helpers = {
    async callModel() {
      return { text: '# Draft' }
    },
    async callTool() {
      writes += 1
      return 'wrote'
    },
  }
  const graph = await buildGateWrite({ ...langgraph, helpers })
  const compiled = graph.compile({ checkpointer: new MemorySaver() })
  const config = { configurable: { thread_id: 'gate-write-reject' } }
  await compiled.invoke({ brief: 'a draft', path: 'draft.md' }, config)
  const state = await compiled.invoke(new Command({ resume: 'Reject' }), config)
  assert.equal(writes, 0)
  assert.equal(state.summary, 'rejected; nothing was written')
})

test('fanout-extract maps every file and merges rows in input order', async () => {
  const read = []
  const helpers = {
    async callTool(name, args) {
      if (name === 'glob') return 'notes/b.md\nnotes/a.md\n'
      if (name === 'read') {
        read.push(args.file_path)
        return `body of ${args.file_path}`
      }
      if (name === 'write') return `wrote ${args.content.split('\n').length} lines to ${args.file_path}`
      throw new Error(`unexpected tool ${name}`)
    },
    async callModel(prompt) {
      const file = /FILE (notes\/[a-z]\.md)/.exec(prompt)?.[1] ?? 'unknown'
      return { text: `{"topic":"topic of ${file}"}` }
    },
  }
  const { state } = await run(
    await buildFanout({ ...langgraph, helpers }),
    { pattern: 'notes/*.md', question: 'What is the topic?', fields: ['topic'], outPath: 'table.md' },
    'fanout-extract-test',
  )
  assert.deepEqual(read.sort(), ['notes/a.md', 'notes/b.md'])
  assert.equal(state.rows.length, 2)
  assert.match(state.table, /\| file \| topic \|/)
  assert.match(state.table, /notes\/a\.md \| topic of notes\/a\.md/)
  assert.ok(state.table.indexOf('notes/a.md') < state.table.indexOf('notes/b.md'), 'rows follow file order')
  assert.match(state.summary, /wrote .* table\.md/)
})

test('fanout-extract handles an empty match set', async () => {
  const helpers = {
    async callTool(name) {
      if (name === 'glob') return ''
      throw new Error(`unexpected tool ${name}`)
    },
  }
  const { state } = await run(
    await buildFanout({ ...langgraph, helpers }),
    { pattern: 'nothing/*.md', question: 'What is the topic?' },
    'fanout-extract-empty',
  )
  assert.equal(state.files.length, 0)
  assert.equal(state.summary, 'no files matched')
})

test('fanout-extract records one unreadable file instead of failing the run', async () => {
  const helpers = {
    async callTool(name, args) {
      if (name === 'glob') return 'notes/a.md\nnotes/b.md\n'
      if (name === 'read') {
        if (String(args.file_path).includes('b.md')) throw new Error('EACCES')
        return 'body'
      }
      if (name === 'write') return 'wrote the table'
      throw new Error(`unexpected tool ${name}`)
    },
    async callModel() {
      return { text: '{"topic":"t"}' }
    },
  }
  const { state } = await run(
    await buildFanout({ ...langgraph, helpers }),
    { pattern: 'notes/*.md', question: 'What is the topic?', fields: ['topic'] },
    'fanout-extract-error',
  )
  assert.equal(state.rows.length, 2)
  const failed = state.rows.find(row => String(row.file).includes('b.md'))
  assert.equal(failed.error, 'EACCES')
  assert.match(state.table, /\| file \| topic \| error \|/)
  assert.match(state.summary, /wrote the table/)
})

test('think-build-check reasons first and stops when the tests pass', async () => {
  const helpers = {
    ...fakeCoder(),
    async callModel() {
      return { text: 'the empty input is the trap' }
    },
    async callTool(name) {
      assert.equal(name, 'bash')
      return 'ok\n__EXIT:0'
    },
  }
  const { state } = await run(
    await buildThinkBuild({ ...langgraph, helpers }),
    { task: 'build it', testCommand: 'npm test' },
    'think-build-pass',
  )
  assert.equal(state.passed, true)
  assert.equal(state.round, 1)
  assert.match(state.note, /empty input/)
  assert.equal(state.summary, 'passed after 1 round(s)')
})

test('think-build-check repairs with the failure in view', async () => {
  let checks = 0
  const helpers = {
    ...fakeCoder(),
    async callModel() {
      return { text: 'a note' }
    },
    async callTool() {
      checks += 1
      return checks === 1 ? 'boom\n__EXIT:1' : 'ok\n__EXIT:0'
    },
  }
  const { state } = await run(
    await buildThinkBuild({ ...langgraph, helpers }),
    { task: 'build it', testCommand: 'npm test', maxRounds: 2 },
    'think-build-repair',
  )
  assert.equal(checks, 2)
  assert.equal(state.round, 2)
  assert.equal(state.passed, true)
})

test('cross-check stops when the two implementations agree', async () => {
  const helpers = {
    ...fakeCoder(),
    async callModel() {
      return { text: 'random inputs should include a single element' }
    },
    async callTool() {
      return 'agree\n__EXIT:0'
    },
  }
  const { state } = await run(
    await buildCrossCheck({ ...langgraph, helpers }),
    { task: 'sum a list' },
    'cross-check-agree',
  )
  assert.equal(state.passed, true)
  assert.equal(state.round, 1)
  assert.match(state.summary, /agree after 1 round/)
})

test('multi-draft keeps the first candidate the tests accept', async () => {
  const commands = []
  const helpers = {
    ...fakeCoder(),
    async callTool(name, args) {
      commands.push(args.command)
      // first candidate fails, second passes
      return commands.length === 1 ? 'wrong\n__EXIT:1' : '__EXIT:0'
    },
  }
  const { state } = await run(
    await buildMultiDraft({ ...langgraph, helpers }),
    { task: 'build it', testCommand: 'python3 check.py {candidate}', drafts: 3 },
    'multi-draft-pass',
  )
  assert.equal(commands.length, 2)
  assert.match(commands[0], /candidate-1\.py/)
  assert.match(commands[1], /candidate-2\.py/)
  assert.equal(state.attempt, 2)
  assert.equal(state.passed, true)
  assert.equal(state.winner, 'candidate-2.py')
  assert.equal(state.summary, 'candidate candidate-2.py passed')
})

test('multi-draft copies the winner only when a target is named', async () => {
  const commands = []
  const helpers = {
    ...fakeCoder(),
    async callTool(name, args) {
      commands.push(args.command)
      return '__EXIT:0'
    },
  }
  const { state } = await run(
    await buildMultiDraft({ ...langgraph, helpers }),
    { task: 'build it', testCommand: 'python3 check.py {candidate}', drafts: 2, targetFile: 'solution.py' },
    'multi-draft-copy',
  )
  assert.equal(commands.length, 2)
  assert.match(commands[1], /cp -f -- 'candidate-1\.py' 'solution\.py'/)
  assert.equal(state.summary, 'candidate candidate-1.py passed and was copied to solution.py')
})

test('multi-draft safely single-quotes targetFile and reports a failed copy', async () => {
  const commands = []
  const helpers = {
    ...fakeCoder(),
    async callTool(name, args) {
      commands.push(args.command)
      return commands.length === 1 ? '__EXIT:0' : 'cp: permission denied\n__EXIT:1'
    },
  }
  await assert.rejects(
    run(
      await buildMultiDraft({ ...langgraph, helpers }),
      { task: 'build it', testCommand: 'python3 check.py {candidate}', drafts: 1, targetFile: "$(touch pwned)'s.py" },
      'multi-draft-copy-fail',
    ),
    /failed to copy candidate-1\.py/,
  )
  assert.equal(commands.length, 2)
  assert.ok(commands[1].includes("'$(touch pwned)'\\''s.py'"), `expected single-quoted path, got: ${commands[1]}`)
})

test('multi-draft refuses a test command without the candidate placeholder', async () => {
  let calls = 0
  const helpers = {
    ...fakeCoder(),
    async callTool() {
      calls += 1
      return '__EXIT:0'
    },
  }
  const { state } = await run(
    await buildMultiDraft({ ...langgraph, helpers }),
    { task: 'build it', testCommand: 'npm test', drafts: 3 },
    'multi-draft-guard',
  )
  assert.equal(calls, 0, 'a command that never reads the candidate is not run')
  assert.equal(state.passed, false)
  assert.match(state.summary, /no candidate passed/)
})

test('science-step derives, checks, and repairs', async () => {
  let checks = 0
  const helpers = {
    ...fakeCoder(),
    async callModel() {
      return { text: 'zero temperature must give the analytic limit' }
    },
    async callTool() {
      checks += 1
      return checks === 1 ? 'limit failed\n__EXIT:1' : 'limit holds\n__EXIT:0'
    },
  }
  const { state } = await run(
    await buildScienceStep({ ...langgraph, helpers }),
    { task: 'implement the thermostat step' },
    'science-step-repair',
  )
  assert.equal(checks, 2)
  assert.equal(state.round, 2)
  assert.equal(state.passed, true)
  assert.equal(state.summary, 'the check holds after 2 round(s)')
})
