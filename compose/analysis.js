/**
 * Graph analysis for the GraphSpec IR: adjacency, Tarjan SCCs, reachability,
 * writer/reducer checks for static fan-out, and advisory lint.
 *
 * Analysis never mutates a spec and never builds a graph. The compiler uses it
 * for validation; the failure report and the future `fork` action use it to name
 * a failed node's cycle and downstream.
 */

import { END, START } from './constants.js'
import { hasStateKey, isPlainObject } from './template.js'

/** Breadth-first reachability over `outgoing` edges. */
function reachable(outgoing, starts) {
  const seen = new Set(starts)
  const queue = [...starts]
  while (queue.length > 0) {
    const id = queue.shift()
    for (const edge of outgoing.get(id) ?? []) {
      if (!seen.has(edge.to)) {
        seen.add(edge.to)
        queue.push(edge.to)
      }
    }
  }
  return seen
}

/** Breadth-first reachability over `incoming` edges. */
function reverseReachable(incoming, starts) {
  const seen = new Set(starts)
  const queue = [...starts]
  while (queue.length > 0) {
    const id = queue.shift()
    for (const edge of incoming.get(id) ?? []) {
      if (!seen.has(edge.from)) {
        seen.add(edge.from)
        queue.push(edge.from)
      }
    }
  }
  return seen
}

/**
 * Tarjan's strongly connected components over the spec's real nodes. START and
 * END are excluded; a self-loop counts as a cycle.
 * @param {Set<string>} nodeIds - real node ids.
 * @param {(id: string) => string[]} successors - sorted successor node ids.
 * @returns {string[][]} SCCs, each sorted, and the list sorted by first member.
 */
function tarjan(nodeIds, successors) {
  let nextIndex = 0
  const index = new Map()
  const low = new Map()
  const stack = []
  const onStack = new Set()
  const components = []

  function connect(id) {
    index.set(id, nextIndex)
    low.set(id, nextIndex)
    nextIndex += 1
    stack.push(id)
    onStack.add(id)
    for (const next of successors(id)) {
      if (!index.has(next)) {
        connect(next)
        low.set(id, Math.min(low.get(id), low.get(next)))
      } else if (onStack.has(next)) {
        low.set(id, Math.min(low.get(id), index.get(next)))
      }
    }
    if (low.get(id) === index.get(id)) {
      const component = []
      let member
      do {
        member = stack.pop()
        onStack.delete(member)
        component.push(member)
      } while (member !== id)
      components.push(component.sort())
    }
  }

  for (const id of [...nodeIds].sort()) {
    if (!index.has(id)) connect(id)
  }
  components.sort((left, right) => left[0].localeCompare(right[0]))
  return components
}

/**
 * Analyze one spec.
 * @param {object} spec - a structurally valid GraphSpec.
 * @returns {object} nodes, adjacency, SCCs, reachability, and the SCC of each node.
 */
export function analyze(spec) {
  const nodes = new Map((spec.nodes ?? []).map(node => [node.id, node]))
  const outgoing = new Map()
  const incoming = new Map()
  for (const id of [START, ...nodes.keys(), END]) {
    outgoing.set(id, [])
    incoming.set(id, [])
  }
  for (const edge of spec.edges ?? []) {
    const sourceExists = outgoing.has(edge.from)
    const targetExists = incoming.has(edge.to)
    if (!sourceExists || !targetExists) continue
    outgoing.get(edge.from).push(edge)
    incoming.get(edge.to).push(edge)
  }

  const nodeSuccessors = id => [...new Set(
    (outgoing.get(id) ?? [])
      .map(edge => edge.to)
      .filter(target => nodes.has(target)),
  )].sort()
  const sccs = tarjan(new Set(nodes.keys()), nodeSuccessors)
  const sccOf = new Map()
  sccs.forEach((component, componentIndex) => {
    for (const id of component) sccOf.set(id, componentIndex)
  })

  return {
    nodes,
    outgoing,
    incoming,
    sccs,
    sccOf,
    reachableFromStart: reachable(outgoing, [START]),
    canReachEnd: reverseReachable(incoming, [END]),
  }
}

