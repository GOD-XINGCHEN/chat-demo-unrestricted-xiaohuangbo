/**
 * 文档上限选择窗的请求状态（2.7.80，issue #28）。
 *
 * drafts.ts 是服务层、弹窗是组件层：这里用一个极小的全局 store 把两边接起来——
 * 服务层 await 一个 Promise，组件层渲染 Modal 并在用户点按钮时 resolve。
 * 不依赖 DOM，可以直接在 Node 里单测。
 */
import { create } from 'zustand'

export type DocumentChoice = 'inline' | 'document' | 'cancel'

export type DocumentChoiceRequest = {
  /** 弹窗里列出的文件名（可并入正文的那几个） */
  names: string[]
  /** 会超限的文件总数 */
  overLimit: number
  /** 其中可以并入正文的数量 */
  inlineable: number
  /** 全部按原样加入后的 document 块总数 */
  projected: number
  limit: number
}

type Pending = DocumentChoiceRequest & { resolve: (choice: DocumentChoice) => void }

/** 兜底：弹窗没被渲染时不能让添加动作永远挂着，按「仍作为文档」放行（与旧行为一致）。 */
const FALLBACK_MS = 180_000

export const useDocumentChoice = create<{ request: Pending | null }>(() => ({ request: null }))

/** 弹窗把用户的选择交回服务层；没有待决请求时是空操作。 */
export const settleDocumentChoice = (choice: DocumentChoice) => {
  const pending = useDocumentChoice.getState().request
  if (!pending) {
    return
  }
  useDocumentChoice.setState({ request: null })
  pending.resolve(choice)
}

export const requestDocumentChoice = (request: DocumentChoiceRequest): Promise<DocumentChoice> =>
  new Promise((resolve) => {
    // 上一个还没答的请求按「取消」收尾：两个添加动作叠在一起时不能互相顶掉
    settleDocumentChoice('cancel')
    const timer = setTimeout(() => {
      if (useDocumentChoice.getState().request?.resolve === resolve) {
        settleDocumentChoice('document')
      }
    }, FALLBACK_MS)
    // Node 里别让这个兜底定时器拖住测试进程
    const unref = (timer as unknown as { unref?: () => void }).unref
    if (typeof unref === 'function') {
      unref.call(timer)
    }
    useDocumentChoice.setState({ request: { ...request, resolve } })
  })
