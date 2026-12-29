import { useTranslate } from '../../i18n/index.js'
import { settleDocumentChoice, useDocumentChoice } from '../../services/chat/documentChoice.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'

/**
 * 文档上限选择窗（2.7.80，issue #28）。
 *
 * 加文件时如果会把下一轮请求推过服务端 20 个 document 块、且该文件是纯文本，
 * 由 drafts.ts 发起请求、这里渲染：并入提问正文 / 仍作为文档附件 / 取消。
 * 点遮罩或按 Esc 等价于「取消」，与 Modal 的其它用法一致。
 */
export const DocumentLimitDialog = () => {
  const t = useTranslate()
  const request = useDocumentChoice((state) => state.request)
  if (!request) {
    return null
  }
  const notInlineable = request.overLimit - request.inlineable
  return (
    <Modal
      title={t('documentLimitDialogTitle')}
      onClose={() => settleDocumentChoice('cancel')}
      footer={
        <>
          <Button variant="outlined" onClick={() => settleDocumentChoice('cancel')}>
            {t('documentLimitDialogCancel')}
          </Button>
          <Button variant="outlined" onClick={() => settleDocumentChoice('document')}>
            {t('documentLimitDialogKeep')}
          </Button>
          <Button onClick={() => settleDocumentChoice('inline')}>
            {t('documentLimitDialogCombine')}
          </Button>
        </>
      }
    >
      <p>
        {t('documentLimitDialogBody', {
          count: request.inlineable,
          limit: request.limit,
          projected: request.projected,
        })}
      </p>
      <p>{t('documentLimitDialogFiles')}</p>
      <ul>
        {request.names.map((name, index) => (
          <li key={`${index}-${name}`}>{name}</li>
        ))}
      </ul>
      {notInlineable > 0 ? (
        <p>{t('documentLimitDialogNotInlineable', { count: notInlineable })}</p>
      ) : null}
    </Modal>
  )
}
