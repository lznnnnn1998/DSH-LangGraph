/**
 * Draft, ask, write.
 *
 * The generic irreversible step: a model writes the file content, the run
 * pauses for a human signature, and only an explicit approval writes. A
 * rejection ends the run with the draft still in the checkpoint, so the draft
 * can be inspected or resubmitted instead of being silently lost.
 */

/** Graph id used by the `langgraph_run` tool. */
export const id = 'gate-write'

/** One-line description shown when the agent lists graphs. */
export const description = 'Draft a file from a brief, pause for approval, then write it; a rejection writes nothing.'

/** DSH tools this graph needs; the run fails when one is not visible. */
export const tools = ['write']

/** JSON Schema of the initial state, shown to the agent when it lists graphs. */
export const input = {
  type: 'object',
  properties: {
    brief: { type: 'string', description: 'What the file should say, in your own words.' },
    path: { type: 'string', description: 'File to write, relative to the workspace.' },
    question: { type: 'string', description: 'The approval question; defaults to asking whether to write the draft.' },
  },
  required: ['brief', 'path'],
  additionalProperties: false,
}

/** Interpret the resume value as an approve/reject decision. */
function approvedBy(answer) {
  if (typeof answer === 'boolean') return answer
  return /^(y|yes|ok|approve|approved|true)$/i.test(String(answer ?? '').trim())
}

/**
 * Build the graph.
 * @param {object} api - LangGraph API plus `helpers` bound to one run.
 * @returns {object} an uncompiled StateGraph.
 */
export function build({ StateGraph, Annotation, START, END, interrupt, helpers }) {
  const State = Annotation.Root({
    brief: Annotation({ reducer: (_, next) => next, default: () => '' }),
    path: Annotation({ reducer: (_, next) => next, default: () => '' }),
    question: Annotation({ reducer: (_, next) => next, default: () => '' }),
    content: Annotation({ reducer: (_, next) => next, default: () => '' }),
    decision: Annotation({ reducer: (_, next) => next, default: () => '' }),
    approved: Annotation({ reducer: (_, next) => next, default: () => false }),
    summary: Annotation({ reducer: (_, next) => next, default: () => '' }),
  })
  return new StateGraph(State)
    .addNode('draft', async state => {
      const asked = await helpers.callModel(
        `Write the complete contents of ${state.path}.\n\nBrief:\n${state.brief}\n\n`
        + 'Return the file contents only: no commentary, no markdown fences.',
        { temperature: 0 },
      )
      return { content: asked.text.trim() }
    })
    .addNode('approve', async state => {
      const question = state.question.trim() === ''
        ? `Write ${state.path}? Here is the draft:\n\n${state.content}`
        : state.question
      const answer = interrupt({ question, options: ['Approve', 'Reject'], path: state.path })
      return { decision: String(answer), approved: approvedBy(answer) }
    })
    .addNode('write', async state => ({
      summary: await helpers.callTool('write', { file_path: state.path, content: `${state.content}\n` }),
    }))
    .addNode('skip', async () => ({ summary: 'rejected; nothing was written' }))
    .addEdge(START, 'draft')
    .addEdge('draft', 'approve')
    .addConditionalEdges('approve', state => (state.approved ? 'write' : 'skip'), ['write', 'skip'])
    .addEdge('write', END)
    .addEdge('skip', END)
}
