import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { debugConsole } from '@/utils/debugging'
import { FetchError, postJSON } from '@/infrastructure/fetch-json'
import useAsync from '@/shared/hooks/use-async'
import useIsMounted from '@/shared/hooks/use-is-mounted'
import { OLModalBody, OLModalFooter } from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'
import Notification from '@/shared/components/notification'
import {
  GitSyncModalStatus,
  GitSyncSelection,
  ProjectSyncState,
} from '../../types/git-sync-types'
import {
  delegatedSyncProblem,
  isGitSyncAccessError,
} from '../../utils/git-sync-credential'

import { useReferencesContext } from '@/features/ide-react/context/references-context'

type GitSyncMergeModalProps = {
  handleHide: () => void
  modalStatus: GitSyncModalStatus
  setModalStatus: (modalStatus: GitSyncModalStatus) => void
  setProjectSyncState: (projectSyncState: ProjectSyncState) => void
  commitMessage: string
  setCommitMessage: (message: string) => void
  projectId: string
  credential?: GitSyncSelection
  canSyncDelegated?: boolean
}

const GitSyncMergeModal = ({
  handleHide,
  modalStatus,
  setModalStatus,
  setProjectSyncState,
  commitMessage,
  setCommitMessage,
  projectId,
  credential,
  canSyncDelegated,
}: GitSyncMergeModalProps) => {
  const { t } = useTranslation()
  const { error, isError, isLoading, setError, runAsync } =
    useAsync<ProjectSyncState>()
  const { indexAllReferences } = useReferencesContext()
  const isMounted = useIsMounted()
  const startedDelegated = useRef(false)
  const problem =
    credential?.mode === 'delegated' ? delegatedSyncProblem(error) : undefined

  useEffect(() => {
    if (modalStatus !== 'run-merge' && modalStatus !== 'run-merge-resolved')
      return

    const claimConflictIsResolved = modalStatus === 'run-merge-resolved'
    if (credential?.mode === 'delegated') {
      if (startedDelegated.current) return
      if (!canSyncDelegated || claimConflictIsResolved) {
        setModalStatus('delegated-unavailable')
        return
      }
      startedDelegated.current = true
    }

    runAsync(
      postJSON<ProjectSyncState>(`/project/${projectId}/github-sync/merge`, {
        body: {
          message: commitMessage,
          claimConflictIsResolved,
          ...(credential?.mode === 'delegated' ? credential : {}),
        },
      })
    )
      .then(async data => {
        if (
          data.mergeStatus !== 'clean' &&
          (credential?.mode === 'delegated' || data.mergeStatus !== 'conflict')
        ) {
          throw new Error('Unexpected GitHub merge status')
        }

        if (isMounted.current) {
          setProjectSyncState(data)
          setCommitMessage('')
          setModalStatus(
            credential?.mode === 'delegated'
              ? 'loading'
              : data.mergeStatus === 'clean'
                ? 'merge-overview'
                : 'show-conflict'
          )
        }

        if (data.mergeStatus === 'clean') {
          await postJSON(`/project/${projectId}/flush`).catch(error =>
            debugConsole.error(error)
          )
          indexAllReferences(true)
        }
      })
      .catch((error: unknown) => {
        if (!isMounted.current) return
        if (!(error instanceof FetchError)) {
          setError(
            error instanceof Error ? error : new Error('GitHub sync failed')
          )
          return
        }
        if (credential?.mode === 'delegated') {
          if (!delegatedSyncProblem(error) && isGitSyncAccessError(error))
            setModalStatus('delegated-unavailable')
          return
        }
        if ([403, 404].includes(error.response?.status ?? 0)) {
          setModalStatus('loading')
        }
      })
  }, [
    modalStatus,
    projectId,
    commitMessage,
    credential,
    canSyncDelegated,
    runAsync,
  ])

  if (!isLoading && !isError) return

  return (
    <>
      <OLModalBody>
        {isLoading && (
          <div role="status" className="loading align-items-start">
            <div
              aria-hidden="true"
              data-testid="ol-spinner"
              className="spinner-border spinner-border-sm"
            ></div>

            {t('importing_and_merging_changes_in_github')}
          </div>
        )}
        {error && (
          <Notification
            type={problem ? 'warning' : 'error'}
            content={problem ? problem(t) : t('generic_something_went_wrong')}
          />
        )}
      </OLModalBody>

      <OLModalFooter>
        {error && (
          <OLButton variant="primary" onClick={() => setModalStatus('loading')}>
            {t(problem ? 'refresh' : 'github_sync_check_status')}
          </OLButton>
        )}
        <OLButton variant="secondary" onClick={handleHide}>
          {t('close')}
        </OLButton>
      </OLModalFooter>
    </>
  )
}

export default GitSyncMergeModal
