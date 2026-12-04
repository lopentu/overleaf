import { useTranslation } from 'react-i18next'
import { putJSON, type FetchError } from '@/infrastructure/fetch-json'
import Notification from '@/shared/components/notification'
import OLButton from '@/shared/components/ol/ol-button'
import { OLModalBody, OLModalFooter } from '@/shared/components/ol/ol-modal'
import useAsync from '@/shared/hooks/use-async'
import useIsMounted from '@/shared/hooks/use-is-mounted'
import type { GitSyncLegacyBindingSelection } from '../../types/git-sync-types'

type Props = {
  projectId: string
  binding: GitSyncLegacyBindingSelection
  handleBack: () => void
}

type BindingResult = { repoId: number }

export default function GitSyncRepositoryBindingModal({
  projectId,
  binding,
  handleBack,
}: Props) {
  const { t } = useTranslation()
  const isMounted = useIsMounted()
  const { runAsync, error, isLoading } = useAsync<BindingResult, FetchError>()
  const needsSync = error?.response?.status === 409

  function confirmBinding() {
    const path = `/project/${projectId}/github-sync/repository-binding`
    runAsync(putJSON<BindingResult>(path, { body: binding })).then(
      () => {
        if (isMounted.current) handleBack()
      },
      () => {
        // useAsync holds the error for this dialog.
      }
    )
  }

  return (
    <>
      <OLModalBody>
        <p>{t('github_sync_repository_binding_description')}</p>
        <p>
          {binding.repoFullName} · {binding.defaultBranchName}
        </p>
        {error && (
          <Notification
            type="error"
            content={t(
              needsSync
                ? 'github_sync_repository_binding_retry'
                : 'generic_something_went_wrong'
            )}
          />
        )}
      </OLModalBody>
      <OLModalFooter>
        <OLButton variant="secondary" disabled={isLoading} onClick={handleBack}>
          {t(needsSync ? 'github_sync_return_to_personal_sync' : 'cancel')}
        </OLButton>
        <OLButton
          variant="primary"
          disabled={isLoading || needsSync}
          onClick={confirmBinding}
        >
          {t('github_sync_confirm_repository')}
        </OLButton>
      </OLModalFooter>
    </>
  )
}