/** Whether a node writes a state field through `out`, `set`, or a map body. */
export function writesField(node, field) {
  if (node === undefined || node === null) return false
  if (node.out !== undefined && Object.prototype.hasOwnProperty.call(node.out, field)) return true
  if (node.do === 'set' && isPlainObject(node.values) && Object.prototype.hasOwnProperty.call(node.values, field)) return true
  if (node.do === 'map' && writesField(node.body, field)) return true
  return false
}

/** All node ids reachable from the given node ids, including them and END. */
export function downstreamOf(analysis, ids) {
  const starts = Array.isArray(ids) ? ids : [ids]
  return [...reachable(analysis.outgoing, starts)].sort()
}

/** All node ids that can reach the given node ids, including them and START. */
export function upstreamOf(analysis, ids) {
  const starts = Array.isArray(ids) ? ids : [ids]
  return [...reverseReachable(analysis.incoming, starts)].sort()
}

/**
 * Validate the writer/reducer contract for static fan-out: when one node has
 * two or more unconditional out-edges, every state field written by more than
 * one of those branches must use a mergeable reducer.
 * @param {object} spec - a structurally valid GraphSpec.
 * @param {object} analysis - the result of `analyze(spec)`.
 * @returns {Array<{ path: string, message: string, expected?: string }>} problems.
 */
export function fanOutProblems(spec, analysis) {
  const problems = []
  const state = isPlainObject(spec.state) ? spec.state : {}
  for (const source of [START, ...analysis.nodes.keys()]) {
    const unconditional = (analysis.outgoing.get(source) ?? [])
      .filter(edge => edge.when === undefined)
      .map(edge => edge.to)
    const branches = [...new Set(unconditional)]
      .filter(target => analysis.nodes.has(target))
      .sort()
    if (branches.length < 2) continue
    for (const field of Object.keys(state).sort()) {
      const writers = branches.filter(branch => writesField(analysis.nodes.get(branch), field))
      if (writers.length < 2) continue
      const reducer = state[field]?.reducer ?? 'replace'
      if (reducer !== 'replace') continue
      problems.push({
        path: `state.${field}`,
        message: `field "${field}" is written by parallel branches ${writers.join(', ')} from "${source}" but has no mergeable reducer`,
        expected: 'append | add | max | min | merge',
      })
    }
  }
  return problems
}

/**
 * Supersteps from a node starting to its successors starting. A map compiles
 * into a dispatcher, the item bodies, and a hidden join, so its successors start
 * three supersteps after the map does.
 */
function stepsThrough(node) {
  return node?.do === 'map' ? 3 : 1
}

/** Successor node ids of one node (END excluded), sorted and deduplicated. */
function nodeSuccessors(analysis, id) {
  return [...new Set(
    (analysis.outgoing.get(id) ?? [])
      .map(edge => edge.to)
      .filter(target => analysis.nodes.has(target)),
  )].sort()
}

/**
 * Ids on a cycle (an SCC of two or more nodes, or a self-loop) when edges are
 * followed with `next` inside `members`.
 */
function cyclicIds(members, next) {
  const within = id => next(id).filter(target => members.has(target))
  const cyclic = new Set()
  for (const component of tarjan(members, within)) {
    if (component.length > 1 || within(component[0]).includes(component[0])) {
      for (const id of component) cyclic.add(id)
    }
  }
  return cyclic
}

/**
 * When each node of one parallel branch can start, in supersteps after the
 * branch head starts. The walk never re-enters `fork` (the fan-out source) and
 * stops at a join node, which re-synchronizes the branches. A node on a cycle,
 * or after one, gets `Infinity`: its timing depends on how often the loop runs.
 * @param {object} analysis - the result of `analyze(spec)`.
 * @param {string} head - the branch's first node.
 * @param {string} fork - the node or START the branches fan out from.
 * @returns {Map<string, Set<number>>} node id -> the offsets it can start at.
 */
