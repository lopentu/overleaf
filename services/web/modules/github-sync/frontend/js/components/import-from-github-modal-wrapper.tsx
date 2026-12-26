import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useAsync from '@/shared/hooks/use-async'
import { debugConsole } from '@/utils/debugging'
import { postJSON, getJSON } from '@/infrastructure/fetch-json'
import getMeta from '@/utils/meta'
import {
  OLModal,
  OLModalBody,
  OLModalFooter,
  OLModalHeader,
  OLModalTitle,
} from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import OLSpinner from '@/shared/components/ol/ol-spinner'
import Notification from '@/shared/components/notification'

type GitSyncRepo = {
  name: string
  fullName: string
  defaultBranchName: string
}

type GitSyncReposResponse = {
  repos?: GitSyncRepo[]
}

function ImportFromGitHubModalContent({
  handleHide,
}: {
  handleHide: () => void
}) {
  const { t } = useTranslation()
  const { appName } = getMeta('ol-ExposedSettings')

  const { isLoading, isSuccess, isError, data, runAsync } =
    useAsync<GitSyncReposResponse>()

  const loadRepositories = useCallback(() => {
    runAsync(getJSON<GitSyncReposResponse>('/user/github-sync/repos')).catch(
      err => debugConsole.error(err?.data?.message || err?.message || err)
    )
  }, [runAsync])

  useEffect(loadRepositories, [loadRepositories])

  const reposExist = data?.repos != null
  const repos = data?.repos ?? []
  const [repositorySearch, setRepositorySearch] = useState('')
  const query = repositorySearch.trim().toLowerCase()
  const filteredRepos = repos.filter(
    repo =>
      repo.name.toLowerCase().includes(query) ||
      repo.fullName.toLowerCase().includes(query)
  )

  const {
    isLoading: isImporting,
    isSuccess: isImported,
    isError: isErrorImport,
    runAsync: runAsyncImport,
  } = useAsync<{ projectId: string }>()
  const importStarted = useRef(false)

  useEffect(() => {
    if (isImported) {
      handleHide()
    }
  }, [handleHide, isImported])

  const canChooseRepository =
    isSuccess && !isImporting && !isImported && !isErrorImport
  const showLinkToGitHub = canChooseRepository && !reposExist
  const showRepos = canChooseRepository && reposExist

  const handleImport = (repo: GitSyncRepo) => {
    // An interrupted response can leave a project that was already created.
    if (importStarted.current) return
    importStarted.current = true
    runAsyncImport(
      postJSON<{ projectId: string }>('/project/new/github-sync', {
        body: repo,
      })
    )
      .then(data => {
        window.location.href = `/project/${data.projectId}`
      })
      .catch(err =>
        debugConsole.error(err?.data?.message || err?.message || err)
      )
  }

  return (
    <>
      <OLModalHeader>
        <OLModalTitle>{t('import_from_github')}</OLModalTitle>
      </OLModalHeader>

      <OLModalBody>
        {isLoading && (
          <span>
            <OLSpinner size="sm" className="me-2" />
            {t('loading_github_repositories')}
          </span>
        )}

        {isImporting && (
          <span>
            <OLSpinner size="sm" className="me-2" />
            {t('importing')}
          </span>
        )}

        {isError && (
          <div className="notification-list">
            <Notification
              type="error"
              ariaLive="polite"
              content={t('github_import_repositories_unavailable')}
              isActionBelowContent
              action={
                <OLButton variant="secondary" onClick={loadRepositories}>
                  {t('github_import_reload_repositories')}
                </OLButton>
              }
            />
          </div>
        )}

        {showLinkToGitHub && (
          <div className="text-center">
            <p>{t('link_to_github_description', { appName })}</p>
            <OLButton variant="secondary" href="/user/github-sync/oauth2">
              {t('link_to_github')}
            </OLButton>
          </div>
        )}

        {showRepos && (
          <div>
            {repos.length === 0 ? (
              <p className="text-center">
                {t('you_dont_have_any_repositories')}
              </p>
            ) : (
              <>
                <p className="text-center">
                  {t('select_github_repository', { appName })}
                </p>
                <div className="mb-3">
                  <OLFormControl
                    type="search"
                    value={repositorySearch}
                    onChange={event => setRepositorySearch(event.target.value)}
                    placeholder={t('search_github_repositories')}
                    aria-label={t('search_github_repositories')}
                  />
                </div>
                {filteredRepos.length === 0 ? (
                  <p className="text-center" role="status">
                    {t('no_search_results')}
                  </p>
                ) : (
                  <div className="table-container table-container-bordered">
                    <table className="table table-striped table-hover">
                      <tbody>
                        {filteredRepos.map(repo => (
                          <tr key={repo.fullName}>
                            <td>
                              {repo.name}
                              <div className="small">
                                <a
                                  href={`https://github.com/${repo.fullName}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  {repo.fullName}
                                </a>
                              </div>
                            </td>
                            <td className="text-end">
                              <OLButton
                                variant="primary"
                                onClick={() => handleImport(repo)}
                              >
                                {t('import_to_sharelatex', { appName })}
                              </OLButton>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {isErrorImport && (
          <div className="notification-list">
            <Notification
              type="error"
              ariaLive="polite"
              content={t('github_import_unconfirmed')}
              isActionBelowContent
              action={
                <OLButton variant="secondary" href="/project">
                  {t('github_import_check_projects')}
                </OLButton>
              }
            />
          </div>
        )}
      </OLModalBody>

      <OLModalFooter>
        {!isImporting && (
          <span className="me-auto">
            <a
              href="https://help.github.com/en/articles/requesting-organization-approval-for-oauth-apps"
              target="_blank"
              rel="noopener noreferrer"
            >
              {t('cant_see_what_youre_looking_for_question')}
            </a>
          </span>
        )}
        <OLButton
          variant="secondary"
          onClick={handleHide}
          disabled={isImporting}
        >
          {t('cancel')}
        </OLButton>
      </OLModalFooter>
    </>
  )
}

export default function ImportFromGitHubModal({
  onHide,
}: {
  onHide: () => void
}) {
  return (
    <OLModal
      id="git-import-modal"
      show
      animation
      size="lg"
      onHide={onHide}
      backdrop="static"
      themed
    >
      <ImportFromGitHubModalContent handleHide={onHide} />
    </OLModal>
  )
}
