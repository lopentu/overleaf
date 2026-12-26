import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useDetachCompileContext as useCompileContext } from '../../../shared/context/detach-compile-context'
import { useProjectContext } from '@/shared/context/project-context'
import { isSmallDevice } from '@/infrastructure/event-tracking'
import OLTooltip from '@/shared/components/ol/ol-tooltip'
import OLButton from '@/shared/components/ol/ol-button'
import MaterialIcon from '@/shared/components/material-icon'
import { useEditorAnalytics } from '@/shared/hooks/use-editor-analytics'

function PdfHybridDownloadButton() {
  const {
    compiling,
    editedSinceCompileStarted,
    error,
    pdfDownloadUrl,
    showLogs,
    stoppedOnFirstError,
  } = useCompileContext()
  const compileFailed = Boolean(error || stoppedOnFirstError)
  if (showLogs) {
    if (!compileFailed || compiling || !pdfDownloadUrl) {
      return null
    }
    return (
      <PreviousPdfDownloadButton key={pdfDownloadUrl} url={pdfDownloadUrl} />
    )
  }

  return (
    <PdfDownloadButton
      pdfDownloadUrl={pdfDownloadUrl}
      isPrevious={compiling || editedSinceCompileStarted || compileFailed}
    />
  )
}

function PreviousPdfDownloadButton({ url }: { url: string }) {
  const [available, setAvailable] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 5000)
    // The compile cache can prune the old build even while its URL is retained
    // in the editor. Check the specific artifact before offering it in the logs.
    fetch(url, {
      method: 'HEAD',
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
    })
      .then(response => {
        if (!controller.signal.aborted) {
          setAvailable(
            response.ok &&
              response.headers.get('Content-Type')?.split(';', 1)[0] ===
                'application/pdf'
          )
        }
      })
      .catch(() => {
        // An unavailable artifact leaves the export hidden.
      })
      .finally(() => window.clearTimeout(timeout))
    return () => {
      window.clearTimeout(timeout)
      controller.abort()
    }
  }, [url])

  if (!available) {
    return null
  }
  return <PdfDownloadButton pdfDownloadUrl={url} isPrevious />
}

function PdfDownloadButton({
  pdfDownloadUrl,
  isPrevious,
}: {
  pdfDownloadUrl?: string
  isPrevious: boolean
}) {
  const { sendEvent } = useEditorAnalytics()
  const { projectId } = useProjectContext()
  const { t } = useTranslation()

  const label =
    pdfDownloadUrl && isPrevious
      ? t('download_last_compiled_pdf')
      : t('download_pdf')
  const description = pdfDownloadUrl
    ? label
    : t('please_compile_pdf_before_download')

  function handleOnClick(e: React.MouseEvent) {
    const event = e as React.MouseEvent<HTMLAnchorElement>
    if (event.currentTarget.dataset.disabled === 'true') {
      event.preventDefault()
      return
    }

    sendEvent('download-pdf-button-click', {
      projectId,
      location: 'pdf-preview',
      isSmallDevice,
    })
  }

  return (
    <OLTooltip
      id="download-pdf"
      description={description}
      overlayProps={{ placement: 'bottom' }}
    >
      <OLButton
        onClick={handleOnClick}
        variant="link"
        className="pdf-toolbar-btn"
        draggable={false}
        data-disabled={!pdfDownloadUrl}
        disabled={!pdfDownloadUrl}
        download
        href={pdfDownloadUrl || '#'}
        target="_blank"
        style={{ pointerEvents: 'auto' }}
        aria-label={label}
      >
        <MaterialIcon type="download" />
      </OLButton>
    </OLTooltip>
  )
}

export default PdfHybridDownloadButton