function branchOffsets(analysis, head, fork) {
  const next = id => analysis.nodes.get(id)?.join === true
    ? []
    : nodeSuccessors(analysis, id).filter(target => target !== fork)
  const members = new Set([head])
  const queue = [head]
  while (queue.length > 0) {
    for (const target of next(queue.shift())) {
      if (members.has(target)) continue
      members.add(target)
      queue.push(target)
    }
  }

  const unbounded = new Set(cyclicIds(members, next))
  const spread = [...unbounded]
  while (spread.length > 0) {
    for (const target of next(spread.shift())) {
      if (unbounded.has(target)) continue
      unbounded.add(target)
      spread.push(target)
    }
  }

  // What is left is acyclic; walk it in topological order (Kahn).
  const acyclic = [...members].filter(id => !unbounded.has(id))
  const inside = new Set(acyclic)
  const pending = new Map(acyclic.map(id => [id, 0]))
  for (const id of acyclic) {
    for (const target of next(id)) {
      if (inside.has(target)) pending.set(target, pending.get(target) + 1)
    }
  }
  const offsets = new Map()
  for (const id of unbounded) offsets.set(id, new Set([Infinity]))
  if (inside.has(head)) offsets.set(head, new Set([0]))
  const ready = acyclic.filter(id => pending.get(id) === 0)
  while (ready.length > 0) {
    const id = ready.shift()
    const from = offsets.get(id) ?? new Set()
    const cost = stepsThrough(analysis.nodes.get(id))
    for (const target of next(id)) {
      if (!inside.has(target)) continue
      if (!offsets.has(target)) offsets.set(target, new Set())
      for (const offset of from) offsets.get(target).add(offset + cost)
      pending.set(target, pending.get(target) - 1)
      if (pending.get(target) === 0) ready.push(target)
    }
  }
  return offsets
}

/** "2 steps", "1 or 3 steps", or "a loop", for a set of start offsets. */
function describeOffsets(offsets) {
  if (offsets.has(Infinity)) return 'a loop'
  const sorted = [...offsets].sort((left, right) => left - right)
  return `${sorted.join(' or ')} ${sorted.length === 1 && sorted[0] === 1 ? 'step' : 'steps'}`
}

/**
 * Validate where parallel branches meet. LangGraph runs a node once for every
 * superstep in which one of its incoming edges fires, so a node reached by
 * static fan-out branches of different lengths runs once per arrival, and a
 * node after a loop in one branch runs at an unknown step. Such a node needs
 * `join: true`, which compiles to a barrier that waits for every incoming edge.
 * Branches of equal length still meet in one superstep and need no join.
 *
 * A join input that can run again before the join does (it is on a loop that
 * avoids the join) would complete the barrier early, so it is rejected too.
 * @param {object} spec - a structurally valid GraphSpec.
 * @param {object} analysis - the result of `analyze(spec)`.
 * @returns {Array<{ path: string, message: string, expected?: string }>} problems.
 */
export function joinProblems(spec, analysis) {
  const problems = []
  const uneven = new Map()
  for (const fork of [START, ...analysis.nodes.keys()]) {
    const heads = [...new Set(
      (analysis.outgoing.get(fork) ?? [])
        .filter(edge => edge.when === undefined)
        .map(edge => edge.to)
        .filter(target => analysis.nodes.has(target) && target !== fork),
    )].sort()
    if (heads.length < 2) continue
    const branches = heads.map(head => [head, branchOffsets(analysis, head, fork)])
    for (const [id, node] of analysis.nodes) {
      if (node.join === true || id === fork || uneven.has(id)) continue
      const arrivals = branches
        .filter(([, offsets]) => offsets.has(id))
        .map(([head, offsets]) => [head, offsets.get(id)])
      if (arrivals.length < 2) continue
      const steps = new Set(arrivals.flatMap(([, offsets]) => [...offsets]))
      if (steps.size === 1 && !steps.has(Infinity)) continue
      const detail = arrivals.map(([head, offsets]) => `via "${head}" after ${describeOffsets(offsets)}`).join(', ')
      uneven.set(id, {
        path: `nodes.${id}`,
        message: `parallel branches from "${fork}" reach "${id}" at different steps (${detail}), `
          + `so "${id}" would run once per arrival; set "join": true on "${id}" to wait for every incoming edge, `
          + 'or give the branches the same length',
        expected: 'join: true',
      })
    }
  }
  // Report where branches first meet, not every node downstream of that.
  const downstream = new Map([...uneven.keys()].map(id => [id, reachable(analysis.outgoing, [id])]))
  for (const [id, problem] of uneven) {
    const shadowed = [...uneven.keys()].some(other => other !== id
      && downstream.get(other).has(id)
      && !downstream.get(id).has(other))
    if (!shadowed) problems.push(problem)
  }

  for (const [id, node] of analysis.nodes) {
    if (node.join !== true) continue
    const sources = [...new Set(
      (analysis.incoming.get(id) ?? [])
        .map(edge => edge.from)
        .filter(source => analysis.nodes.has(source)),
    )].sort()
    if (sources.length < 2) continue
    const others = new Set([...analysis.nodes.keys()].filter(other => other !== id))
    const looping = cyclicIds(others, other => nodeSuccessors(analysis, other))
    for (const source of sources) {
      if (!looping.has(source)) continue
      problems.push({
        path: `nodes.${id}.join`,
        message: `join input "${source}" is on a loop that does not pass through "${id}", so it can finish `
          + `more than once before "${id}" runs; join a node placed after the loop's exit instead`,
      })
    }
  }
  return problems
}

