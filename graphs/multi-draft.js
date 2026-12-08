/**
 * Fresh eyes, several times, with the tests deciding.
 *
 * When a first attempt is wrong, the usual repair anchors on the wrong idea.
 * This graph asks for independent drafts instead, each written to its own
 * candidate file and judged by the same command; the first one the tests accept
 * wins. Nothing is deleted: failed candidates stay on disk, and the winner is
 * copied to the target file only when one is named.
 */

/** Graph id used by the `langgraph_run` tool. */
export const id = 'multi-draft'

/** One-line description shown when the agent lists graphs. */
export const description = 'Solve from scratch several times, each attempt blind to the last, and keep the first candidate the tests accept.'

/** DSH tools this graph needs; the run fails when one is not visible. */
export const tools = ['read', 'write', 'bash', 'glob']

/** JSON Schema of the initial state, shown when the agent lists graphs. */
export const input = {
  type: 'object',
  properties: {
    task: { type: 'string', description: 'What to build or answer.' },
    testCommand: {
      type: 'string',
      description: 'A command that exits 0 when a candidate is correct. It must contain "{candidate}", which is replaced with each attempt\'s file.',
    },
    drafts: { type: 'integer', minimum: 1, maximum: 5, description: 'Independent attempts before the run stops; default 3.' },
    candidateTemplate: {
      type: 'string',
      description: 'Where each attempt is written; "{n}" is its number. Defaults to "candidate-{n}.py".',
    },
    targetFile: {
      type: 'string',
      description: 'If set, the winning candidate is copied here at the end. Nothing is deleted when no candidate passes.',
    },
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

/** POSIX single-quote escaping so filenames cannot trigger shell expansion. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** The candidate path for one attempt. */
function candidateFor(template, index) {
  return template.includes('{n}') ? template.replace(/\{n\}/g, String(index)) : template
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
    candidateTemplate: Annotation({ reducer: (_, next) => next, default: () => 'candidate-{n}.py' }),
    targetFile: Annotation({ reducer: (_, next) => next, default: () => '' }),
    attempt: Annotation({ reducer: (_, next) => next, default: () => 0 }),
    attempts: Annotation({ reducer: (left, right) => left.concat(right), default: () => [] }),
    winner: Annotation({ reducer: (_, next) => next, default: () => '' }),
    fatal: Annotation({ reducer: (_, next) => next, default: () => false }),
    testOutput: Annotation({ reducer: (_, next) => next, default: () => '' }),
    passed: Annotation({ reducer: (_, next) => next, default: () => false }),
    summary: Annotation({ reducer: (_, next) => next, default: () => '' }),
  })
  const drafter = await helpers.createReactAgent({
    llm: helpers.chatModel({ temperature: 0 }),
    tools: helpers.tools(['read', 'write', 'bash', 'glob']),
    prompt: 'You solve the task in one attempt, from the task alone. Earlier attempts are not shown '
      + 'to you; that is deliberate. Read what the workspace still offers, make your own choices, '
      + 'and finish with one line on the idea you used.',
  })
  return new StateGraph(State)
    .addNode('draft', async state => {
      const candidate = candidateFor(state.candidateTemplate, state.attempt + 1)
      const result = await drafter.invoke({
        messages: [['human', `Task:\n${state.task}\n\nWrite this attempt to ${candidate}; that file is what `
          + `the checker reads. Attempt ${state.attempt + 1} of ${state.drafts}.`]],
      })
      const messages = result.messages ?? []
      return { attempt: state.attempt + 1, summary: textOf(messages[messages.length - 1]).trim() }
    })
    .addNode('check', async state => {
      const candidate = candidateFor(state.candidateTemplate, state.attempt)
      if (!state.testCommand.includes('{candidate}')) {
        // Retrying cannot fix a command that never looks at the candidate.
        return {
          passed: false,
          fatal: true,
          testOutput: 'testCommand has no {candidate} placeholder, so it would judge the same file every attempt',
          attempts: [{ index: state.attempt, path: candidate, passed: false }],
        }
      }
      const command = state.testCommand.replaceAll('{candidate}', candidate)
      const output = await helpers.callTool('bash', { command: `(${command}) 2>&1; echo "__EXIT:$?"` })
      const exit = /__EXIT:(\d+)\s*$/.exec(output)
      const passed = exit?.[1] === '0'
      return {
        testOutput: output.replace(/__EXIT:\d+\s*$/, '').trim(),
        passed,
        winner: passed ? candidate : state.winner,
        attempts: [{ index: state.attempt, path: candidate, passed }],
      }
    })
    .addNode('finalize', async state => {
      if (!state.passed) {
        return { summary: `no candidate passed in ${state.attempt} attempt(s); kept ${state.attempts.map(item => item.path).join(', ')}` }
      }
      if (state.targetFile.trim() === '') return { summary: `candidate ${state.winner} passed` }
      const copyOutput = await helpers.callTool('bash', {
        command: `cp -f -- ${shellQuote(state.winner)} ${shellQuote(state.targetFile)} 2>&1; echo "__EXIT:$?"`,
      })
      const copyExit = /__EXIT:(\d+)\s*$/.exec(copyOutput)
      if (copyExit?.[1] !== '0') {
        const detail = copyOutput.replace(/__EXIT:\d+\s*$/, '').trim()
        throw new Error(`failed to copy ${state.winner} to ${state.targetFile}${detail === '' ? '' : `: ${detail}`}`)
      }
      return { summary: `candidate ${state.winner} passed and was copied to ${state.targetFile}` }
    })
    .addEdge(START, 'draft')
    .addEdge('draft', 'check')
    .addConditionalEdges('check', state => (state.passed || state.fatal || state.attempt >= state.drafts ? 'finalize' : 'draft'), ['finalize', 'draft'])
    .addEdge('finalize', END)
}
