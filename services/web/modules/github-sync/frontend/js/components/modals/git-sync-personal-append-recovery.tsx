import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FetchError, getJSON, postJSON } from '@/infrastructure/fetch-json'
import Notification from '@/shared/components/notification'
import OLButton from '@/shared/components/ol/ol-button'
import { OLModalBody } from '@/shared/components/ol/ol-modal'

type Attempt = {
  direction: 'personal-append'
  attemptId: string
  linkId: string
}

type RecoveryState =
  | {
      status: 'loading' | 'none' | 'unavailable' | 'observed' | 'not-dispatched'
    }
  | { status: 'ready' | 'checking' | 'pending'; attempt: Attempt }

function preview(result: unknown): RecoveryState {
  if (
    !result ||
    typeof result !== 'object' ||
    !('attempts' in result) ||
    !Array.isArray(result.attempts)
  )
    return { status: 'unavailable' }
  const attempts = result.attempts.filter(
    item => item?.direction === 'personal-append'
  )
  if (attempts.length === 0) return { status: 'none' }
  const [{ attemptId, linkId }] = attempts
  if (
    attempts.length !== 1 ||
    typeof attemptId !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(attemptId) ||
    typeof linkId !== 'string' ||
    !/^[a-f0-9]{24}$/.test(linkId)
  )
    return { status: 'unavailable' }
  return {
    status: 'ready',
    attempt: { direction: 'personal-append', attemptId, linkId },
  }
}

function settlement(result: unknown): RecoveryState {
  if (
    result &&
    typeof result === 'object' &&
    'outcome' in result &&
    result.outcome === 'settled' &&
    'effect' in result &&
    (result.effect === 'observed' || result.effect === 'not-dispatched')
  )
    return { status: result.effect }
  return { status: 'unavailable' }
}

export default function GitSyncPersonalAppendRecovery({
  projectId,
  handleRefresh,
}: {
  projectId: string
  handleRefresh: () => void
}) {
  const { t } = useTranslation()
  const heading = useId()
  const path = `/project/${projectId}/github-sync/delegation/recovery`
  const [state, setState] = useState<RecoveryState>({ status: 'loading' })
  const settling = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    getJSON<unknown>(path, { signal: controller.signal }).then(
      result => {
        if (!controller.signal.aborted) setState(preview(result))
      },
      () => {
        if (!controller.signal.aborted) setState({ status: 'unavailable' })
      }
    )
    return () => {
      controller.abort()
      settling.current?.abort()
    }
  }, [path])

  async function recover(attempt: Attempt) {
    if (settling.current) return
    const controller = new AbortController()
    settling.current = controller
    setState({ status: 'checking', attempt })
    try {
      const result = await postJSON<unknown>(path, {
        body: attempt,
        signal: controller.signal,
      })
      if (!controller.signal.aborted) setState(settlement(result))
    } catch (error) {
      if (!controller.signal.aborted)
        setState(
          error instanceof FetchError && error.response?.status === 409
            ? { status: 'pending', attempt }
            : { status: 'unavailable' }
        )
    } finally {
      settling.current = null
    }
  }

  if (state.status === 'loading') return null
  const attempt = 'attempt' in state ? state.attempt : undefined
  const checking = state.status === 'checking'
  const settled =
    state.status === 'observed' || state.status === 'not-dispatched'
  const feedback = {
    pending: t('github_sync_personal_append_recovery_pending', {
      defaultValue: 'The interrupted sync still needs review.',
    }),
    observed: t('github_sync_personal_append_recovery_observed', {
      defaultValue:
        'The GitHub result and the saved sync checkpoint now match.',
    }),
    'not-dispatched': t('github_sync_personal_append_recovery_not_dispatched', {
      defaultValue:
        'The interrupted sync was cleared without publishing a GitHub commit.',
    }),
    none: t('github_sync_personal_append_recovery_none', {
      defaultValue: 'There is no interrupted personal sync to check.',
    }),
    unavailable: t('github_sync_personal_append_recovery_unavailable', {
      defaultValue: 'The interrupted personal sync could not be checked.',
    }),
    ready: undefined,
    checking: undefined,
  }[state.status]

  return (
    <OLModalBody>
      <section aria-labelledby={heading}>
        <h3 id={heading} className="fs-6">
          {t('github_sync_personal_append_recovery_heading', {
            defaultValue: 'Interrupted personal GitHub sync',
          })}
        </h3>
        {feedback && (
          <Notification
            type={
              settled ? 'success' : state.status === 'none' ? 'info' : 'warning'
            }
            ariaLive="polite"
            content={feedback}
          />
        )}
        <OLButton
          variant="secondary"
          aria-disabled={checking || undefined}
          onClick={() => {
            if (attempt) void recover(attempt)
            else handleRefresh()
          }}
        >
          {checking
            ? t('github_sync_delegated_mixed_recovery_checking')
            : attempt
              ? t('github_sync_personal_append_recovery_check', {
                  defaultValue: 'Check and settle interrupted personal sync',
                })
              : t('github_sync_personal_append_recovery_refresh', {
                  defaultValue: 'Refresh GitHub Sync',
                })}
        </OLButton>
      </section>
    </OLModalBody>
  )
}
