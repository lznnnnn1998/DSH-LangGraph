/**
 * Map-reduce over files: glob, one model call per file, one table.
 *
 * LangGraph's `Send` gives each file its own branch and checkpoint, and the
 * rows merge through a concat reducer, so the aggregation follows input order
 * rather than completion order. This is the registered form of the shape the
 * gallery composes as JSON: use it when the file set is known only at runtime
 * and every file needs the same extraction.
 */

/** Graph id used by the `langgraph_run` tool. */
export const id = 'fanout-extract'

/** One-line description shown when the agent lists graphs. */
export const description = 'Fan out over a glob, extract one JSON row per file with a model, and write a markdown table.'

/** DSH tools this graph needs; the run fails when one is not visible. */
export const tools = ['glob', 'read', 'write']

/** JSON Schema of the initial state, shown when the agent lists graphs. */
export const input = {
  type: 'object',
  properties: {
    pattern: { type: 'string', description: 'Glob pattern selecting the files, e.g. "notes/*.md".' },
    question: { type: 'string', description: 'What to extract from each file.' },
    fields: { type: 'array', items: { type: 'string' }, description: 'Field names every row must contain.' },
    outPath: { type: 'string', description: 'Markdown file to write; defaults to extract.md.' },
  },
  required: ['pattern', 'question'],
  additionalProperties: false,
}

/** The first JSON object in a model reply. */
function firstObject(text) {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

/**
 * Build the graph.
 * @param {object} api - LangGraph API plus `helpers` bound to one run.
 * @returns {object} an uncompiled StateGraph.
 */
export function build({ StateGraph, Annotation, START, END, Send, helpers }) {
  const State = Annotation.Root({
    pattern: Annotation({ reducer: (_, next) => next, default: () => '**/*.md' }),
    question: Annotation({ reducer: (_, next) => next, default: () => '' }),
    fields: Annotation({ reducer: (_, next) => next, default: () => [] }),
    outPath: Annotation({ reducer: (_, next) => next, default: () => 'extract.md' }),
    files: Annotation({ reducer: (_, next) => next, default: () => [] }),
    rows: Annotation({ reducer: (left, right) => left.concat(right), default: () => [] }),
    table: Annotation({ reducer: (_, next) => next, default: () => '' }),
    summary: Annotation({ reducer: (_, next) => next, default: () => '' }),
  })
  return new StateGraph(State)
    .addNode('list', async state => {
      const listing = await helpers.callTool('glob', { pattern: state.pattern })
      const files = listing.split('\n').map(line => line.trim()).filter(Boolean)
      return { files }
    })
    .addNode('extract', async state => {
      // One bad file must not sink the run: the branch reports the failure as
      // a row, and the join still writes the table.
      try {
        const content = await helpers.callTool('read', { file_path: state.file })
        const asked = await helpers.callModel(
          `Extract from this file.\n\nQuestion: ${state.question}\n`
          + (state.fields.length === 0 ? '' : `Fields: ${state.fields.join(', ')}\n`)
          + 'Reply with one JSON object on one line. No prose, no fences.\n\n'
          + `FILE ${state.file}:\n${String(content).slice(0, 12000)}`,
          { temperature: 0 },
        )
        const parsed = firstObject(asked.text)
        const obj = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
        const row = { file: state.file }
        if (state.fields.length === 0) {
          Object.assign(row, obj, { file: state.file })
        } else {
          for (const field of state.fields) row[field] = obj[field] ?? ''
        }
        return { rows: [row] }
      } catch (error) {
        return { rows: [{ file: state.file, error: String(error?.message ?? error).slice(0, 200) }] }
      }
    })
    .addNode('compose', async state => {
      const rows = [...state.rows].sort((left, right) => String(left.file).localeCompare(String(right.file)))
      const keys = [...new Set(rows.flatMap(row => Object.keys(row)))]
        .filter(key => key !== 'file')
        .sort((left, right) => (left === 'error' ? 1 : 0) - (right === 'error' ? 1 : 0))
      const cell = value => String(value ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
      const columns = ['file', ...keys]
      const lines = [
        `| ${columns.join(' | ')} |`,
        `|${columns.map(() => '---').join('|')}|`,
        ...rows.map(row => `| ${columns.map(column => cell(row[column])).join(' | ')} |`),
      ]
      return { table: `${lines.join('\n')}\n` }
    })
    .addNode('write', async state => ({
      summary: await helpers.callTool('write', { file_path: state.outPath, content: state.table }),
    }))
    .addNode('empty', async () => ({ summary: 'no files matched' }))
    .addEdge(START, 'list')
    .addConditionalEdges(
      'list',
      // A Send carries exactly this payload into the target node, so the
      // extraction instructions travel with each file.
      state => (state.files.length === 0
        ? 'empty'
        : state.files.map(file => new Send('extract', {
          file,
          question: state.question,
          fields: state.fields,
        }))),
      ['extract', 'empty'],
    )
    .addEdge('extract', 'compose')
    .addEdge('compose', 'write')
    .addEdge('write', END)
    .addEdge('empty', END)
}
