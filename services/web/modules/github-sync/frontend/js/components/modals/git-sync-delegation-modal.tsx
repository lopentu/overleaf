import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FetchError, deleteJSON, putJSON } from '@/infrastructure/fetch-json'
import Notification from '@/shared/components/notification'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormCheckbox from '@/shared/components/ol/ol-form-checkbox'
import { OLModalBody, OLModalFooter } from '@/shared/components/ol/ol-modal'
import type { ProjectMember } from '@/shared/context/types/project-metadata'
import useAsync from '@/shared/hooks/use-async'
import useIsMounted from '@/shared/hooks/use-is-mounted'
import type { GitSyncDelegationSettings } from '../../types/git-sync-types'
import GitSyncMixedRecovery from './git-sync-mixed-recovery'

type Props = {
  projectId: string
  members?: ProjectMember[]
  settings: GitSyncDelegationSettings
  handleBack: () => void
}

type DelegationUpdate = { revision: string }

export default function GitSyncDelegationModal({
  projectId,
  members,
  settings,
  handleBack,
}: Props) {
  const { t } = useTranslation()
  const isMounted = useIsMounted()
  const fieldPrefix = useId()
  const eligibleEditors = members?.filter(
    member =>
      member.privileges === 'readAndWrite' &&
      !member.pendingEditor &&
      !member.pendingReviewer
  )
  const [editorSelection, setEditorSelection] = useState<string[] | null>(null)
  const selectedIds = editorSelection ?? settings.editorIds
  const editorIds =
    eligibleEditors
      ?.filter(member => selectedIds.includes(member._id))
      .map(member => member._id) ?? []
  const { runAsync, error, isLoading } = useAsync<
    DelegationUpdate,
    FetchError
  >()
  const accessChanged =
    error?.response?.status === 403 || error?.response?.status === 409
  const canSave =
    (editorIds.length > 0 || editorSelection?.length === 0) &&
    (editorIds.length !== settings.editorIds.length ||
      editorIds.some(id => !settings.editorIds.includes(id)))

  function updateDelegation(action: 'save' | 'revoke') {
    const path = `/project/${projectId}/github-sync/delegation`
    const expectedRevision = settings.revision
    const request =
      action === 'save'
        ? putJSON<DelegationUpdate>(path, {
            body: { expectedRevision, editorIds },
          })
        : deleteJSON<DelegationUpdate>(path, { body: { expectedRevision } })
    runAsync(request).then(
      () => {
        if (isMounted.current) handleBack()
      },
      () => {
        // useAsync holds the error for the current dialog.
      }
    )
  }

  return (
    <>
      <OLModalBody>
        <p>
          {t('github_sync_editor_access_description', {
            defaultValue:
              'Choose which project editors can sync the linked repository without connecting their own GitHub account.',
          })}
        </p>
        {eligibleEditors && eligibleEditors.length > 0 ? (
          <fieldset disabled={isLoading || accessChanged}>
            <legend className="fs-6">
              {t('github_sync_eligible_editors', {
                defaultValue: 'Project editors',
              })}
            </legend>
            {eligibleEditors.map(member => {
              const name = `${member.first_name} ${member.last_name}`.trim()
              return (
                <OLFormCheckbox
                  key={member._id}
                  id={`${fieldPrefix}-${member._id}`}
                  label={name ? `${name} (${member.email})` : member.email}
                  checked={selectedIds.includes(member._id)}
                  onChange={event => {
                    const checked = event.target.checked
                    setEditorSelection(selection => {
                      const ids = selection ?? settings.editorIds
                      return checked
                        ? [...ids, member._id]
                        : ids.filter(id => id !== member._id)
                    })
                  }}
                />
              )
            })}
          </fieldset>
        ) : (
          <p>
            {t('github_sync_no_eligible_editors', {
              defaultValue:
                'Add a named editor in Share to grant project access.',
            })}
          </p>
        )}
        {error && (
          <Notification
            type="error"
            content={
              accessChanged
                ? t('github_sync_editor_access_changed', {
                    defaultValue:
                      'Editor access changed while you were editing. Refresh to see the current settings.',
                  })
                : t('generic_something_went_wrong')
            }
          />
        )}
        {settings.mixedRecovery && settings.revision && (
          <GitSyncMixedRecovery
            projectId={projectId}
            revision={settings.revision}
          />
        )}
      </OLModalBody>
      <OLModalFooter>
        {settings.editorIds.length > 0 && (
          <OLButton
            variant="danger-ghost"
            disabled={isLoading || accessChanged}
            onClick={() => updateDelegation('revoke')}
          >
            {t('github_sync_revoke_project_access', {
              defaultValue: 'Revoke project access',
            })}
          </OLButton>
        )}
        <OLButton variant="secondary" disabled={isLoading} onClick={handleBack}>
          {t(accessChanged ? 'refresh' : 'cancel')}
        </OLButton>
        <OLButton
          variant="primary"
          disabled={!canSave || isLoading || accessChanged}
          onClick={() =>
            updateDelegation(editorIds.length > 0 ? 'save' : 'revoke')
          }
        >
          {t('save_changes', { defaultValue: 'Save Changes' })}
        </OLButton>
      </OLModalFooter>
    </>
  )
}