/**
 * Advisory lint. None of these block a spec; they name shapes that usually mean
 * the graph is too fine, cannot finish, or has unreachable work.
 * @param {object} spec - a structurally valid GraphSpec.
 * @param {object} analysis - the result of `analyze(spec)`.
 * @returns {Array<{ path: string, message: string, code: string }>} warnings.
 */
export function lintWarnings(spec, analysis) {
  const warnings = []
  const warn = (path, message, code) => warnings.push({ path, message, code })
  const state = isPlainObject(spec.state) ? spec.state : {}

  for (const node of spec.nodes ?? []) {
    if ((analysis.outgoing.get(node.id) ?? []).length === 0) {
      warn(`nodes.${node.id}`, 'node has no outgoing edge; the run ends here — connect it to END for clarity', 'terminal')
    }
  }

  for (const id of [...analysis.nodes.keys()].sort()) {
    if (!analysis.reachableFromStart.has(id)) {
      warn(`nodes.${id}`, 'node is not reachable from START', 'unreachable')
    } else if (!analysis.canReachEnd.has(id)) {
      warn(`nodes.${id}`, 'node cannot reach END', 'dead-end')
    }
  }

  if ((analysis.outgoing.get(START) ?? []).some(edge => edge.to === END)) {
    warn('edges', 'START goes directly to END', 'empty-graph')
  }

  for (const [source, edges] of analysis.outgoing) {
    if (source === END || edges.length === 0) continue
    if (edges.every(edge => edge.when !== undefined) && !edges.some(edge => edge.when === true)) {
      warn(`nodes.${source}`, 'choice has no `when: true` fallback; the run fails if no guard matches', 'no-fallback')
    }
  }

  for (const node of spec.nodes ?? []) {
    if (node.do !== 'gate' || !Array.isArray(node.options) || node.options.length === 0) continue
    for (const [field, kind] of Object.entries(node.out ?? {})) {
      if (kind !== 'bool') continue
      warn(`nodes.${node.id}.out.${field}`, 'gate options are labels; bool accepts only true/false. Use out { decision: "text" } with an eq guard, or resume true/false.', 'gate-bool-options')
    }
  }

  const numericWriter = node => {
    const fields = []
    if (node?.out !== undefined) fields.push(...Object.keys(node.out))
    if (node?.do === 'set' && isPlainObject(node.values)) fields.push(...Object.keys(node.values))
    if (node?.do === 'map' && node.body?.out !== undefined) fields.push(...Object.keys(node.body.out))
    return fields.some(field => state[field]?.type === 'number')
  }

  for (const component of analysis.sccs) {
    const members = [...component].sort()
    const cyclic = members.length > 1
      || (analysis.outgoing.get(members[0]) ?? []).some(edge => edge.to === members[0])
    if (!cyclic) continue
    warn(`nodes.${members[0]}`, `cycle: ${members.join(', ')}; bounded by maxSteps`, 'cycle')
    const exits = members
      .flatMap(id => analysis.outgoing.get(id) ?? [])
      .filter(edge => !members.includes(edge.to))
    if (!exits.some(edge => edge.when !== undefined)) {
      warn(`nodes.${members[0]}`, 'cycle has no conditional exit; it runs until maxSteps', 'cycle-exit')
    }
    if (!members.some(id => numericWriter(analysis.nodes.get(id)))) {
      warn(`nodes.${members[0]}`, 'cycle has no numeric counter; it may never terminate', 'cycle-counter')
    }
    if (spec.maxSteps === undefined) {
      warn('maxSteps', 'cycle relies on the run\'s default circuit breaker; set maxSteps explicitly', 'cycle-budget')
    }
  }

  // --- over-decomposition lint ------------------------------------------------
  // Advisory only. The main failure mode of a composed graph is turning every
  // tool call into a node; these warnings point at an `agent` node or ordinary
  // tools instead.
  const nodes = spec.nodes ?? []
  if (nodes.length > 12) {
    warn('nodes', `${nodes.length} nodes; coarse-first graphs usually use 4-8 phase nodes`, 'too-many-nodes')
  }

  const containsStateRef = value => {
    if (hasStateKey(value)) return true
    if (Array.isArray(value)) return value.some(containsStateRef)
    if (isPlainObject(value)) return Object.values(value).some(containsStateRef)
    return false
  }

  for (const node of nodes) {
    if (node.do === 'tool') {
      const component = analysis.sccs[analysis.sccOf.get(node.id)]
      const cyclic = (component?.length ?? 1) > 1
        || (analysis.outgoing.get(node.id) ?? []).some(edge => edge.to === node.id)
      if (!cyclic && Object.values(node.args ?? {}).every(value => !containsStateRef(value))) {
        warn(`nodes.${node.id}`, 'tool node has only literal arguments and runs once; consider merging it into an agent node', 'literal-tool')
      }
    }
    if (node.do === 'model') {
      const outgoing = analysis.outgoing.get(node.id) ?? []
      if (outgoing.length === 1 && analysis.nodes.get(outgoing[0].to)?.do === 'tool') {
        warn(`nodes.${node.id}`, 'model feeds a single tool node; an agent node usually covers that step better', 'model-then-tool')
      }
    }
  }

  if (nodes.length > 0 && nodes.length <= 2
    && nodes.every(node => !['agent', 'gate', 'map', 'subagent'].includes(node.do))
    && nodes.every(node => (analysis.outgoing.get(node.id) ?? []).length <= 1
      && (analysis.incoming.get(node.id) ?? []).length <= 1
      && analysis.reachableFromStart.has(node.id)
      && analysis.canReachEnd.has(node.id))) {
    warn('nodes', 'a one- or two-step linear graph; use ordinary DSH tools instead', 'tiny-graph')
  }

  // Longest chain in the SCC condensation, so a loop counts as one phase.
  const relevant = new Set([...analysis.reachableFromStart].filter(id => analysis.canReachEnd.has(id)))
  const components = analysis.sccs
  const adjacency = components.map(() => new Set())
  for (const [source, edges] of analysis.outgoing) {
    if (!analysis.sccOf.has(source)) continue
    const from = analysis.sccOf.get(source)
    if (!components[from].some(id => relevant.has(id))) continue
    for (const edge of edges) {
      if (!analysis.sccOf.has(edge.to)) continue
      const to = analysis.sccOf.get(edge.to)
      if (from !== to) adjacency[from].add(to)
    }
  }
  const lengths = new Map()
  const longestFrom = index => {
    if (lengths.has(index)) return lengths.get(index)
    let best = 1
    for (const next of adjacency[index]) best = Math.max(best, 1 + longestFrom(next))
    lengths.set(index, best)
    return best
  }
  let longest = { length: 0, index: -1 }
  components.forEach((component, index) => {
    if (!component.some(id => relevant.has(id))) return
    const length = longestFrom(index)
    if (length > longest.length) longest = { length, index }
  })
  if (longest.length > 8) {
    warn(`nodes.${components[longest.index][0]}`, `linear chain of ${longest.length} phases; coarse-first graphs usually use 4-8 nodes`, 'long-chain')
  }

  return warnings
}
