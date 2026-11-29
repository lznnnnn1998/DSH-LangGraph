/**
 * Fresh eyes, several times, with the tests deciding.
 *
 * When a first attempt is wrong, the usual repair anchors on the wrong idea.
 * This graph throws the draft away and starts again from the task alone, up to
 * a budget, and keeps the first attempt the tests accept. It costs more than a
 * single pass and is meant for work where being right matters more than being
 * cheap.
 */

/** Graph id used by the `langgraph_run` tool. */
export const id = 'multi-draft'

/** One-line description shown when the agent lists graphs. */
export const description = 'Solve from scratch several times, each attempt blind to the last, and keep the first one the tests accept.'

/** JSON Schema of the initial state, shown when the agent lists graphs. */
export const input = {
  type: 'object',
  properties: {
    task: { type: 'string', description: 'What to build or answer.' },
    testCommand: { type: 'string', description: 'A command that exits 0 when the work is correct.' },
    drafts: { type: 'integer', minimum: 1, maximum: 5, description: 'Independent attempts before the run stops; default 3.' },
    resetCommand: { type: 'string', description: 'Run before each attempt to clear the previous one; defaults to "rm -f solution.py".' },
  },
  required: ['task', 'testCommand'],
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
    testCommand: Annotation({ reducer: (_, next) => next, default: () => '' }),
    drafts: Annotation({ reducer: (_, next) => next, default: () => 3 }),
    resetCommand: Annotation({ reducer: (_, next) => next, default: () => 'rm -f solution.py' }),
    attempt: Annotation({ reducer: (_, next) => next, default: () => 0 }),
    testOutput: Annotation({ reducer: (_, next) => next, default: () => '' }),
    passed: Annotation({ reducer: (_, next) => next, default: () => false }),
    summary: Annotation({ reducer: (_, next) => next, default: () => '' }),
  })
  const drafter = await helpers.createReactAgent({
    llm: helpers.chatModel({ temperature: 0 }),
    tools: helpers.tools(['read', 'write', 'bash', 'glob']),
    prompt: 'You solve the task in one attempt, from the task alone. Earlier attempts are gone and '
      + 'you have not seen them; that is deliberate. Read what the workspace still offers, '
      + 'make your own choices, and finish with one line on the idea you used.',
  })
  return new StateGraph(State)
    .addNode('reset', async state => {
      // Best effort: the command may name a file that is not there yet.
      await helpers.callTool('bash', { command: `${state.resetCommand} 2>/dev/null; echo "__EXIT:$?"` })
      return { testOutput: '' }
    })
    .addNode('draft', async state => {
      const result = await drafter.invoke({
        messages: [['human', `Task:\n${state.task}\n\nThis is attempt ${state.attempt + 1} of ${state.drafts}. Start from nothing.`]],
      })
      const messages = result.messages ?? []
      return { attempt: state.attempt + 1, summary: textOf(messages[messages.length - 1]).trim() }
    })
    .addNode('check', async state => {
      const output = await helpers.callTool('bash', { command: `(${state.testCommand}) 2>&1; echo "__EXIT:$?"` })
      const exit = /__EXIT:(\d+)\s*$/.exec(output)
      return {
        testOutput: output.replace(/__EXIT:\d+\s*$/, '').trim(),
        passed: exit?.[1] === '0',
      }
    })
    .addNode('report', async state => ({
      summary: state.passed
        ? `attempt ${state.attempt} of ${state.drafts} passed`
        : `none of ${state.attempt} attempt(s) passed`,
    }))
    .addEdge(START, 'reset')
    .addEdge('reset', 'draft')
    .addEdge('draft', 'check')
    .addConditionalEdges('check', state => (state.passed || state.attempt >= state.drafts ? 'report' : 'reset'))
    .addEdge('report', END)
}
