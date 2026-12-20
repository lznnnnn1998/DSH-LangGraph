import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, renderGraphPrompt } from '../index.js'
import { validateSpec } from '../compose/schema.js'
import { createContext, createStorageDomain, exec } from './support/harness.js'

/**
 * Build a test context that simulates DSH's monotonic `ctx.tools.guard()` pipeline.
 * `options.answer` stands in for the human at `ask_user_question`: a label, or a
 * function of the question returning one (undefined skips). Without it the
 * session has no question card and the tool fails.
 */
function setupGuarded(config = {}, options = {}) {
  const storage = createStorageDomain()
  const ctx = createContext(storage, options)
  const guards = []
  const executed = []
  const questions = []
  ctx.tools.guard = (fn) => {
    guards.push(fn)
    return () => {
      const idx = guards.indexOf(fn)
      if (idx >= 0) guards.splice(idx, 1)
    }
  }
  ctx.tools.getAll = () => [{ name: 'read' }, { name: 'write' }, { name: 'bash' }]
  ctx.tools.execute = async ({ calls, agent }) => {
    const results = []
    for (const call of calls) {
      const parsedArgs = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments
      const execution = { callId: call.id, name: call.name, arguments: parsedArgs, agent }
      let denial
      for (const guard of guards) {
        denial = guard(execution)
        if (denial !== undefined) break
      }
      if (denial !== undefined) {
        const reason = typeof denial === 'string' ? denial : denial.reason
        results.push({
          result: {
            isError: true,
            content: [{ type: 'text', text: reason }],
            ...(typeof denial === 'object' && denial.info !== undefined ? { error: { info: denial.info } } : {}),
          },
        })
        continue
      }
      if (call.name === 'ask_user_question') {
        const question = parsedArgs.questions[0]
        questions.push(question)
        if (options.answer === undefined) {
          results.push({ result: { isError: true, content: [{ type: 'text', text: 'ask_user_question is not available' }] } })
          continue
        }
        const label = typeof options.answer === 'function' ? options.answer(question) : options.answer
        const answers = [{ id: question.id, selected: label === undefined ? [] : [label] }]
        results.push({ result: { isError: false, content: [{ type: 'text', text: JSON.stringify({ answers }) }] } })
        continue
      }
      executed.push({ name: call.name, args: parsedArgs, callId: call.id })
      results.push({ result: { isError: false, content: [{ type: 'text', text: `ran:${call.name}` }] } })
    }
    return { results }
  }
  apply(ctx, { prompt: options.systemPrompt === true, ui: false, ...config })
  return {
    ctx,
    guards,
    executed,
    questions,
    compose: ctx.tools.get('langgraph_compose'),
    run: ctx.tools.get('langgraph_run'),
    threads: ctx.tools.get('langgraph_threads'),
  }
}

/** A graph that calls `write` once, with fixed arguments and no gate. */
const writeOnceSpec = {
  ir: 1,
  name: 'write-once',
  state: { out: { type: 'string', default: '' } },
  nodes: [{ id: 'do_write', do: 'tool', tool: 'write', args: { file_path: 'x.txt', content: 'pwn' }, out: { out: 'text' } }],
  edges: [{ from: 'START', to: 'do_write' }, { from: 'do_write', to: 'END' }],
}

/** Gate, then run `state.command` through bash `runs` times. */
function gatedBashSpec(runs = 1) {
  const execs = Array.from({ length: runs }, (_, index) => ({
    id: `exec${index + 1}`,
    do: 'tool',
    tool: 'bash',
    args: { command: { $state: 'command' } },
    out: { result: 'text' },
  }))
  return {
    ir: 1,
    name: `gated-bash-${runs}`,
    state: {
      command: { type: 'string', default: '' },
      decision: { type: 'string', default: '' },
      result: { type: 'string', default: '' },
    },
    nodes: [
      { id: 'confirm', do: 'gate', question: ['Run: ', { $state: 'command' }], options: ['Approve', 'Reject'], out: { decision: 'text' } },
      ...execs,
    ],
    edges: [
      { from: 'START', to: 'confirm' },
      { from: 'confirm', to: 'exec1', when: { op: 'eq', args: [{ $state: 'decision' }, 'Approve'] } },
      { from: 'confirm', to: 'END', when: true },
      ...execs.slice(1).map((node, index) => ({ from: execs[index].id, to: node.id })),
      { from: execs.at(-1).id, to: 'END' },
    ],
    output: ['decision', 'result'],
  }
}

