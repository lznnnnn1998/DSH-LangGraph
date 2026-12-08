/**
 * One scientific step: derive, write your own check, implement, repair.
 *
 * Numerical code rarely comes with tests. The honest substitute is a limiting
 * case or an invariant the author can defend: zero temperature, a unit cell
 * that must preserve mass, a matrix that must stay orthogonal. This graph asks
 * for that check before the implementation, then holds the implementation to
 * it.
 */

/** Graph id used by the `langgraph_run` tool. */
export const id = 'science-step'

/** One-line description shown when the agent lists graphs. */
export const description = 'Derive what a numerical routine must satisfy, write an honest check for it, implement, and repair until the check holds.'

/** DSH tools this graph needs; the run fails when one is not visible. */
export const tools = ['read', 'write', 'bash', 'glob']

/** JSON Schema of the initial state, shown when the agent lists graphs. */
export const input = {
  type: 'object',
  properties: {
    task: { type: 'string', description: 'The step: its function header, physics and interface.' },
    testCommand: { type: 'string', description: 'Runs the check; defaults to "python3 check.py".' },
    targetFile: { type: 'string', description: 'The file the implementation goes in; defaults to step.py.' },
    maxRounds: { type: 'integer', minimum: 1, maximum: 6, description: 'Implement-and-repair rounds; default 3.' },
  },
  required: ['task'],
  additionalProperties: false,
}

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
    testCommand: Annotation({ reducer: (_, next) => next, default: () => 'python3 check.py' }),
    targetFile: Annotation({ reducer: (_, next) => next, default: () => 'step.py' }),
    maxRounds: Annotation({ reducer: (_, next) => next, default: () => 3 }),
    round: Annotation({ reducer: (_, next) => next, default: () => 0 }),
    note: Annotation({ reducer: (_, next) => next, default: () => '' }),
    checkOutput: Annotation({ reducer: (_, next) => next, default: () => '' }),
    passed: Annotation({ reducer: (_, next) => next, default: () => false }),
    summary: Annotation({ reducer: (_, next) => next, default: () => '' }),
  })
  const author = await helpers.createReactAgent({
    llm: helpers.chatModel({ temperature: 0 }),
    tools: helpers.tools(['read', 'write', 'bash', 'glob']),
    prompt: 'You write check.py for a numerical routine that does not exist yet. '
      + 'It must test something you can defend without the reference answer: a limiting case with a '
      + 'closed form, a conservation law, a symmetry, an identity. Keep it small and honest.',
  })
  const builder = await helpers.createReactAgent({
    llm: helpers.chatModel({ temperature: 0 }),
    tools: helpers.tools(['read', 'write', 'bash', 'glob']),
    prompt: 'You implement one numerical step. The check is a colleague\'s expectation, not the whole '
      + 'truth: if you believe the check is wrong, fix the check and say why. Say in one line what the '
      + 'implementation promises.',
  })
  return new StateGraph(State)
    .addNode('derive', async state => {
      const thought = await helpers.callModel(
        `Derive what this step must satisfy.\n\n${state.task}\n\n`
        + 'What are the units and limits? Is there a case with a known closed form, a conservation '
        + 'law, or a symmetry? Where would a plausible implementation go wrong? Write a short note to '
        + 'the person who will implement and test this; no code.',
        { temperature: 0 },
      )
      return { note: thought.text.trim() }
    })
    .addNode('checkwrite', async state => {
      const result = await author.invoke({
        messages: [['human', `Step:\n${state.task}\n\nYour colleague's note:\n${state.note}\n\n`
          + 'Write check.py in the workspace; it should import the target file when it exists.']],
      })
      const messages = result.messages ?? []
      return { summary: textOf(messages[messages.length - 1]).trim() }
    })
    .addNode('implement', async state => {
      const failure = state.checkOutput.trim() === '' ? '' : `\n\nThe check said:\n${state.checkOutput.slice(-2000)}`
      const result = await builder.invoke({
        messages: [['human', `Step:\n${state.task}\n\nImplement it in ${state.targetFile}. `
          + `The note and check.py are in the workspace.${failure}\n\nRound ${state.round + 1} of ${state.maxRounds}.`]],
      })
      const messages = result.messages ?? []
      return { round: state.round + 1, checkOutput: '', summary: textOf(messages[messages.length - 1]).trim() }
    })
    .addNode('check', async state => {
      const output = await helpers.callTool('bash', { command: `(${state.testCommand}) 2>&1; echo "__EXIT:$?"` })
      const exit = /__EXIT:(\d+)\s*$/.exec(output)
      return {
        checkOutput: output.replace(/__EXIT:\d+\s*$/, '').trim(),
        passed: exit?.[1] === '0',
      }
    })
    .addNode('report', async state => ({
      summary: state.passed
        ? `the check holds after ${state.round} round(s)`
        : `the check still fails after ${state.round} round(s); the note and output are in the thread`,
    }))
    .addEdge(START, 'derive')
    .addEdge('derive', 'checkwrite')
    .addEdge('checkwrite', 'implement')
    .addEdge('implement', 'check')
    .addConditionalEdges('check', state => (state.passed || state.round >= state.maxRounds ? 'report' : 'implement'), ['report', 'implement'])
    .addEdge('report', END)
}
