/** A graph whose build() resolves a DSH tool, like the preset agents do. */
export const id = 'tool-topology'
export const description = 'Build a LangChain tool from the calling scope.'

export function build({ StateGraph, Annotation, START, END, helpers }) {
  const State = Annotation.Root({
    tools: Annotation({ reducer: (_left, right) => right, default: () => 0 }),
  })
  const tools = helpers.tools(['read'])
  return new StateGraph(State)
    .addNode('report', async () => ({ tools: tools.length }))
    .addEdge(START, 'report')
    .addEdge('report', END)
}
