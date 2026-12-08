import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defineGraph } from '../index.js'
import { DshChatModel, HumanMessage } from '../dsh-chat-model.js'
import { langchainTool, zodFromJsonSchema } from '../dsh-tools.js'

test('converts the DSH JSON-schema subset to zod', () => {
  const schema = zodFromJsonSchema({
    type: 'object',
    properties: {
      pattern: { type: 'string' },
      limit: { type: 'integer' },
      mode: { type: 'string', enum: ['fast', 'safe'] },
      files: { type: 'array', items: { type: 'string' } },
    },
    required: ['pattern'],
    additionalProperties: false,
  })
  assert.deepEqual(schema.parse({ pattern: '**/*.js', limit: 2, mode: 'fast', files: ['a.js'] }), {
    pattern: '**/*.js',
    limit: 2,
    mode: 'fast',
    files: ['a.js'],
  })
  assert.equal(schema.safeParse({}).success, false)
  assert.equal(schema.safeParse({ pattern: 1 }).success, false)
})

test('wraps a DSH tool as a LangChain tool', async () => {
  const definition = {
    name: 'glob',
    description: 'Glob a pattern.',
    parameters: {
      type: 'object',
      properties: { pattern: { type: 'string' } },
      required: ['pattern'],
      additionalProperties: false,
    },
  }
  const calls = []
  const wrapped = langchainTool(definition, async (name, args) => {
    calls.push({ name, args })
    return 'a.js\nb.js'
  })
  assert.equal(wrapped.name, 'glob')
  assert.deepEqual(wrapped.dshParameters, definition.parameters)
  assert.equal(await wrapped.invoke({ pattern: '**/*.js' }), 'a.js\nb.js')
  assert.deepEqual(calls, [{ name: 'glob', args: { pattern: '**/*.js' } }])
})

test('defineGraph is an identity guard', () => {
  const graph = { id: 'x', build() {} }
  assert.equal(defineGraph(graph), graph)
  assert.throws(() => defineGraph(null), /must be an object/)
})

test('zodFromJsonSchema handles enums without type, union types, and schema additionalProperties', () => {
  const schema = zodFromJsonSchema({
    type: 'object',
    properties: {
      level: { enum: [1, 2, 3] },
      note: { type: ['string', 'null'] },
      tags: { type: 'object', additionalProperties: { type: 'string' } },
    },
    required: ['level', 'note'],
  })
  assert.deepEqual(schema.parse({ level: 2, note: null, tags: { env: 'prod' } }), {
    level: 2,
    note: null,
    tags: { env: 'prod' },
  })
  assert.equal(schema.safeParse({ level: 4, note: null }).success, false)
  assert.equal(schema.safeParse({ level: 1, note: 123 }).success, false)
  assert.equal(schema.safeParse({ level: 1, note: null, tags: { env: 42 } }).success, false)
  assert.equal(zodFromJsonSchema({ type: 'string', enum: [] }).safeParse('a').success, false)
})

test('DshChatModel forwards temperature/maxTokens, deduplicates bindTools, and guards partial deltas', async () => {
  const requests = []
  const model = new DshChatModel({
    route: { provider: 'p', model: 'm' },
    temperature: 0,
    maxTokens: 256,
    async *stream(request) {
      requests.push(request)
      yield { type: 'tool-call-delta', id: 'c1', name: 'glob' }
      yield { type: 'tool-call-delta', id: 'c1', argumentsDelta: '{"pattern":"*.js"}' }
      yield { type: 'tool-call-delta', id: 'c2', name: 'bad', argumentsDelta: 'null' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const toolA = { name: 'glob', description: 'v1', dshParameters: { type: 'object', properties: {} } }
  const toolB = { name: 'glob', description: 'v2', dshParameters: { type: 'object', properties: {} } }
  const bound = model.bindTools([toolA]).bindTools([toolB])
  const result = await bound._generate([new HumanMessage('hi')])

  assert.equal(requests.length, 1)
  assert.equal(requests[0].temperature, 0)
  assert.equal(requests[0].maxTokens, 256)
  assert.deepEqual(requests[0].tools.map(item => item.description), ['v2'])
  assert.deepEqual(result.generations[0].message.tool_calls, [
    { id: 'c1', name: 'glob', args: { pattern: '*.js' } },
    { id: 'c2', name: 'bad', args: {} },
  ])
})
