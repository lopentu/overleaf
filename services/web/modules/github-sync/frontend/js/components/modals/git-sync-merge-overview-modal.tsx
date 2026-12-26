import { useCallback, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import useAsync from '@/shared/hooks/use-async'
import getMeta from '@/utils/meta'
import { FetchError, getJSON } from '@/infrastructure/fetch-json'
import { OLModalBody, OLModalFooter } from '@/shared/components/ol/ol-modal'
import OLForm from '@/shared/components/ol/ol-form'
import OLFormGroup from '@/shared/components/ol/ol-form-group'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import OLRow from '@/shared/components/ol/ol-row'
import OLCol from '@/shared/components/ol/ol-col'
import OLButton from '@/shared/components/ol/ol-button'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import Notification from '@/shared/components/notification'
import {
  ProjectSyncState,
  GitSyncModalStatus,
  GitSyncSelection,
} from '../../types/git-sync-types'
import {
  canCleanSyncWithProjectAccess,
  delegatedSyncProblem,
  gitSyncCredentialQuery,
  isGitSyncAccessError,
} from '../../utils/git-sync-credential'
import useAbortController from '@/shared/hooks/use-abort-controller'

type GitSyncMergeOverviewModalProps = {
  handleHide: () => void
  setModalStatus: (modalStatus: GitSyncModalStatus) => void
  projectSyncState: ProjectSyncState
  projectId: string
  credential?: GitSyncSelection
  commitMessage: string
  setCommitMessage: (message: string) => void
}

type GitCommit = {
  message: string
  author: {
    name: string
    email: string
    date: string
  }
  sha: string
}

type UnmergedCommitsResponse = {
  commits: GitCommit[]
  diverged: boolean
  isProjectUpdated: boolean | null
}

const GitSyncMergeOverviewModal = ({
  handleHide,
  setModalStatus,
  projectSyncState,
  projectId,
  credential,
  commitMessage,
  setCommitMessage,
}: GitSyncMergeOverviewModalProps) => {
  const { t } = useTranslation()
  const appName = getMeta('ol-ExposedSettings')?.appName ?? 'Overleaf'

  const { data, setData, error, isSuccess, isLoading, runAsync } = useAsync<
    UnmergedCommitsResponse | null,
    FetchError
  >()

  const { signal } = useAbortController()
  const query = gitSyncCredentialQuery(credential)
  const localStatusUnknown = data?.isProjectUpdated === null
  const delegated = credential?.mode === 'delegated'
  const problem = delegated ? delegatedSyncProblem(error) : undefined
  const readOnlyPreview = delegated || localStatusUnknown
  const canSyncDelegated =
    canCleanSyncWithProjectAccess(projectSyncState, credential) &&
    isSuccess &&
    !!data &&
    !data.diverged
  const canSync =
    isSuccess && !!data && (delegated ? canSyncDelegated : !localStatusUnknown)
  const loadUnmergedCommits = useCallback(() => {
    setData(null)

    runAsync(
      getJSON<UnmergedCommitsResponse | null>(
        `/project/${projectId}/github-sync/merge/overview${query}`,
        { signal }
      )
    )
      .then(data => {
        if (!signal.aborted && !data) setModalStatus('loading')
      })
      .catch((error: unknown) => {
        if (signal.aborted) return
        if (query) {
          if (!delegatedSyncProblem(error) && isGitSyncAccessError(error))
            setModalStatus('delegated-unavailable')
          return
        }
        if (
          !projectSyncState.capability &&
          error instanceof FetchError &&
          [401, 403, 404].includes(error.response?.status ?? 0)
        ) {
          setModalStatus('loading')
        }
      })
  }, [
    projectId,
    projectSyncState.capability,
    query,
    runAsync,
    setData,
    setModalStatus,
    signal,
  ])

  useEffect(() => {
    loadUnmergedCommits()
  }, [loadUnmergedCommits])

  return (
    <>
      <OLModalBody>
        <p>
          {t('project_linked_to')}:&nbsp;
          <a
            href={`https://github.com/${projectSyncState.repoFullName}`}
            target="_blank"
            rel="noreferrer noopener"
          >
            {projectSyncState.repoFullName}
          </a>
        </p>

        {isLoading && (
          <>
            <div role="status" className="loading align-items-start">
              <div
                aria-hidden="true"
                data-testid="ol-spinner"
                className="spinner-border spinner-border-sm"
              ></div>
              {t('checking_project_github_status')}
            </div>
          </>
        )}

        {isSuccess && data && (
          <>
            <hr />

            {data.diverged && (
              <Notification
                type="warning"
                content={t(
                  readOnlyPreview
                    ? 'github_sync_preview_diverged'
                    : 'github_repository_diverged'
                )}
              />
            )}

            {localStatusUnknown && (
              <Notification
                type="info"
                content={t('github_sync_preview_local_status_unknown')}
              />
            )}

            <h3 className="github-sync-commits-heading">
              {t('recent_commits_in_github')}

              <OLIconButton
                icon="refresh"
                size="sm"
                variant="ghost"
                onClick={loadUnmergedCommits}
                accessibilityLabel={t('refresh')}
              />
            </h3>

            {data.commits?.length === 0 &&
              (!readOnlyPreview || !data.diverged) && (
                <div>
                  <p className="small">{t('no_new_commits_in_github')}</p>
                </div>
              )}

            {data.commits?.length > 0 && (
              <div style={{ maxHeight: '200px', overflow: 'auto' }}>
                {data.commits.map((commit: GitCommit) => (
                  <div key={commit.sha}>
                    <span className="small float-end">
                      <a
                        href={`https://github.com/${projectSyncState.repoFullName}/commit/${commit.sha}`}
                        target="_blank"
                        rel="noreferrer noopener"
                      >
                        {commit.sha.substring(0, 7)}
                      </a>
                    </span>

                    <a
                      href={`https://github.com/${projectSyncState.repoFullName}/commit/${commit.sha}`}
                      target="_blank"
                      className="commit-message"
                      rel="noreferrer noopener"
                    >
                      {commit.message}
                    </a>

                    <div className="small">
                      by {commit.author.name} &lt;{commit.author.email}&gt;
                    </div>
                  </div>
                ))}
              </div>
            )}

            {((!readOnlyPreview && data.isProjectUpdated) ||
              canSyncDelegated) && (
              <>
                <hr />
                <OLForm>
                  {!delegated && (
                    <p>
                      {t('sync_project_to_github_explanation', { appName })}
                    </p>
                  )}
                  <OLRow>
                    <OLCol xs={12}>
                      <OLFormGroup>
                        <OLFormControl
                          as="textarea"
                          rows={1}
                          value={commitMessage}
                          aria-label={
                            delegated
                              ? t('github_sync_optional_commit_message')
                              : undefined
                          }
                          placeholder={
                            delegated
                              ? t('github_sync_optional_commit_message')
                              : t('github_commit_message_placeholder', {
                                  appName,
                                })
                          }
                          maxLength={delegated ? 16_384 : undefined}
                          onChange={e => setCommitMessage(e.target.value)}
                        />
                      </OLFormGroup>
                    </OLCol>
                  </OLRow>
                </OLForm>
              </>
            )}
          </>
        )}

        {error && (
          <Notification
            type={problem ? 'warning' : 'error'}
            content={problem ? problem(t) : t('generic_something_went_wrong')}
          />
        )}
      </OLModalBody>

      <OLModalFooter>
        <div className="d-flex justify-content-between w-100">
          <div className="d-flex gap-2">
            {credential?.mode !== 'delegated' && (
              <OLButton
                variant="danger-ghost"
                onClick={() => setModalStatus('confirm-unlink')}
                disabled={!isSuccess && error?.response?.status !== 404}
              >
                {t('unlink')}
              </OLButton>
            )}
          </div>

          <div className="d-flex gap-2">
            {error && (
              <OLButton variant="secondary" onClick={loadUnmergedCommits}>
                {t(problem ? 'refresh' : 'github_sync_check_status')}
              </OLButton>
            )}
            <OLButton
              variant="primary"
              leadingIcon="sync"
              onClick={() => setModalStatus('run-merge')}
              disabled={!canSync}
            >
              {t('sync')}
            </OLButton>

            <OLButton variant="secondary" onClick={handleHide}>
              {t('close')}
            </OLButton>
          </div>
        </div>
      </OLModalFooter>
    </>
  )
}

export default GitSyncMergeOverviewModal
