/**
 * Repair loop: write code, run the project's tests, retry with the failure.
 *
 * The loop is the seam. Every attempt is a checkpoint, so a run that stops on a
 * hard failure can be resumed instead of started over, and the attempt budget
 * is part of the contract rather than a model's judgement. This is the shape a
 * single-file task does not need — the ordinary loop is cheaper there — but a
 * real change with a test command to satisfy does.
 */

/** Graph id used by the `langgraph_run` tool. */
export const id = 'code-verify'

/** One-line description shown when the agent lists graphs. */
export const description = 'Write code against a test command and retry with the failure until it passes or the attempt budget runs out.'

/** DSH tools this graph needs; the run fails when one is not visible. */
export const tools = ['read', 'write', 'bash', 'glob']

/** JSON Schema of the initial state, shown to the agent when it lists graphs. */
export const input = {
  type: 'object',
  properties: {
    task: { type: 'string', description: 'What to implement or fix.' },
    testCommand: { type: 'string', description: 'A command that exits 0 when the work is correct, e.g. "npm test -- --run" or "python3 -m pytest -q".' },
    maxAttempts: { type: 'integer', minimum: 1, maximum: 6, description: 'Repair attempts before the run stops and reports; default 3.' },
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
    maxAttempts: Annotation({ reducer: (_, next) => next, default: () => 3 }),
    attempt: Annotation({ reducer: (_, next) => next, default: () => 0 }),
    notes: Annotation({ reducer: (_, next) => next, default: () => '' }),
    testOutput: Annotation({ reducer: (_, next) => next, default: () => '' }),
    passed: Annotation({ reducer: (_, next) => next, default: () => false }),
    summary: Annotation({ reducer: (_, next) => next, default: () => '' }),
  })
  const coder = await helpers.createReactAgent({
    llm: helpers.chatModel({ temperature: 0 }),
    tools: helpers.tools(['read', 'write', 'bash', 'glob']),
    prompt: 'You edit a workspace with read, write, glob and bash. Make the smallest change that satisfies the task. Do not ask questions. Finish with one line on what changed.',
  })
  return new StateGraph(State)
    .addNode('write', async state => {
      const previous = state.testOutput.trim() === '' ? '' : `\n\nThe tests failed:\n${state.testOutput.slice(-2000)}`
      const result = await coder.invoke({
        messages: [['human', `Task:\n${state.task}${previous}\n\nAttempt ${state.attempt + 1} of ${state.maxAttempts}.`]],
      })
      const messages = result.messages ?? []
      return { attempt: state.attempt + 1, notes: textOf(messages[messages.length - 1]).trim() }
    })
    .addNode('verify', async state => {
      // `callTool` returns text, so the exit code travels in the text: a test
      // command that fails still has to be distinguished from one that passes.
      const output = await helpers.callTool('bash', { command: `(${state.testCommand}) 2>&1; echo "__EXIT:$?"` })
      const exit = /__EXIT:(\d+)\s*$/.exec(output)
      return {
        testOutput: output.replace(/__EXIT:\d+\s*$/, '').trim(),
        passed: exit?.[1] === '0',
      }
    })
    .addNode('report', async state => ({
      summary: state.passed
        ? `passed after ${state.attempt} attempt(s)`
        : `still failing after ${state.attempt} attempt(s); the thread holds the last output`,
    }))
    .addEdge(START, 'write')
    .addEdge('write', 'verify')
    .addConditionalEdges('verify', state => (state.passed || state.attempt >= state.maxAttempts ? 'report' : 'write'), ['report', 'write'])
    .addEdge('report', END)
}
