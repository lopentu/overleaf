import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FetchError, getJSON, postJSON } from '@/infrastructure/fetch-json'
import Notification from '@/shared/components/notification'
import OLButton from '@/shared/components/ol/ol-button'
import useIsMounted from '@/shared/hooks/use-is-mounted'

type RecoveryAttempt = {
  direction: 'incoming' | 'outgoing' | 'mixed'
  attemptId: string
  expectedRevision: string
}

type Props = { projectId: string; revision: string }

export default function GitSyncMixedRecovery({ projectId, revision }: Props) {
  const { t } = useTranslation()
  const heading = useId()
  const isMounted = useIsMounted()
  const path = `/project/${projectId}/github-sync/delegation/recovery`
  const [attempt, setAttempt] = useState<RecoveryAttempt>()
  const [status, setStatus] = useState<'pending' | 'settled' | 'unavailable'>()
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    getJSON<{ attempts: RecoveryAttempt[] }>(path, {
      signal: controller.signal,
    }).then(
      ({ attempts }) => {
        if (!controller.signal.aborted) {
          setAttempt(
            attempts.find(
              item =>
                item.direction === 'mixed' && item.expectedRevision === revision
            )
          )
        }
      },
      () => {
        if (!controller.signal.aborted) setStatus('unavailable')
      }
    )
    return () => controller.abort()
  }, [path, revision])

  async function recover() {
    if (!attempt || checking || attempt.expectedRevision !== revision) return
    setChecking(true)
    setStatus(undefined)
    try {
      const result = await postJSON<{ outcome: 'settled' }>(path, {
        body: {
          direction: 'mixed',
          attemptId: attempt.attemptId,
          expectedRevision: attempt.expectedRevision,
        },
      })
      if (!isMounted.current) return
      if (result.outcome === 'settled') {
        setAttempt(undefined)
        setStatus('settled')
      }
    } catch (error) {
      if (isMounted.current) {
        setStatus(
          error instanceof FetchError && error.response?.status === 409
            ? 'pending'
            : 'unavailable'
        )
      }
    } finally {
      if (isMounted.current) setChecking(false)
    }
  }

  if (!attempt && !status) return null
  return (
    <section aria-labelledby={heading}>
      <h3 id={heading} className="fs-6">
        {t('github_sync_delegated_mixed_recovery_heading')}
      </h3>
      {attempt && (
        <>
          <p>{t('github_sync_delegated_mixed_recovery_description')}</p>
          <OLButton variant="secondary" disabled={checking} onClick={recover}>
            {t(
              checking
                ? 'github_sync_delegated_mixed_recovery_checking'
                : 'github_sync_delegated_mixed_recovery_check'
            )}
          </OLButton>
        </>
      )}
      {status && (
        <Notification
          type={status === 'settled' ? 'success' : 'warning'}
          ariaLive="polite"
          content={t(`github_sync_delegated_mixed_recovery_${status}`)}
        />
      )}
    </section>
  )
}
