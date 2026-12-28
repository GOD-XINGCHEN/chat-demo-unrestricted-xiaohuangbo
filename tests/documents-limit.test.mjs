// 2.7.79 回归锁：请求级 document 块预算（issue #27）
//
// 线上报错原文：
//   messages: Too many documents: max 20 document blocks per request, got 21
//   (repeated references to the same file_id count separately)
// 历史附件每轮都会重新下发，所以攒够 21 个就会整轮被拒。这里锁「保新弃旧」的行为。
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const src = new URL('../src/', import.meta.url)
registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(src.href) &&
      specifier.startsWith('.') &&
      specifier.endsWith('.js')
    ) {
      const target = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL)
      if (existsSync(target)) {
        return next(target.href, context)
      }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(src.href) && url.endsWith('.txt')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))}`,
      }
    }
    return next(url, context)
  },
})

const { DOCUMENT_BLOCK_LIMIT, planDocumentBudget } = await import(
  '../src/services/chat/documentBudget.ts'
)
const { toRequestMessages } = await import('../src/services/chat/reply.ts')

const doc = (id) => ({
  id,
  serverId: `file-${id}`,
  name: `${id}.pdf`,
  size: 1024,
  isImage: false,
  mimeType: 'application/pdf',
})
const img = (id) => ({
  id,
  serverId: `file-${id}`,
  name: `${id}.png`,
  size: 1024,
  isImage: true,
  mimeType: 'image/png',
})
const inlineDoc = (id) => ({
  id,
  serverId: null,
  name: `${id}.md`,
  size: 10,
  isImage: false,
  mimeType: 'text/markdown',
  inline: true,
  inlineText: 'inline body',
})

const user = (id, files = [], content = 'question') => ({
  id,
  role: 'user',
  content,
  files,
  createdAt: 1,
})
const assistant = (id, text = 'answer') => ({
  id,
  role: 'assistant',
  createdAt: 2,
  model: 'deepseek-flash',
  prefix: false,
  status: 'done',
  blocks: [{ type: 'text', text }],
})

/** 数一条请求里所有 document 块（与线上报错同一口径）。 */
const countDocuments = (messages) =>
  messages.reduce((sum, message) => {
    if (typeof message.content === 'string') {
      return sum
    }
    return sum + message.content.filter((block) => block.type === 'document').length
  }, 0)

test('限制常量就是服务端那个 20', () => {
  assert.equal(DOCUMENT_BLOCK_LIMIT, 20)
})

test('21 个文档按「保新弃旧」砍到 20，摘掉最旧的那一个', () => {
  const rounds = [
    user('u1', Array.from({ length: 7 }, (_, i) => doc(`old-${i}`))),
    user('u2', Array.from({ length: 7 }, (_, i) => doc(`mid-${i}`))),
  ]
  const question = user('u3', Array.from({ length: 7 }, (_, i) => doc(`new-${i}`)))
  const result = planDocumentBudget(rounds, question)

  assert.equal(result.total, 21)
  assert.equal(result.omitted, 1, '只摘掉超出的那 1 个')
  const kept = result.pruned.get('u1')
  assert.ok(kept, '最旧的提问要被改写')
  assert.equal(kept.files.length, 6, '最旧那条少一个')
  assert.equal(result.pruned.has('u2'), false, '中间的没超，不动')
  assert.equal(result.pruned.has('u3'), false, '本轮的最优先，不动')
})

test('20 个以内完全不改写（不产生无谓的对象复制）', () => {
  const rounds = [user('u1', Array.from({ length: 10 }, (_, i) => doc(`a-${i}`)))]
  const question = user('u2', Array.from({ length: 10 }, (_, i) => doc(`b-${i}`)))
  const result = planDocumentBudget(rounds, question)
  assert.equal(result.total, 20)
  assert.equal(result.omitted, 0)
  assert.equal(result.pruned.size, 0)
})

test('图片与内联附件不占 document 预算', () => {
  const rounds = [user('u1', Array.from({ length: 30 }, (_, i) => img(`i-${i}`)))]
  const question = user('u2', Array.from({ length: 5 }, (_, i) => inlineDoc(`t-${i}`)))
  const result = planDocumentBudget(rounds, question)
  assert.equal(result.total, 0, '图片与 inline 都不算 document 块')
  assert.equal(result.omitted, 0)
  assert.equal(result.pruned.size, 0, '整条都不该被改写')
})

test('单条提问自身超限：保留最前面的，其余丢弃', () => {
  const result = planDocumentBudget([], user('u1', Array.from({ length: 25 }, (_, i) => doc(`x-${i}`))))
  assert.equal(result.total, 25)
  assert.equal(result.omitted, 5)
  const kept = result.pruned.get('u1')
  assert.equal(kept.files.length, 20)
  assert.deepEqual(
    kept.files.map((f) => f.id),
    Array.from({ length: 20 }, (_, i) => `x-${i}`)
  )
})

test('预算会保留图片：文档被摘掉时图片块一个不少', () => {
  const rounds = [user('u1', [img('p1'), doc('d1'), img('p2'), doc('d2')])]
  const question = user('u2', Array.from({ length: 19 }, (_, i) => doc(`n-${i}`)))
  const result = planDocumentBudget(rounds, question)
  const kept = result.pruned.get('u1')
  assert.equal(kept.files.filter((f) => f.isImage).length, 2, '两张图片都留着')
  assert.equal(kept.files.filter((f) => !f.isImage).length, 1, '文档只留预算内的一个')
})

test('端到端：21 个文档的请求只会发出 20 个 document 块，并回调摘除数量', () => {
  const history = [
    user('u1', Array.from({ length: 11 }, (_, i) => doc(`h1-${i}`))),
    assistant('a1'),
    user('u2', Array.from({ length: 10 }, (_, i) => doc(`h2-${i}`))),
    assistant('a2'),
  ]
  const question = user('u3', [], 'latest question')
  let omitted = -1
  const messages = toRequestMessages(
    history,
    question,
    undefined,
    false,
    undefined,
    undefined,
    false,
    true,
    null,
    (count) => {
      omitted = count
    }
  )
  assert.equal(countDocuments(messages), 20, '请求里最多 20 个 document 块')
  assert.equal(omitted, 1, '回调告知摘掉了 1 个')
})

test('端到端：没超限时回调不会被调用（避免每轮都弹提示）', () => {
  const history = [
    user('u1', Array.from({ length: 5 }, (_, i) => doc(`h-${i}`))),
    assistant('a1'),
  ]
  const question = user('u2', Array.from({ length: 5 }, (_, i) => doc(`q-${i}`)))
  let called = 0
  const messages = toRequestMessages(
    history,
    question,
    undefined,
    false,
    undefined,
    undefined,
    false,
    true,
    null,
    () => {
      called += 1
    }
  )
  assert.equal(countDocuments(messages), 10)
  assert.equal(called, 0)
})

test('端到端：只有附件的提问被摘空后，不该发出空消息', () => {
  const history = [
    user('u1', Array.from({ length: 11 }, (_, i) => doc(`o-${i}`)), ''),
    assistant('a1'),
  ]
  // 本轮独占 20 个文档，预算用满：历史那条（11 个、且没有文字）会被全部摘掉，只剩空附件
  const question = user('u2', Array.from({ length: 20 }, (_, i) => doc(`n-${i}`)), 'here')
  const messages = toRequestMessages(
    history,
    question,
    undefined,
    false,
    undefined,
    undefined,
    false,
    true,
    null,
    () => {}
  )
  assert.equal(countDocuments(messages), 20, '预算内 20 个，全部来自本轮')
  // 历史那条提问被摘空（没有文字 + 附件全丢），应当连同回答一起省略
  assert.equal(
    messages.filter((message) => message.role === 'assistant').length,
    0,
    '被摘空的历史提问连同它的回答一起省略，不能留下空 content'
  )
  // 也不能发出 content 为空的 user 消息
  for (const message of messages) {
    if (message.role === 'user' && Array.isArray(message.content)) {
      assert.ok(message.content.length > 0, 'user 消息的 content 不能为空')
    }
  }
})

test('接线：store 把摘除数量接到提示上，三语都有文案', () => {
  const store = readFileSync(new URL('../src/services/chat/store.ts', src), 'utf8')
  assert.match(store, /key: 'requestDocumentsLimit'/, 'store 要提示文档被省略')

  for (const file of ['zh.ts', 'en.ts', 'zhTW.ts']) {
    const text = readFileSync(new URL(`../src/i18n/${file}`, src), 'utf8')
    assert.ok(text.includes('requestDocumentsLimit:'), `${file} 缺少 requestDocumentsLimit`)
  }
})
