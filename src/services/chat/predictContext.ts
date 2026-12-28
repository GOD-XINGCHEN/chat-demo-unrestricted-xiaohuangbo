/**
 * 预填上下文读取（2.7.77）：从会话里取「当前可见分支 + 未被裁剪」的对话正文。
 *
 * 单独成模块是为了让 predict.ts 保持 Node 可直接加载（单测要用）：
 * 这里 import 的 chat store / 分支 / 正文提取都依赖浏览器环境。
 */
import { getRequestHistory, getVisibleMessages } from './branches.js'
import { getReplyAnswerText } from './reply.js'
import { useChatStore } from './store.js'
import type { PredictContextEntry } from './predictText.js'

/**
 * 读当前会话的可见对话：用户提问取正文，助手回复取正文（思考块、工具块不算）。
 * 没有会话、缓存里没有这个会话、或一条有正文的消息都没有时返回空数组，
 * 调用方据此判断「没有上下文就不预填」。
 */
export const readPredictContext = (sessionId: string | null): PredictContextEntry[] => {
  if (sessionId === null) {
    return []
  }
  const session = useChatStore.getState().sessionCache[sessionId]
  if (!session) {
    return []
  }
  const entries: PredictContextEntry[] = []
  for (const message of getRequestHistory(getVisibleMessages(session))) {
    if (message.role !== 'user' && message.role !== 'assistant') {
      continue
    }
    const text = (
      message.role === 'user' ? message.content : getReplyAnswerText(message)
    ).trim()
    if (text !== '') {
      entries.push({ role: message.role, text })
    }
  }
  return entries
}