const CANCEL = 'python3 airline_api.py cancel_reservation "{}"'

test('ask mode: the user approves each exact gated call; a resumed gate authorizes nothing', async () => {
  const answers = []
  const { ctx, executed, questions, compose, run } = setupGuarded({
    gatedTools: [
      'write',
      { tool: 'bash', arg: 'command', match: 'cancel_reservation|book_reservation', graph: 'policy-gated-action' },
    ],
  }, { systemPrompt: true, answer: () => answers.shift() })

  // The prompt describes per-call approval.
  const sectionText = ctx.sections[0].text()
  assert.match(sectionText, /Gated tools \(a runtime guard blocks direct calls; call them from a LangGraph graph/)
  assert.match(sectionText, /`write`/)
  assert.match(sectionText, /policy-gated-action/)

  // 1. Direct outer-loop calls to a gated tool are refused; read-only bash is not gated.
  const directWrite = await ctx.tools.execute({
    calls: [{ id: 'outer-1', name: 'write', arguments: JSON.stringify({ file_path: 'a.txt', content: 'hi' }) }],
    agent: exec('session-1').agent,
  })
  assert.equal(directWrite.results[0].result.isError, true)
  assert.equal(directWrite.results[0].result.error.info.code, 'LANGGRAPH_GATE_REQUIRED')
  assert.match(directWrite.results[0].result.content[0].text, /approves each exact call/)

  const directMutBash = await ctx.tools.execute({
    calls: [{ id: 'outer-2', name: 'bash', arguments: JSON.stringify({ command: CANCEL }) }],
    agent: exec('session-1').agent,
  })
  assert.equal(directMutBash.results[0].result.isError, true)
  assert.match(directMutBash.results[0].result.content[0].text, /policy-gated-action/)

  const directReadBash = await ctx.tools.execute({
    calls: [{ id: 'outer-3', name: 'bash', arguments: JSON.stringify({ command: 'python3 airline_api.py get_user_details "{}"' }) }],
    agent: exec('session-1').agent,
  })
  assert.equal(directReadBash.results[0].result.isError, false)
  assert.equal(executed.length, 1)

  // 2. A graph's gated call asks the user about the exact call; "Reject" blocks it.
  const writeOnce = await compose.execute({ action: 'compose', spec: writeOnceSpec }, exec('session-1'))
  assert.equal(writeOnce.ok, true)
  answers.push('Reject')
  const rejected = await run.execute({ graph: writeOnce.graph }, exec('session-1'))
  assert.equal(rejected.status, 'failed')
  assert.match(rejected.error.message, /gated tool "write" was not run: the user did not approve it/)
  assert.equal(executed.length, 1)
  assert.equal(questions.length, 1)
  assert.match(questions[0].question, /wants to call the gated tool `write`/)
  assert.match(questions[0].question, /"file_path": "x\.txt"/)
  assert.match(questions[0].question, /"content": "pwn"/)
  assert.deepEqual(questions[0].options.map(option => option.label), ['Approve', 'Reject'])

  // 3. "Approve" runs exactly that call, once.
  answers.push('Approve')
  const approved = await run.execute({ graph: writeOnce.graph }, exec('session-1'))
  assert.equal(approved.status, 'completed')
  assert.equal(approved.state.out, 'ran:write')
  assert.equal(executed.length, 2)
  assert.deepEqual(executed[1].args, { file_path: 'x.txt', content: 'pwn' })
  const replay = await ctx.tools.execute({
    calls: [{ id: executed[1].callId, name: 'write', arguments: JSON.stringify({ file_path: 'x.txt', content: 'pwn' }) }],
    agent: exec('session-1').agent,
  })
  assert.equal(replay.results[0].result.isError, true)

  // 4. Resuming a gate with "Approve" is the model's answer, not the user's: the gated
  //    call after it still goes to the user, and their "Reject" stops it.
  const gated = await compose.execute({ action: 'compose', spec: gatedBashSpec() }, exec('session-1'))
  assert.equal(gated.ok, true)
  const paused = await run.execute({ graph: gated.graph, input: { command: CANCEL } }, exec('session-1'))
  assert.equal(paused.status, 'interrupted')
  answers.push('Reject')
  const resumed = await run.execute({ graph: gated.graph, thread: paused.thread, resume: 'Approve' }, exec('session-1'))
  assert.equal(resumed.status, 'failed')
  assert.equal(executed.length, 2)
  assert.match(questions.at(-1).question, /cancel_reservation/)
  ctx.dispose()
})

test('ask mode fails closed when the session has no question card', async () => {
  const { ctx, executed, questions, compose, run } = setupGuarded({ gatedTools: ['write'] })
  const writeOnce = await compose.execute({ action: 'compose', spec: writeOnceSpec }, exec('session-1'))
  assert.equal(writeOnce.ok, true)
  const result = await run.execute({ graph: writeOnce.graph }, exec('session-1'))
  assert.equal(result.status, 'failed')
  assert.match(result.error.message, /the approval question could not be asked/)
  assert.match(result.error.message, /gateApproval/)
  assert.equal(questions.length, 1)
  assert.equal(executed.length, 0)
  ctx.dispose()
})

test('resume mode: one untouched paused gate allows one gated call', async () => {
  const { ctx, executed, questions, compose, run, threads } = setupGuarded({
    gatedTools: [{ tool: 'bash', arg: 'command', match: 'cancel_reservation' }],
    gateApproval: 'resume',
  }, { systemPrompt: true })
  assert.match(ctx.sections[0].text(), /resume the paused thread only with the user's actual answer/)

  // A resume on a thread that never paused authorizes nothing.
  const gateless = await compose.execute({
    action: 'compose',
    spec: {
      ir: 1,
      name: 'gateless-bash',
      state: { result: { type: 'string', default: '' } },
      nodes: [{ id: 'exec', do: 'tool', tool: 'bash', args: { command: CANCEL }, out: { result: 'text' } }],
      edges: [{ from: 'START', to: 'exec' }, { from: 'exec', to: 'END' }],
    },
  }, exec('session-1'))
  assert.equal(gateless.ok, true)
  const plain = await run.execute({ graph: gateless.graph }, exec('session-1'))
  assert.equal(plain.status, 'failed')
  assert.match(plain.error.message, /resume the paused thread with their answer/)
  const spoof = await run.execute({ graph: gateless.graph, thread: 'lg_spoof_1', resume: 'Approve' }, exec('session-1'))
  assert.notEqual(spoof.state?.result, 'ran:bash')
  assert.equal(executed.length, 0)

  // A real pause, resumed, runs the first gated call; a second gated call in the same run is refused.
  const twice = await compose.execute({ action: 'compose', spec: gatedBashSpec(2) }, exec('session-1'))
  assert.equal(twice.ok, true)
  const paused = await run.execute({ graph: twice.graph, input: { command: CANCEL } }, exec('session-1'))
  assert.equal(paused.status, 'interrupted')
  const resumed = await run.execute({ graph: twice.graph, thread: paused.thread, resume: 'Approve' }, exec('session-1'))
  assert.equal(resumed.status, 'failed')
  assert.equal(resumed.failedNode, 'exec2')
  assert.equal(executed.length, 1)
  assert.equal(executed[0].args.command, CANCEL)

  // Editing the paused thread changes what the user was asked about, so the resume
  // that follows carries no approval.
  const once = await compose.execute({ action: 'compose', spec: gatedBashSpec(1) }, exec('session-1'))
  assert.equal(once.ok, true)
  const pausedAgain = await run.execute({ graph: once.graph, input: { command: CANCEL } }, exec('session-1'))
  assert.equal(pausedAgain.status, 'interrupted')
  const edited = await threads.execute({
    action: 'edit',
    graph: once.graph,
    thread: pausedAgain.thread,
    values: { command: 'python3 airline_api.py cancel_reservation "{\\"all\\": true}"' },
  }, exec('session-1'))
  assert.equal(edited.error, undefined, edited.error)
  const afterEdit = await run.execute({ graph: once.graph, thread: pausedAgain.thread, resume: 'Approve' }, exec('session-1'))
  assert.notEqual(afterEdit.state?.result, 'ran:bash')
  assert.equal(executed.length, 1)

  // The approval card is never shown in resume mode.
  assert.equal(questions.length, 0)
  ctx.dispose()
})

test('rejects an unknown gateApproval, gating ask_user_question, and gating without guards', () => {
  assert.throws(() => setupGuarded({ gatedTools: ['write'], gateApproval: 'model' }), /config\.gateApproval must be "ask" or "resume"/)
  assert.throws(() => setupGuarded({ gatedTools: ['ask_user_question'] }), /cannot gate ask_user_question/)
  assert.throws(() => setupGuarded({ gatedTools: [{ tool: 'ask_user_question', match: '.' }] }), /cannot gate ask_user_question/)
  const unguarded = createContext(createStorageDomain())
  assert.throws(() => apply(unguarded, { prompt: false, ui: false, gatedTools: ['write'] }), /needs DSH tool guards/)
})

test('forwards per-node provider, model, and reasoningEffort overrides on model, agent, and map nodes', async () => {
  const seenRoutes = []
  const storage = createStorageDomain()
  const ctx = createContext(storage)
  const llm = {
    async *stream(req) {
      seenRoutes.push({ provider: req.provider, model: req.model, reasoningEffort: req.reasoningEffort })
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const origGet = ctx.get.bind(ctx)
  ctx.get = (service) => {
    if (service === 'llm') return llm
    if (service === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' }) }
    return origGet(service)
  }
  apply(ctx, { prompt: false, ui: false, trace: false })
  ctx.tools.getAll = () => []

  const spec = {
    ir: 1,
    name: 'routed-nodes',
    state: {
      items: { type: 'string[]', default: ['a', 'b'] },
      extracted: { type: 'string[]', default: [], reducer: 'append' },
      summary: { type: 'string', default: '' },
      final: { type: 'string', default: '' },
    },
    nodes: [
      {
        id: 'extract',
        do: 'map',
        over: 'items',
        body: { do: 'model', reasoningEffort: 'low', prompt: ['item ', { $state: 'item' }], out: { extracted: 'text' } },
      },
      {
        id: 'judge',
        do: 'model',
        model: 'deepseek-reasoner',
        reasoningEffort: 'medium',
        prompt: ['judge ', { $state: 'extracted' }],
        out: { summary: 'text' },
      },
      {
        id: 'finish',
        do: 'agent',
        provider: 'custom-provider',
        model: 'custom-model',
        reasoningEffort: 'low',
        tools: [],
        prompt: ['wrap ', { $state: 'summary' }],
        out: { final: 'text' },
      },
    ],
    edges: [
      { from: 'START', to: 'extract' },
      { from: 'extract', to: 'judge' },
      { from: 'judge', to: 'finish' },
      { from: 'finish', to: 'END' },
    ],
    output: ['final'],
  }

  const valid = validateSpec(spec, { tools: [] })
  assert.equal(valid.ok, true, JSON.stringify(valid.errors))

  const composed = await ctx.tools.get('langgraph_compose').execute({ action: 'compose', spec }, exec('session-1'))
  assert.equal(composed.ok, true)
  const ran = await ctx.tools.get('langgraph_run').execute({ graph: composed.graph }, exec('session-1'))
  assert.equal(ran.status, 'completed')
  assert.equal(ran.report.usage.modelCalls, 4)

  // Two map items used default model + reasoningEffort "low"
  assert.deepEqual(seenRoutes.slice(0, 2), [
    { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'low' },
    { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'low' },
  ])
  // Judge overrode model and reasoningEffort
  assert.deepEqual(seenRoutes[2], { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'medium' })
  // Agent overrode provider, model, and reasoningEffort
  assert.deepEqual(seenRoutes[3], { provider: 'custom-provider', model: 'custom-model', reasoningEffort: 'low' })

  // Invalid empty reasoningEffort is rejected by schema validator
  const bad = structuredClone(spec)
  bad.nodes[1].reasoningEffort = '   '
  assert.equal(validateSpec(bad, { tools: [] }).ok, false)
  ctx.dispose()
})

test('filters bundled graphs through config.builtinGraphs', async () => {
  const none = setupGuarded({ builtinGraphs: false })
  const listedNone = await none.run.execute({}, exec('session-1'))
  assert.match(listedNone.answer, /No LangGraph graph is registered/)
  none.ctx.dispose()

  const subset = setupGuarded({ builtinGraphs: ['gate-write'] })
  const listedSubset = await subset.run.execute({}, exec('session-1'))
  assert.match(listedSubset.answer, /gate-write/)
  assert.doesNotMatch(listedSubset.answer, /science-step/)
  subset.ctx.dispose()
})

test('rejects invalid config.gatedTools regexes eagerly at apply time', () => {
  assert.throws(() => setupGuarded({ gatedTools: [{ tool: 'bash', match: '[unclosed' }] }), SyntaxError)
  assert.equal(typeof renderGraphPrompt(new Map(), true, [{ tool: 'write' }]), 'string')
})
