import { useTranslation } from 'react-i18next'
import { useState, useEffect } from 'react'
import {
  OLModalHeader,
  OLModalBody,
  OLModalFooter,
  OLModalTitle,
  OLModal,
} from '@/shared/components/ol/ol-modal'

import { FetchError, getJSON } from '@/infrastructure/fetch-json'
import type { ProjectMember } from '@/shared/context/types/project-metadata'
import OLButton from '@/shared/components/ol/ol-button'
import Notification from '@/shared/components/notification'
import {
  canCleanSyncWithProjectAccess,
  gitSyncCredentialQuery,
  isGitSyncAccessError,
} from '../../utils/git-sync-credential'

import GitSyncLoadingModal from './git-sync-loading-modal'
import GitSyncMergeOverviewModal from './git-sync-merge-overview-modal'
import GitSyncMergeModal from './git-sync-merge-modal'
import GitSyncConflictModal from './git-sync-conflict-modal'
import GitSyncExportModal from './git-sync-export-modal'
import GitSyncNeedAuthModal from './git-sync-need-auth-modal'
import GitSyncNeedPermissionModal from './git-sync-need-permission-modal'
import GitSyncConfirmUnlinkModal from './git-sync-confirm-unlink-modal'
import GitSyncUnlinkUnavailableModal from './git-sync-unlink-unavailable-modal'
import GitSyncCannotExportModal from './git-sync-cannot-export-modal'
import GitSyncDelegationModal from './git-sync-delegation-modal'
import GitSyncRepositoryBindingModal from './git-sync-repository-binding-modal'
import GitSyncPersonalAppendRecovery from './git-sync-personal-append-recovery'

import {
  GitSyncModalStatus,
  GitSyncSelection,
  ProjectSyncState,
} from '../../types/git-sync-types'

type GitSyncModalProps = {
  show: boolean
  handleHide: () => void
  projectId: string
  projectName: string
  members?: ProjectMember[]
  modalStatus: GitSyncModalStatus
  setModalStatus: (modalStatus: GitSyncModalStatus) => void
}

