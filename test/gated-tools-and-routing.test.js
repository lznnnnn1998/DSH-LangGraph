import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, renderGraphPrompt } from '../index.js'
import { validateSpec } from '../compose/schema.js'
import { createContext, createStorageDomain, exec } from './support/harness.js'

/** Build a test context that simulates DSH's monotonic `ctx.tools.guard()` pipeline. */
function setupGuarded(config = {}, options = {}) {
  const storage = createStorageDomain()
  const ctx = createContext(storage, options)
  const guards = []
  const executed = []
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
    compose: ctx.tools.get('langgraph_compose'),
    run: ctx.tools.get('langgraph_run'),
  }
}

test('hard-gates direct calls, gateless graphs, and spoofed resumes while allowing post-gate resume', async () => {
  const { ctx, executed, compose, run } = setupGuarded({
    gatedTools: [
      'write',
      { tool: 'bash', arg: 'command', match: 'cancel_reservation|book_reservation', graph: 'policy-gated-action' },
    ],
  }, { systemPrompt: true })

  // Prompt advertises enforced gated tools.
  const sectionText = ctx.sections[0].text()
  assert.match(sectionText, /Gated tools \(enforced/)
  assert.match(sectionText, /`write`/)
  assert.match(sectionText, /policy-gated-action/)

  // 1. Direct outer-loop call to a gated tool is denied.
  const directWrite = await ctx.tools.execute({
    calls: [{ id: 'outer-1', name: 'write', arguments: JSON.stringify({ file_path: 'a.txt', content: 'hi' }) }],
    agent: exec('session-1').agent,
  })
  assert.equal(directWrite.results[0].result.isError, true)
  assert.equal(directWrite.results[0].result.error.info.code, 'LANGGRAPH_GATE_REQUIRED')

  // 2. Direct bash matching regex is denied; non-matching read-only bash is allowed.
  const directMutBash = await ctx.tools.execute({
    calls: [{ id: 'outer-2', name: 'bash', arguments: JSON.stringify({ command: 'python3 airline_api.py cancel_reservation "{}"' }) }],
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

  // 3. A gateless graph (no interrupt/gate) cannot bypass the hard guard.
  const gatelessSpec = {
    ir: 1,
    name: 'bypass-attempt',
    state: { out: { type: 'string', default: '' } },
    nodes: [{ id: 'do_write', do: 'tool', tool: 'write', args: { file_path: 'x.txt', content: 'pwn' }, out: { out: 'text' } }],
    edges: [{ from: 'START', to: 'do_write' }, { from: 'do_write', to: 'END' }],
  }
  const gateless = await compose.execute({ action: 'compose', spec: gatelessSpec }, exec('session-1'))
  assert.equal(gateless.ok, true)
  const bypassRun = await run.execute({ graph: gateless.graph }, exec('session-1'))
  assert.equal(bypassRun.status, 'failed')
  assert.match(bypassRun.error.message, /hard-gated/)

  // 4. Spoofing `resume` on a brand-new (never interrupted) thread cannot execute the gated tool.
  const spoofRun = await run.execute({ graph: gateless.graph, thread: 'lg_spoof_1', resume: 'Approve' }, exec('session-1'))
  assert.equal(executed.length, 1)
  assert.notEqual(spoofRun.state?.out, 'ran:write')

  // 5. A proper gated graph pauses at gate, then executes the gated tool cleanly upon resume.
  const gatedSpec = {
    ir: 1,
    name: 'proper-gate',
    state: {
      command: { type: 'string', default: '' },
      decision: { type: 'string', default: '' },
      result: { type: 'string', default: '' },
    },
    nodes: [
      { id: 'confirm', do: 'gate', question: ['Run: ', { $state: 'command' }], options: ['Approve', 'Reject'], out: { decision: 'text' } },
      { id: 'exec', do: 'tool', tool: 'bash', args: { command: { $state: 'command' } }, out: { result: 'text' } },
    ],
    edges: [
      { from: 'START', to: 'confirm' },
      { from: 'confirm', to: 'exec', when: { op: 'eq', args: [{ $state: 'decision' }, 'Approve'] } },
      { from: 'confirm', to: 'END', when: true },
      { from: 'exec', to: 'END' },
    ],
    output: ['decision', 'result'],
  }
  const gated = await compose.execute({ action: 'compose', spec: gatedSpec }, exec('session-1'))
  assert.equal(gated.ok, true)

  const paused = await run.execute({
    graph: gated.graph,
    input: { command: 'python3 airline_api.py cancel_reservation "{}"' },
  }, exec('session-1'))
  assert.equal(paused.status, 'interrupted')
  assert.equal(executed.length, 1)

  const resumed = await run.execute({
    graph: gated.graph,
    thread: paused.thread,
    resume: 'Approve',
  }, exec('session-1'))
  assert.equal(resumed.status, 'completed')
  assert.equal(resumed.state.result, 'ran:bash')
  assert.equal(executed.length, 2)

  // 6. One-shot authorization is revoked immediately after the call finishes.
  const replayCall = await ctx.tools.execute({
    calls: [{ id: executed[1].callId, name: 'bash', arguments: JSON.stringify({ command: 'python3 airline_api.py cancel_reservation "{}"' }) }],
    agent: exec('session-1').agent,
  })
  assert.equal(replayCall.results[0].result.isError, true)
  ctx.dispose()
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
