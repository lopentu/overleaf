import { PropsWithChildren } from 'react'
import { useTranslation } from 'react-i18next'
import Notification from '@/shared/components/notification'
import { useDetachCompileContext } from '@/shared/context/detach-compile-context'

export function PdfPreviewMessages({ children }: PropsWithChildren) {
  const {
    codeCheckFailed,
    compiling,
    editedSinceCompileStarted,
    pdfUrl,
    showLogs,
  } = useDetachCompileContext()
  const { t } = useTranslation()

  return (
    <div className="pdf-preview-messages">
      {pdfUrl &&
        !showLogs &&
        !codeCheckFailed &&
        (compiling || editedSinceCompileStarted) && (
          <Notification
            type="info"
            ariaLive="polite"
            iconPlacement="center"
            content={
              compiling
                ? t('showing_last_compiled_pdf')
                : t('recompile_to_include_latest_changes')
            }
          />
        )}
      {children}
    </div>
  )
}
