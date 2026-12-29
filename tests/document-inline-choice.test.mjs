// 2.7.80 回归锁：接收附件时的文档块预检与选择窗（issue #28）
//
// issue #28 原文：
//   When the client receive the 21st(or more) file and it is a text-only,
//   pop up a selection window: choose to combine the file into "user"
//   and prevent making too many document blocks.
//
// 2.7.79 已经是「事后保新弃旧」，这里锁的是「事前让用户选」：
// 计数口径必须与 reply.ts 的组装完全一致，否则弹窗会在不该弹的时候弹。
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

const {
  countDraftDocuments,
  countHistoryDocuments,
  isDocumentDraftAttachment,
  planDocumentInlineChoice,
} = await import('../src/services/chat/documentLimit.ts')
const { requestDocumentChoice, settleDocumentChoice, useDocumentChoice } = await import(
  '../src/services/chat/documentChoice.ts'
)
const { DOCUMENT_BLOCK_LIMIT } = await import('../src/services/chat/documentBudget.ts')

const doc = (id) => ({
  id,
  serverId: `file-${id}`,
  name: `${id}.pdf`,
  size: 1024,
  isImage: false,
  mimeType: 'application/pdf',
})
const image = (id) => ({
  id,
  serverId: `file-${id}`,
  name: `${id}.png`,
  size: 1024,
  isImage: true,
  mimeType: 'image/png',
})
const localOnly = (id) => ({
  id,
  serverId: null,
  name: `${id}.pdf`,
  size: 1024,
  isImage: false,
  mimeType: 'application/pdf',
})

const user = (id, files = [], content = 'q') => ({
  id,
  role: 'user',
  content,
  files,
  createdAt: 1,
})
const assistant = (id, text = 'answer', extra = {}) => ({
  id,
  role: 'assistant',
  createdAt: 2,
  model: 'deepseek-flash',
  prefix: false,
  status: 'done',
  blocks: [{ type: 'text', text }],
  ...extra,
})
const session = (messages, extra = {}) => ({
  id: 's1',
  title: 't',
  createdAt: 1,
  updatedAt: 1,
  messages,
  ...extra,
})

const draft = (over = {}) => ({ id: 'a', file: null, isImage: false, ...over })

test('上限常量仍是服务端那个 20', () => {
  assert.equal(DOCUMENT_BLOCK_LIMIT, 20)
})

test('草稿附件口径：图片与已并入正文的不占文档块', () => {
  assert.equal(isDocumentDraftAttachment(draft()), true)
  assert.equal(isDocumentDraftAttachment(draft({ isImage: true })), false)
  assert.equal(isDocumentDraftAttachment(draft({ inline: true })), false)
  assert.equal(
    countDraftDocuments([draft(), draft({ isImage: true }), draft({ inline: true }), draft()]),
    2
  )
  assert.equal(countDraftDocuments([]), 0)
})

test('预检：没超限就不该弹窗（累加到刚好 20 也不弹）', () => {
  const plan = planDocumentInlineChoice({
    historyDocuments: 18,
    draftDocuments: 1,
    files: [{ cost: 1, inlineable: true }],
  })
  assert.deepEqual(plan.overLimit, [])
  assert.deepEqual(plan.inlineCandidates, [])
  assert.equal(plan.projected, 20)
  assert.equal(plan.limit, 20)
})

test('预检：第 21 个越线，纯文本才进候选', () => {
  const plan = planDocumentInlineChoice({
    historyDocuments: 20,
    draftDocuments: 0,
    files: [
      { cost: 1, inlineable: true },
      { cost: 1, inlineable: false },
    ],
  })
  // 两个都越线，但只有第一个可以并入正文
  assert.deepEqual(plan.overLimit, [0, 1])
  assert.deepEqual(plan.inlineCandidates, [0])
  assert.equal(plan.projected, 22)
})

test('预检：一次加多个时只有真正越线的算超限（前面的照常加入）', () => {
  const plan = planDocumentInlineChoice({
    historyDocuments: 17,
    draftDocuments: 0,
    files: [
      { cost: 1, inlineable: true },
      { cost: 1, inlineable: true },
      { cost: 1, inlineable: true },
      { cost: 1, inlineable: true },
    ],
  })
  // 17 → 18 → 19 → 20 → 21：只有第 4 个越线
  assert.deepEqual(plan.overLimit, [3])
  assert.deepEqual(plan.inlineCandidates, [3])
})

test('预检：占 0 个文档块的文件（图片 / 已并入正文）永远不会触发弹窗', () => {
  const plan = planDocumentInlineChoice({
    historyDocuments: 25,
    draftDocuments: 0,
    files: [
      { cost: 0, inlineable: true },
      { cost: 0, inlineable: false },
    ],
  })
  assert.deepEqual(plan.overLimit, [])
  assert.deepEqual(plan.inlineCandidates, [])
})

