/**
 * 接收附件时的请求级文档块预检（2.7.80，issue #28）。
 *
 * 2.7.79（issue #27）已经保证请求不会再被服务端拒绝：组装 block 之前按「保新弃旧」摘掉超限的
 * 旧附件。但那是**事后**的——用户加第 21 个文件时没有任何提示，等到发送才被告知旧附件被摘了。
 * issue #28 要的是**事前**的选择：加文件时如果会把请求推过 20 个 document 块、且这个文件是纯文本，
 * 就让用户决定要不要把正文并进 user 消息（并入后不产生 document 块）。
 *
 * 这里只做纯计算：数清「下一轮请求已经占了多少 document 块」，再判断本次要加的文件会不会超限。
 * 不碰 store、不碰草稿状态，方便单测；与 reply.ts 的组装口径保持一致（同一套 getContextRounds、
 * 同一套压缩截止、同一个 isDocumentAttachment）。
 */
import { getRequestHistory, getVisibleMessages } from './branches.js'
import { DOCUMENT_BLOCK_LIMIT, isDocumentAttachment } from './documentBudget.js'
import { getContextRounds } from './reply.js'
import type { Session } from './types.js'

/** 草稿附件是否会变成 document 块（与 prepareDraftMessage → reply.ts 的口径一致）。 */
export const isDocumentDraftAttachment = ({
  inline,
  isImage,
}: {
  inline?: boolean
  isImage: boolean
}): boolean => !inline && !isImage

/** 草稿里已经排队的 document 块数量。 */
export const countDraftDocuments = (
  attachments: readonly { inline?: boolean; isImage: boolean }[]
): number => attachments.filter(isDocumentDraftAttachment).length

/**
 * 历史轮次在下一轮请求里会下发的 document 块数量。
 *
 * 口径与 toRequestMessages 完全一致：当前分支路径 → 去掉被裁剪（pruned）的消息 →
 * 只留「提问 + 有回答的回复」成对轮次 → 被压缩摘要覆盖的轮次出局。
 */
export const countHistoryDocuments = (session: Session | null | undefined): number => {
  if (!session) {
    return 0
  }
  const history = getRequestHistory(getVisibleMessages(session))
  let rounds = getContextRounds(history)
  const compression = session.compression
  if (compression) {
    const cutoff = history.findIndex((message) => message.id === compression.upToMessageId)
    if (cutoff >= 0) {
      const kept = new Set(history.slice(cutoff + 1).map((message) => message.id))
      rounds = rounds.filter(([user]) => kept.has(user.id))
    }
  }
  return rounds.reduce(
    (total, [user]) => total + user.files.filter(isDocumentAttachment).length,
    0
  )
}

export type DocumentBudgetFile = {
  /** 这个文件展开后会变成多少个 document 块 */
  cost: number
  /** 是否纯文本、且正文大小允许并入本轮提问 */
  inlineable: boolean
}

export type DocumentInlinePlan = {
  /** 会把总数推过上限的文件下标（按添加顺序） */
  overLimit: number[]
  /** 其中可以并入正文的：弹窗里列的就是这些 */
  inlineCandidates: number[]
  /** 全部按原样加入后的 document 块总数 */
  projected: number
  limit: number
}

/**
 * 按添加顺序累加，判断哪些文件会把请求推过上限。
 *
 * 累加而不是各自比较：一次加多个文件时，只有真正越线的那几个算超限，
 * 前面刚好填满上限的文件不受影响。
 */
export const planDocumentInlineChoice = ({
  historyDocuments,
  draftDocuments,
  files,
  limit = DOCUMENT_BLOCK_LIMIT,
}: {
  historyDocuments: number
  draftDocuments: number
  files: readonly DocumentBudgetFile[]
  limit?: number
}): DocumentInlinePlan => {
  let running = historyDocuments + draftDocuments
  const overLimit: number[] = []
  const inlineCandidates: number[] = []
  files.forEach((file, index) => {
    if (file.cost <= 0) {
      // 占 0 个文档块（图片、已并入正文）：不可能是它把请求推过上限，
      // 就算历史本身已经超限也不该把它算进越线名单——它也没东西可并入。
      return
    }
    running += file.cost
    if (running <= limit) {
      return
    }
    overLimit.push(index)
    if (file.inlineable) {
      inlineCandidates.push(index)
    }
  })
  return { overLimit, inlineCandidates, projected: running, limit }
}