function GitSyncModal({
  show,
  handleHide,
  projectId,
  projectName,
  members,
  modalStatus,
  setModalStatus,
}: GitSyncModalProps) {
  const { t } = useTranslation()
  const [commitMessage, setCommitMessage] = useState('')
  const [errorMessage, setErrorMessage] = useState('')

  const [projectSyncState, setProjectSyncState] =
    useState<ProjectSyncState | null>(null)
  const [selection, setSelection] = useState<GitSyncSelection | null>(null)

  const capability = projectSyncState?.capability
  const delegated = capability?.delegated
  const legacyBinding = capability?.manage?.legacyBinding

  const select = (choice: GitSyncSelection) => {
    setSelection(choice)
    setModalStatus('loading')
  }

  useEffect(() => {
    if (!show) {
      setSelection(null)
      setProjectSyncState(null)
      setCommitMessage('')
      return
    }
    if (modalStatus !== 'loading') return

    const controller = new AbortController()
    const { signal } = controller
    const loadState = async () => {
      setErrorMessage('')
      const query = gitSyncCredentialQuery(selection)
      const state = await getJSON<ProjectSyncState | null>(
        `/project/${projectId}/github-sync/state${query}`,
        { signal }
      ).catch((error: unknown) => {
        // A missing or invalid personal token can fail state before the status check.
        if (
          !query &&
          error instanceof FetchError &&
          [400, 401].includes(error.response?.status ?? 0)
        ) {
          return error
        }
        throw error
      })
      if (signal.aborted) return
      if (state === null) throw new Error('GitHub sync state is missing')

      const stateCapability =
        state instanceof FetchError ? undefined : state.capability
      if (!stateCapability) {
        if (selection?.mode === 'delegated') {
          setModalStatus('delegated-unavailable')
          return
        }

        const connected = await getJSON<boolean>('/user/github-sync/status', {
          signal,
        })
        if (signal.aborted) return
        if (connected === false) {
          setModalStatus('need-auth')
          return
        }
      }

      if (state instanceof FetchError) throw state

      let activeSelection = selection
      if (!activeSelection) {
        activeSelection =
          stateCapability?.personal === 'connect' && stateCapability.delegated
            ? {
                mode: 'delegated',
                revision: stateCapability.delegated.revision,
              }
            : { mode: 'personal' }
      }

      setProjectSyncState(state)
      setSelection(activeSelection)
      if (activeSelection.mode === 'delegated') {
        if (
          stateCapability?.delegated?.revision !== activeSelection.revision ||
          state.mergeStatus === 'need-export' ||
          state.mergeStatus === 'need-permission'
        ) {
          setModalStatus('delegated-unavailable')
          return
        }
      } else if (stateCapability?.personal === 'connect') {
        setModalStatus('need-auth')
        return
      } else if (stateCapability?.personal === 'no-permission') {
        if (stateCapability.delegated) {
          setModalStatus('personal-unavailable')
          return
        }
        if (!stateCapability.manage && !state.ownerEmail) {
          setModalStatus('need-auth')
          return
        }
      }
      setModalStatus(getProjectModalStatus(state))
    }

    loadState().catch((error: unknown) => {
      if (signal.aborted) return
      if (selection?.mode === 'delegated' && isGitSyncAccessError(error)) {
        setModalStatus('delegated-unavailable')
      } else {
        setErrorMessage(t('generic_something_went_wrong'))
      }
    })

    return () => controller.abort()
  }, [show, modalStatus, projectId, selection, setModalStatus, t])

  const showAccessOptions =
    modalStatus === 'need-auth' ||
    modalStatus === 'personal-unavailable' ||
    modalStatus === 'need-permission' ||
    modalStatus === 'merge-overview' ||
    modalStatus === 'show-conflict' ||
    modalStatus === 'unlink-unavailable'

  return (
    <OLModal show={show} onHide={handleHide} backdrop="static" themed>
      <OLModalHeader closeButton>
        <OLModalTitle>{t('sync_with_github')}</OLModalTitle>
      </OLModalHeader>

      {showAccessOptions && (delegated || capability?.manage) && (
        <OLModalBody>
          {modalStatus === 'personal-unavailable' && (
            <Notification
              type="warning"
              content={t('github_sync_personal_access_unavailable', {
                defaultValue:
                  'Your GitHub account cannot sync this repository.',
              })}
            />
          )}
          {delegated &&
            (selection?.mode === 'delegated' ? (
              <>
                <p>
                  {t('github_sync_using_project_access', {
                    defaultValue: 'Using project access',
                  })}
                </p>
                <OLButton
                  variant="secondary"
                  onClick={() => select({ mode: 'personal' })}
                >
                  {t('github_sync_use_personal_access', {
                    defaultValue: 'Use my GitHub account',
                  })}
                </OLButton>
              </>
            ) : (
              <OLButton
                variant="secondary"
                onClick={() =>
                  select({ mode: 'delegated', revision: delegated.revision })
                }
              >
                {t('github_sync_use_project_access', {
                  defaultValue: 'Use project access',
                })}
              </OLButton>
            ))}
          {legacyBinding ? (
            <OLButton
              variant="secondary"
              onClick={() => setModalStatus('bind-repository')}
            >
              {t('github_sync_verify_existing_repository')}
            </OLButton>
          ) : (
            capability?.manage && (
              <OLButton
                variant="secondary"
                onClick={() => setModalStatus('manage-delegation')}
              >
                {t('github_sync_manage_editor_access', {
                  defaultValue: 'Manage editor access',
                })}
              </OLButton>
            )
          )}
        </OLModalBody>
      )}

      {show &&
        capability?.personalAppendRecovery === true &&
        (showAccessOptions || modalStatus === 'delegated-unavailable') && (
          <GitSyncPersonalAppendRecovery
            key={projectId}
            projectId={projectId}
            handleRefresh={() => setModalStatus('loading')}
          />
        )}

      {modalStatus === 'personal-unavailable' && (
        <OLModalFooter>
          <OLButton variant="secondary" onClick={handleHide}>
            {t('close')}
          </OLButton>
        </OLModalFooter>
      )}

      {modalStatus === 'bind-repository' && legacyBinding && (
        <GitSyncRepositoryBindingModal
          projectId={projectId}
          binding={legacyBinding}
          handleBack={() => setModalStatus('loading')}
        />
      )}

      {modalStatus === 'manage-delegation' &&
        capability?.manage &&
        !legacyBinding && (
          <GitSyncDelegationModal
            projectId={projectId}
            members={members}
            settings={capability.manage}
            handleBack={() => setModalStatus('loading')}
          />
        )}

      {modalStatus === 'delegated-unavailable' && (
        <>
          <OLModalBody>
            <Notification
              type="warning"
              content={t('github_sync_project_access_changed', {
                defaultValue:
                  'Project access to GitHub changed. Ask the project owner to verify your access.',
              })}
            />
          </OLModalBody>
          <OLModalFooter>
            {(capability?.personal === 'ready' ||
              capability?.personal === 'unchecked') && (
              <OLButton
                variant="secondary"
                onClick={() => select({ mode: 'personal' })}
              >
                {t('github_sync_use_personal_access', {
                  defaultValue: 'Use my GitHub account',
                })}
              </OLButton>
            )}
            <OLButton variant="secondary" onClick={handleHide}>
              {t('close')}
            </OLButton>
          </OLModalFooter>
        </>
      )}

      {modalStatus === 'loading' && (
        <GitSyncLoadingModal
          handleHide={handleHide}
          setModalStatus={setModalStatus}
          errorMessage={errorMessage}
          canUnlink={selection?.mode !== 'delegated'}
        />
      )}

      {modalStatus === 'need-export' && (
        <GitSyncExportModal
          projectId={projectId}
          projectName={projectName}
          handleHide={handleHide}
          setModalStatus={setModalStatus}
        />
      )}

      {modalStatus === 'cannot-export' && projectSyncState && (
        <GitSyncCannotExportModal
          projectSyncState={projectSyncState}
          handleHide={handleHide}
        />
      )}

      {modalStatus === 'need-auth' && (
        <GitSyncNeedAuthModal handleHide={handleHide} />
      )}

      {modalStatus === 'need-permission' && projectSyncState && (
        <GitSyncNeedPermissionModal
          handleHide={handleHide}
          projectSyncState={projectSyncState}
        />
      )}

      {modalStatus === 'merge-overview' && projectSyncState && (
        <GitSyncMergeOverviewModal
          projectId={projectId}
          projectSyncState={projectSyncState}
          credential={selection ?? undefined}
          setModalStatus={setModalStatus}
          handleHide={handleHide}
          commitMessage={commitMessage}
          setCommitMessage={setCommitMessage}
        />
      )}

      {modalStatus === 'confirm-unlink' && projectSyncState && (
        <GitSyncConfirmUnlinkModal
          projectId={projectId}
          projectSyncState={projectSyncState}
          setModalStatus={setModalStatus}
          handleHide={handleHide}
        />
      )}

      {modalStatus === 'unlink-unavailable' && (
        <GitSyncUnlinkUnavailableModal
          projectId={projectId}
          setModalStatus={setModalStatus}
          handleHide={handleHide}
        />
      )}

      {(modalStatus === 'run-merge' ||
        modalStatus === 'run-merge-resolved') && (
        <GitSyncMergeModal
          handleHide={handleHide}
          modalStatus={modalStatus}
          setModalStatus={setModalStatus}
          commitMessage={commitMessage}
          setCommitMessage={setCommitMessage}
          projectId={projectId}
          credential={selection ?? undefined}
          canSyncDelegated={canCleanSyncWithProjectAccess(
            projectSyncState,
            selection
          )}
          setProjectSyncState={state =>
            setProjectSyncState({ ...state, capability })
          }
        />
      )}

      {modalStatus === 'show-conflict' && projectSyncState && (
        <GitSyncConflictModal
          projectSyncState={projectSyncState}
          readOnly={selection?.mode === 'delegated'}
          handleHide={handleHide}
          setModalStatus={setModalStatus}
        />
      )}
    </OLModal>
  )
}

function getProjectModalStatus(state: ProjectSyncState): GitSyncModalStatus {
  switch (state.mergeStatus) {
    case 'need-export':
      return state.ownerEmail ? 'cannot-export' : 'need-export'
    case 'clean':
    case 'diverged':
      return 'merge-overview'
    case 'conflict':
      return 'show-conflict'
    case 'need-permission':
      return state.ownerEmail ? 'need-permission' : 'unlink-unavailable'
    default:
      throw new Error('Unexpected GitHub sync state')
  }
}

export default GitSyncModal