test('预检：全部越线文件都不是纯文本时没有候选（退回 2.7.79 的自动省略）', () => {
  const plan = planDocumentInlineChoice({
    historyDocuments: 20,
    draftDocuments: 0,
    files: [{ cost: 1, inlineable: false }],
  })
  assert.deepEqual(plan.overLimit, [0])
  assert.deepEqual(plan.inlineCandidates, [])
})

test('历史计数：只数真正会变成 document 块的附件', () => {
  const s = session([
    user('u1', [doc('d1'), doc('d2'), image('i1'), localOnly('l1')]),
    assistant('a1'),
    user('u2', [doc('d3')]),
    assistant('a2'),
  ])
  // 2 + 0（图片）+ 0（没有 serverId）+ 1
  assert.equal(countHistoryDocuments(s), 3)
})

test('历史计数：新对话与空会话都是 0', () => {
  assert.equal(countHistoryDocuments(null), 0)
  assert.equal(countHistoryDocuments(undefined), 0)
  assert.equal(countHistoryDocuments(session([])), 0)
})

test('历史计数：没有可用回答的轮次不进请求（与 getContextRounds 同口径）', () => {
  const s = session([
    user('u1', [doc('d1')]),
    // 没有回答的提问：整轮不进上下文
    user('u2', [doc('d2')]),
    assistant('a2'),
  ])
  assert.equal(countHistoryDocuments(s), 1)
})

test('历史计数：被裁剪（pruned）的消息出局', () => {
  const s = session([
    { ...user('u1', [doc('d1')]), pruned: true },
    assistant('a1'),
    user('u2', [doc('d2')]),
    assistant('a2'),
  ])
  assert.equal(countHistoryDocuments(s), 1)
})

test('历史计数：压缩摘要覆盖的轮次出局', () => {
  const s = session(
    [user('u1', [doc('d1')]), assistant('a1'), user('u2', [doc('d2')]), assistant('a2')],
    { compression: { summary: 's', upToMessageId: 'a1', rounds: 1, at: 1 } }
  )
  // 摘要覆盖到 a1 为止，只剩第二轮
  assert.equal(countHistoryDocuments(s), 1)
})

test('选择窗：请求挂起、选择交回服务层', async () => {
  const pending = requestDocumentChoice({
    names: ['a.txt'],
    overLimit: 1,
    inlineable: 1,
    projected: 21,
    limit: 20,
  })
  assert.equal(useDocumentChoice.getState().request?.names[0], 'a.txt')
  settleDocumentChoice('inline')
  assert.equal(await pending, 'inline')
  assert.equal(useDocumentChoice.getState().request, null)
})

test('选择窗：没有待决请求时 settle 是空操作', () => {
  settleDocumentChoice('cancel')
  assert.equal(useDocumentChoice.getState().request, null)
})

test('选择窗：两个添加动作叠在一起时，上一个按「取消」收尾，不会互相顶掉', async () => {
  const first = requestDocumentChoice({
    names: ['first.txt'],
    overLimit: 1,
    inlineable: 1,
    projected: 21,
    limit: 20,
  })
  const second = requestDocumentChoice({
    names: ['second.txt'],
    overLimit: 1,
    inlineable: 1,
    projected: 21,
    limit: 20,
  })
  assert.equal(await first, 'cancel')
  assert.equal(useDocumentChoice.getState().request?.names[0], 'second.txt')
  settleDocumentChoice('document')
  assert.equal(await second, 'document')
})

test('接线：草稿预检、弹窗组件、App 挂载与三语文案都在位', () => {
  const read = (path) => readFileSync(new URL(path, src), 'utf8')

  const drafts = read('services/chat/drafts.ts')
  assert.match(drafts, /from '\.\/documentLimit\.js'/, 'drafts 要用预检')
  assert.match(drafts, /requestDocumentChoice/, 'drafts 要发起选择请求')
  assert.match(drafts, /historyDocuments/, 'addDraftFiles 要接收历史占用数')
  // 并入正文走既有的 inline 通道：不上传、发送时读正文
  assert.match(drafts, /inline: true/, '选择「并入正文」要落成 inline 附件')

  const dialog = read('components/chatInput/DocumentLimitDialog.tsx')
  assert.match(dialog, /settleDocumentChoice\('inline'\)/, '弹窗要有「并入正文」')
  assert.match(dialog, /settleDocumentChoice\('document'\)/, '弹窗要有「仍作为文档」')
  assert.match(dialog, /settleDocumentChoice\('cancel'\)/, '弹窗要有「取消」')

  assert.match(read('app/App.tsx'), /<DocumentLimitDialog \/>/, 'App 要挂载弹窗')

  for (const file of ['zh.ts', 'en.ts', 'zhTW.ts']) {
    const text = read(`i18n/${file}`)
    for (const key of [
      'documentLimitDialogTitle',
      'documentLimitDialogBody',
      'documentLimitDialogFiles',
      'documentLimitDialogNotInlineable',
      'documentLimitDialogCombine',
      'documentLimitDialogKeep',
      'documentLimitDialogCancel',
    ]) {
      assert.ok(text.includes(`${key}:`), `${file} 缺少 ${key}`)
    }
  }
})
