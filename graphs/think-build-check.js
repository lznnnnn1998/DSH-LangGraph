/**
 * Think first, then build, then let the tests speak.
 *
 * Most hard-task failures are not typing failures. They are a wrong model of
 * the input, an edge case nobody imagined, or an approach that cannot finish in
 * time. This graph puts a thinking step between the task and the editor, and
 * keeps the note in front of the builder for every repair round.
 */

/** Graph id used by the `langgraph_run` tool. */
export const id = 'think-build-check'

/** One-line description shown when the agent lists graphs. */
export const description = 'Reason about the input and the approach, build against a test command, and repair with the failure until it passes.'

/** DSH tools this graph needs; the run fails when one is not visible. */
export const tools = ['read', 'write', 'bash', 'glob']

/** JSON Schema of the initial state, shown when the agent lists graphs. */
export const input = {
  type: 'object',
  properties: {
    task: { type: 'string', description: 'What to build or fix.' },
    testCommand: { type: 'string', description: 'A command that exits 0 when the work is correct.' },
    maxRounds: { type: 'integer', minimum: 1, maximum: 6, description: 'Build-and-repair rounds before the run stops; default 3.' },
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
    maxRounds: Annotation({ reducer: (_, next) => next, default: () => 3 }),
    round: Annotation({ reducer: (_, next) => next, default: () => 0 }),
    note: Annotation({ reducer: (_, next) => next, default: () => '' }),
    testOutput: Annotation({ reducer: (_, next) => next, default: () => '' }),
    passed: Annotation({ reducer: (_, next) => next, default: () => false }),
    summary: Annotation({ reducer: (_, next) => next, default: () => '' }),
  })
  const builder = await helpers.createReactAgent({
    llm: helpers.chatModel({ temperature: 0 }),
    tools: helpers.tools(['read', 'write', 'bash', 'glob']),
    prompt: 'You build things in a workspace with read, write, glob and bash. '
      + 'You are handed a note from someone who thought about the problem before you arrived. '
      + 'It is thinking, not a specification: where it disagrees with the tests, the tests are right. '
      + 'Make the smallest change that could be correct, and say in one line what you changed.',
  })
  return new StateGraph(State)
    .addNode('think', async state => {
      // Prose, not a rubric: this is a colleague thinking out loud, and the
      // builder is free to disagree with it.
      const thought = await helpers.callModel(
        `Before anyone types, think on paper about this task.\n\n${state.task}\n\n`
        + 'What can the input be at its worst? What would a slow, obviously correct answer do, '
        + 'and where would it become too slow? Which edge case is easiest to forget? '
        + 'Write a short note to the person who will build this: at most three paragraphs, no code, '
        + 'and say plainly when something is still uncertain.',
        { temperature: 0 },
      )
      return { note: thought.text.trim() }
    })
    .addNode('build', async state => {
      const failure = state.testOutput.trim() === '' ? '' : `\n\nThe last check said:\n${state.testOutput.slice(-2000)}`
      const result = await builder.invoke({
        messages: [['human', `Task:\n${state.task}\n\nYour colleague's note:\n${state.note}${failure}\n\nRound ${state.round + 1} of ${state.maxRounds}.`]],
      })
      const messages = result.messages ?? []
      return { round: state.round + 1, testOutput: '', summary: textOf(messages[messages.length - 1]).trim() }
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
        ? `passed after ${state.round} round(s)`
        : `not passing after ${state.round} round(s); the note and the last output are in the thread`,
    }))
    .addEdge(START, 'think')
    .addEdge('think', 'build')
    .addEdge('build', 'check')
    .addConditionalEdges('check', state => (state.passed || state.round >= state.maxRounds ? 'report' : 'build'), ['report', 'build'])
    .addEdge('report', END)
}
