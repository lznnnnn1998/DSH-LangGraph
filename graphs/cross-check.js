/**
 * Two implementations, one judge.
 *
 * Some work can be checked against a slow, obvious version of itself: an
 * algorithm against brute force, a parser against a regex, a numerical method
 * against an analytic case. This graph has one role write that reference and a
 * scrambler that throws awkward inputs at both, and another role solve the task
 * properly. The reference is a judge, not a draft to copy.
 */

/** Graph id used by the `langgraph_run` tool. */
export const id = 'cross-check'

/** One-line description shown when the agent lists graphs. */
export const description = 'Build a slow reference and a random-input scrambler, solve the task independently, and repair until the two agree.'

/** DSH tools this graph needs; the run fails when one is not visible. */
export const tools = ['read', 'write', 'bash', 'glob']

/** JSON Schema of the initial state, shown when the agent lists graphs. */
export const input = {
  type: 'object',
  properties: {
    task: { type: 'string', description: 'What to build or answer, and where the answer goes.' },
    checkCommand: { type: 'string', description: 'The scrambler to run; defaults to "python3 check.py".' },
    rounds: { type: 'integer', minimum: 1, maximum: 6, description: 'Repair rounds after a disagreement; default 3.' },
  },
  required: ['task'],
  additionalProperties: false,
}

/** Flatten a chat message's content to text. */
function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(part => (part?.type === 'text' ? part.text : '')).join('')
  return String(content ?? '')
}

/**
 * Build the graph.
 * @param {object} api - LangGraph API plus `helpers` bound to one run.
 * @returns {Promise<object>} an uncompiled StateGraph.
 */
export async function build({ StateGraph, Annotation, START, END, helpers }) {
  const State = Annotation.Root({
    task: Annotation({ reducer: (_, next) => next, default: () => '' }),
    checkCommand: Annotation({ reducer: (_, next) => next, default: () => 'python3 check.py' }),
    rounds: Annotation({ reducer: (_, next) => next, default: () => 3 }),
    round: Annotation({ reducer: (_, next) => next, default: () => 0 }),
    note: Annotation({ reducer: (_, next) => next, default: () => '' }),
    checkOutput: Annotation({ reducer: (_, next) => next, default: () => '' }),
    passed: Annotation({ reducer: (_, next) => next, default: () => false }),
    summary: Annotation({ reducer: (_, next) => next, default: () => '' }),
  })
  const reference = await helpers.createReactAgent({
    llm: helpers.chatModel({ temperature: 0 }),
    tools: helpers.tools(['read', 'write', 'bash', 'glob']),
    prompt: 'You write the honest, slow version. Clarity beats speed: a reader should be able to '
      + 'see why it is correct. Also write the scrambler that feeds both programs awkward inputs — '
      + 'empty, tiny, huge, duplicated, out of order — and exits non-zero the moment they disagree. '
      + 'You are the judge, not a contestant.',
  })
  const solver = await helpers.createReactAgent({
    llm: helpers.chatModel({ temperature: 0 }),
    tools: helpers.tools(['read', 'write', 'bash', 'glob']),
    prompt: 'You solve the task your own way. The reference in the workspace is there to judge you, '
      + 'not to be copied; an independent second implementation is the whole point. '
      + 'When the scrambler finds a disagreement, decide which side is wrong before you edit.',
  })
  return new StateGraph(State)
    .addNode('frame', async state => {
      const thought = await helpers.callModel(
        `A slow reference and a scrambler will be written for this task.\n\n${state.task}\n\n`
        + 'Say what the slow version should compute, what shape a random input has, and which '
        + 'input classes are most likely to expose a disagreement. Keep it short; no code.',
        { temperature: 0 },
      )
      return { note: thought.text.trim() }
    })
    .addNode('reference', async state => {
      const result = await reference.invoke({
        messages: [['human', `Task:\n${state.task}\n\nA note on the inputs:\n${state.note}\n\n`
          + 'Write oracle.py (the slow, correct version) and check.py (the scrambler) in the workspace. '
          + 'check.py must run the task program and oracle.py on the same generated input and exit non-zero on any disagreement.']],
      })
      const messages = result.messages ?? []
      return { summary: textOf(messages[messages.length - 1]).trim() }
    })
    .addNode('solve', async state => {
      const failure = state.checkOutput.trim() === '' ? '' : `\n\nThey disagreed:\n${state.checkOutput.slice(-2000)}`
      const result = await solver.invoke({
        messages: [['human', `Task:\n${state.task}${failure}\n\nRound ${state.round + 1} of ${state.rounds}.`]],
      })
      const messages = result.messages ?? []
      return { round: state.round + 1, checkOutput: '', summary: textOf(messages[messages.length - 1]).trim() }
    })
    .addNode('differ', async state => {
      const output = await helpers.callTool('bash', { command: `(${state.checkCommand}) 2>&1; echo "__EXIT:$?"` })
      const exit = /__EXIT:(\d+)\s*$/.exec(output)
      return {
        checkOutput: output.replace(/__EXIT:\d+\s*$/, '').trim(),
        passed: exit?.[1] === '0',
      }
    })
    .addNode('report', async state => ({
      summary: state.passed
        ? `the two implementations agree after ${state.round} round(s)`
        : `still disagreeing after ${state.round} round(s); both sides and the last disagreement are in the thread`,
    }))
    .addEdge(START, 'frame')
    .addEdge('frame', 'reference')
    .addEdge('reference', 'solve')
    .addEdge('solve', 'differ')
    .addConditionalEdges('differ', state => (state.passed || state.round >= state.rounds ? 'report' : 'solve'), ['report', 'solve'])
    .addEdge('report', END)
}
