import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FetchError, getJSON, postJSON } from '@/infrastructure/fetch-json'
import Notification from '@/shared/components/notification'
import OLButton from '@/shared/components/ol/ol-button'
import useIsMounted from '@/shared/hooks/use-is-mounted'

type DelegatedRecoveryAttempt = {
  direction: 'incoming' | 'outgoing' | 'mixed'
  attemptId: string
  expectedRevision: string
}
type RecoveryAttempt =
  | DelegatedRecoveryAttempt
  | {
      direction: 'personal-append'
      attemptId: string
      linkId: string
    }

type StructuralRecovery = {
  attemptId: string
  expectedRevision: string
  linkId: string
  intentDigest: string
  prefixDigest: string
  verifiedCount: number
  dispatchedCount: number
  totalCount: number
  remainingCount: number
  pendingTicket: boolean
  canResume: boolean
}

type RecoveryState = {
  attempts: RecoveryAttempt[]
  structural?: StructuralRecovery
}
type RecoveryStatus = 'pending' | 'settled' | 'unavailable'
type Props = { projectId: string; revision: string }

export default function GitSyncMixedRecovery({ projectId, revision }: Props) {
  const { t } = useTranslation()
  const heading = useId()
  const structuralHeading = useId()
  const isMounted = useIsMounted()
  const path = `/project/${projectId}/github-sync/delegation/recovery`
  const [attempt, setAttempt] = useState<DelegatedRecoveryAttempt>()
  const [status, setStatus] = useState<RecoveryStatus>()
  const [structural, setStructural] = useState<StructuralRecovery>()
  const [structuralStatus, setStructuralStatus] = useState<RecoveryStatus>()
  const [structuralAction, setStructuralAction] = useState<'check' | 'resume'>()
  const [checking, setChecking] = useState(false)
  const currentStructural =
    structural?.expectedRevision === revision ? structural : undefined
  const canResume =
    !!currentStructural?.canResume &&
    !currentStructural.pendingTicket &&
    currentStructural.verifiedCount > 0 &&
    currentStructural.verifiedCount === currentStructural.dispatchedCount &&
    currentStructural.remainingCount > 0

  useEffect(() => {
    const controller = new AbortController()
    getJSON<RecoveryState>(path, {
      signal: controller.signal,
    }).then(
      ({ attempts, structural }) => {
        if (!controller.signal.aborted) {
          setStructural(
            structural?.expectedRevision === revision ? structural : undefined
          )
          setAttempt(
            attempts.find(
              (item): item is DelegatedRecoveryAttempt =>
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

  async function recoverStructural(action: 'check' | 'resume') {
    if (!currentStructural || checking || (action === 'resume' && !canResume))
      return
    const { attemptId, expectedRevision, linkId, prefixDigest } =
      currentStructural
    setChecking(true)
    setStructuralAction(action)
    setStructuralStatus(undefined)
    let settled = false
    try {
      const result = await postJSON<{ outcome: 'settled' }>(path, {
        body:
          action === 'resume'
            ? {
                direction: 'structural-resume',
                attemptId,
                expectedRevision,
                linkId,
                prefixDigest,
              }
            : { direction: 'incoming', attemptId, expectedRevision },
      })
      if (!isMounted.current) return
      settled = result.outcome === 'settled'
      setStructuralStatus(settled ? 'settled' : 'pending')
    } catch (error) {
      if (isMounted.current) {
        setStructuralStatus(
          error instanceof FetchError && error.response?.status === 409
            ? 'pending'
            : 'unavailable'
        )
      }
    } finally {
      if (isMounted.current) {
        // Any unresolved reply may have verified another ticket. Read the
        // current exact prefix before displaying another explicit action.
        // Never automatically dispatch a resumed mutation.
        setStructural(undefined)
        if (!settled) {
          try {
            const fresh = await getJSON<RecoveryState>(path)
            if (
              isMounted.current &&
              fresh.structural?.expectedRevision === revision
            )
              setStructural(fresh.structural)
          } catch {
            if (isMounted.current) setStructuralStatus('unavailable')
          }
        }
        if (isMounted.current) setChecking(false)
      }
    }
  }

  if (!attempt && !status && !currentStructural && !structuralStatus)
    return null
  return (
    <>
      {(attempt || status) && (
        <section aria-labelledby={heading}>
          <h3 id={heading} className="fs-6">
            {t('github_sync_delegated_mixed_recovery_heading')}
          </h3>
          {attempt && (
            <>
              <p>{t('github_sync_delegated_mixed_recovery_description')}</p>
              <OLButton
                variant="secondary"
                disabled={checking}
                onClick={recover}
              >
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
      )}
      {(currentStructural || structuralStatus) && (
        <section aria-labelledby={structuralHeading}>
          <h3 id={structuralHeading} className="fs-6">
            {t('github_sync_structural_recovery_heading')}
          </h3>
          {currentStructural && (
            <>
              <p>
                {t('github_sync_structural_recovery_progress', {
                  verified: currentStructural.verifiedCount,
                  total: currentStructural.totalCount,
                })}
              </p>
              {currentStructural.pendingTicket && (
                <p>{t('github_sync_structural_recovery_uncertain')}</p>
              )}
              {!currentStructural.pendingTicket && !canResume && (
                <p>{t('github_sync_structural_recovery_observation_only')}</p>
              )}
              {canResume && (
                <p>{t('github_sync_structural_recovery_resume_description')}</p>
              )}
              <div className="d-flex flex-wrap gap-2">
                <OLButton
                  variant="secondary"
                  disabled={checking}
                  onClick={() => recoverStructural('check')}
                >
                  {t(
                    checking && structuralAction === 'check'
                      ? 'github_sync_structural_recovery_checking'
                      : 'github_sync_structural_recovery_check'
                  )}
                </OLButton>
                {canResume && (
                  <OLButton
                    variant="primary"
                    disabled={checking}
                    onClick={() => recoverStructural('resume')}
                  >
                    {checking && structuralAction === 'resume'
                      ? t('github_sync_structural_recovery_resuming')
                      : t('github_sync_structural_recovery_resume', {
                          count: currentStructural.remainingCount,
                        })}
                  </OLButton>
                )}
              </div>
            </>
          )}
          {structuralStatus && (
            <Notification
              type={structuralStatus === 'settled' ? 'success' : 'warning'}
              ariaLive="polite"
              content={t(`github_sync_structural_recovery_${structuralStatus}`)}
            />
          )}
        </section>
      )}
    </>
  )
}
