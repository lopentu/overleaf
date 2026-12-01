import { expect } from 'chai'
import {
  cleanup,
  render,
  screen,
  waitFor,
  fireEvent,
} from '@testing-library/react'
import fetchMock from 'fetch-mock'
import userEvent from '@testing-library/user-event'
import sinon from 'sinon'
import { ErrorBoundary } from 'react-error-boundary'
import { t } from 'i18next'
import { useState } from 'react'
import { ReferencesContext } from '@/features/ide-react/context/references-context'
import type { UserId } from '../../../../types/user'
import type { ProjectMember } from '@/shared/context/types/project-metadata'
import GitSyncModal from '../../frontend/js/components/modals/git-sync-modal'
import type { GitSyncModalStatus } from '../../frontend/js/types/git-sync-types'
import GitSyncExportModal from '../../frontend/js/components/modals/git-sync-export-modal'
import GitSyncMergeOverviewModal from '../../frontend/js/components/modals/git-sync-merge-overview-modal'

const projectSyncState = {
  mergeStatus: 'clean' as const,
  repoFullName: 'owner/repo',
  unmergedBranchName: null,
}

async function submitExportWithError(body: {
  key: string
  repoFullName?: string
  message?: string
}) {
  fetchMock.get('/user/github-sync/orgs', { user: 'owner', orgs: [] })
  fetchMock.post('/project/project-id/github-sync/export', {
    status: 500,
    body,
  })
  sinon.stub(console, 'error')
  render(
    <ErrorBoundary fallback={<p>Export render failed</p>}>
      <GitSyncExportModal
        projectId="project-id"
        projectName="repo"
        handleHide={() => {}}
        setModalStatus={() => {}}
      />
    </ErrorBoundary>
  )
  await screen.findByRole('option', { name: 'owner' })
  fireEvent.click(
    screen.getByRole('button', { name: t('create_project_in_github') })
  )
}

describe('GitHub sync modal response handling', function () {
  afterEach(function () {
    cleanup()
    fetchMock.removeRoutes().clearHistory()
    sinon.restore()
  })

  it('shows a translated export error', async function () {
    await submitExportWithError({ key: 'github_validation_check' })

    await screen.findByText(t('github_validation_check'))
    expect(screen.queryByText('Export render failed')).to.equal(null)
  })

  it('shows where to check for a GitHub repository when export did not finish', async function () {
    await submitExportWithError({
      key: 'github_export_incomplete',
      repoFullName: 'owner/repo',
      message: 'synthetic upstream error',
    })

    await screen.findByText(
      'Export did not finish. Check the GitHub repository owner/repo before trying again.'
    )
    expect(screen.queryByText('synthetic upstream error')).to.equal(null)
  })

  it('uses a generic error when an incomplete export names an invalid repository', async function () {
    await submitExportWithError({
      key: 'github_export_incomplete',
      repoFullName: 'https://example.invalid/unexpected',
      message: 'synthetic upstream error',
    })

    await screen.findByText(t('something_went_wrong_server'))
    expect(screen.queryByText('synthetic upstream error')).to.equal(null)
  })

  it('shows local status as unknown and keeps a delegated preview read-only', async function () {
    fetchMock.get(`${projectUrl}/merge/overview${delegatedQuery}`, {
      commits: [],
      diverged: true,
      isProjectUpdated: null,
    })
    render(
      <GitSyncMergeOverviewModal
        projectId="project-id"
        projectSyncState={projectSyncState}
        credential={{ mode: 'delegated', revision: grantRevision }}
        handleHide={() => {}}
        setModalStatus={() => {}}
        commitMessage=""
        setCommitMessage={() => {}}
      />
    )
    await screen.findByText(
      'Local project changes are unknown in this preview.'
    )
    expect(screen.queryByText(t('no_new_commits_in_github'))).to.equal(null)
    expect(screen.queryByRole('textbox')).to.equal(null)
    expect(
      fetchMock.callHistory.called(`${projectUrl}/merge/overview`)
    ).to.equal(false)
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: t('sync') })
        .disabled
    ).to.equal(true)
  })

  it('returns to loading when the merge overview has no project response', async function () {
    fetchMock.get('/project/project-id/github-sync/merge/overview', {
      body: 'null',
      headers: { 'Content-Type': 'application/json' },
    })
    const setModalStatus = sinon.spy()
    sinon.stub(console, 'error')
    render(
      <ErrorBoundary fallback={<p>Overview render failed</p>}>
        <GitSyncMergeOverviewModal
          projectId="project-id"
          projectSyncState={projectSyncState}
          handleHide={() => {}}
          setModalStatus={setModalStatus}
          commitMessage=""
          setCommitMessage={() => {}}
        />
      </ErrorBoundary>
    )
    await waitFor(() =>
      expect(setModalStatus).to.have.been.calledWith('loading')
    )
    expect(screen.queryByText('Overview render failed')).to.equal(null)
  })
})

const projectUrl = '/project/project-id/github-sync'
const grantRevision = '00112233-4455-4677-8899-aabbccddeeff'
const delegatedQuery = `?mode=delegated&revision=${grantRevision}`
const emptyPreview = { commits: [], diverged: false, isProjectUpdated: false }
const readOnlyPreview = { ...emptyPreview, isProjectUpdated: null }
const cleanDelegatedState = {
  ...projectSyncState,
  capability: {
    personal: 'connect' as const,
    delegated: { revision: grantRevision, cleanWrites: true as const },
    manage: null,
  },
}
const eligibleEditor: ProjectMember = {
  _id: 'aaaaaaaaaaaaaaaaaaaaaaaa' as UserId,
  privileges: 'readAndWrite',
  first_name: 'Invited',
  last_name: 'Editor',
  email: 'editor@example.invalid',
}
const reviewer: ProjectMember = {
  ...eligibleEditor,
  _id: 'bbbbbbbbbbbbbbbbbbbbbbbb' as UserId,
  privileges: 'review',
  first_name: 'Project',
  last_name: 'Reviewer',
  email: 'reviewer@example.invalid',
}

function renderGitSyncModal(members: ProjectMember[] = []) {
  function Modal() {
    const [status, setStatus] = useState<GitSyncModalStatus>('loading')
    return (
      <ReferencesContext.Provider
        value={{
          referenceKeys: new Set(),
          indexAllReferences: sinon.stub().resolves(),
          searchLocalReferences: sinon.stub().resolves(),
        }}
      >
        <GitSyncModal
          show
          projectId="project-id"
          projectName="repo"
          members={members}
          modalStatus={status}
          setModalStatus={setStatus}
          handleHide={() => {}}
        />
      </ReferencesContext.Provider>
    )
  }
  render(<Modal />)
}

describe('GitHub project sync access', function () {
  afterEach(function () {
    cleanup()
    fetchMock.removeRoutes().clearHistory()
    sinon.restore()
  })

  it('runs one clean delegated sync by keyboard and refreshes the same project access', async function () {
    const user = userEvent.setup()
    fetchMock.get(`${projectUrl}/state`, cleanDelegatedState)
    fetchMock.get(`${projectUrl}/state${delegatedQuery}`, cleanDelegatedState)
    fetchMock.get(
      `${projectUrl}/merge/overview${delegatedQuery}`,
      readOnlyPreview
    )
    const completion = { finish: () => {} }
    const pendingMerge = new Promise<typeof projectSyncState>(resolve => {
      completion.finish = () => resolve(projectSyncState)
    })
    fetchMock.post(`${projectUrl}/merge`, () => pendingMerge)
    fetchMock.post('/project/project-id/flush', 204)
    renderGitSyncModal()
    await screen.findByText(t('github_sync_preview_local_status_unknown'))
    const sync = screen.getByRole<HTMLButtonElement>('button', {
      name: t('sync'),
    })
    expect(sync.disabled).to.equal(false)
    sync.focus()
    await user.keyboard('{Enter}{Enter}')
    expect(fetchMock.callHistory.calls(`${projectUrl}/merge`)).to.have.length(1)
    completion.finish()
    await waitFor(() =>
      expect(
        fetchMock.callHistory.called(`${projectUrl}/state${delegatedQuery}`)
      ).to.equal(true)
    )
    await screen.findByText(t('github_sync_preview_local_status_unknown'))
    const requests = fetchMock.callHistory.calls(`${projectUrl}/merge`)
    expect(requests).to.have.length(1)
    expect(JSON.parse(String(requests[0].options.body))).to.deep.equal({
      mode: 'delegated',
      revision: grantRevision,
      message: '',
      claimConflictIsResolved: false,
    })
    expect(fetchMock.callHistory.called('/user/github-sync/status')).to.equal(
      false
    )
    expect(
      screen.queryByRole('button', { name: 'Manage editor access' })
    ).to.equal(null)
  })

  for (const { code, key } of [
    { code: 'mixed-changes', key: 'github_sync_delegated_mixed_changes' },
    { code: 'pull-pending', key: 'github_sync_delegated_pull_pending' },
    { code: 'ref-pending', key: 'github_sync_delegated_ref_pending' },
    {
      code: 'checkpoint-changed',
      key: 'github_sync_delegated_checkpoint_changed',
    },
  ] as const) {
    it(`shows ${code} in project mode and refreshes without retrying the write`, async function () {
      const user = userEvent.setup()
      fetchMock.get(`${projectUrl}/state`, cleanDelegatedState)
      fetchMock.get(`${projectUrl}/state${delegatedQuery}`, cleanDelegatedState)
      fetchMock.get(
        `${projectUrl}/merge/overview${delegatedQuery}`,
        readOnlyPreview
      )
      fetchMock.post(`${projectUrl}/merge`, {
        status: 409,
        body: { code, message: 'untrusted fixture message' },
      })
      sinon.stub(console, 'error')
      renderGitSyncModal()
      await screen.findByText(t('github_sync_preview_local_status_unknown'))
      await user.click(screen.getByRole('button', { name: t('sync') }))
      await screen.findByText(t(key))
      expect(screen.queryByText('untrusted fixture message')).to.equal(null)
      await user.click(screen.getByRole('button', { name: t('refresh') }))
      await screen.findByText(t('github_sync_preview_local_status_unknown'))
      expect(fetchMock.callHistory.calls(`${projectUrl}/merge`)).to.have.length(
        1
      )
      expect(
        fetchMock.callHistory.called(`${projectUrl}/state${delegatedQuery}`)
      ).to.equal(true)
      expect(fetchMock.callHistory.called('/user/github-sync/status')).to.equal(
        false
      )
    })
  }

  it('keeps the action unavailable when the delegated preview diverged', async function () {
    fetchMock.get(`${projectUrl}/state`, cleanDelegatedState)
    fetchMock.get(`${projectUrl}/merge/overview${delegatedQuery}`, {
      ...readOnlyPreview,
      diverged: true,
    })
    renderGitSyncModal()
    await screen.findByText(t('github_sync_preview_diverged'))
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: t('sync') })
        .disabled
    ).to.equal(true)
    expect(fetchMock.callHistory.called(`${projectUrl}/merge`)).to.equal(false)
  })

  it('explains a pending journal reported by delegated preview before a write', async function () {
    fetchMock.get(`${projectUrl}/state`, cleanDelegatedState)
    fetchMock.get(`${projectUrl}/merge/overview${delegatedQuery}`, {
      status: 409,
      body: { code: 'pull-pending', message: 'untrusted preview message' },
    })
    sinon.stub(console, 'error')
    renderGitSyncModal()
    await screen.findByText(t('github_sync_delegated_pull_pending'))
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: t('sync') })
        .disabled
    ).to.equal(true)
    expect(screen.queryByText('untrusted preview message')).to.equal(null)
    expect(fetchMock.callHistory.called(`${projectUrl}/merge`)).to.equal(false)
  })

  for (const status of [400, 401]) {
    it(`offers the personal link prompt when project state returns ${status} and GitHub is disconnected`, async function () {
      fetchMock.get(`${projectUrl}/state`, status)
      fetchMock.get('/user/github-sync/status', {
        body: 'false',
        headers: { 'Content-Type': 'application/json' },
      })
      const open = sinon.stub(window, 'open')
      sinon.stub(console, 'error')

      renderGitSyncModal()
      fireEvent.click(
        await screen.findByRole('button', { name: t('link_to_github') })
      )

      expect(open).to.have.been.calledOnceWith('/user/github-sync/oauth2')
      expect(
        screen.queryByRole('button', { name: 'Manage editor access' })
      ).to.equal(null)
    })
  }

  it('keeps the project error when personal GitHub status still reports connected', async function () {
    fetchMock.get(`${projectUrl}/state`, 401)
    fetchMock.get('/user/github-sync/status', {
      body: 'true',
      headers: { 'Content-Type': 'application/json' },
    })
    sinon.stub(console, 'error')

    renderGitSyncModal()
    await screen.findByText(t('generic_something_went_wrong'))

    expect(fetchMock.callHistory.called('/user/github-sync/status')).to.equal(
      true
    )
    expect(
      screen.queryByRole('button', { name: t('link_to_github') })
    ).to.equal(null)
  })

  it('keeps an explicit delegated state refusal on the project access path', async function () {
    fetchMock.get(`${projectUrl}/state`, {
      ...projectSyncState,
      capability: {
        personal: 'ready',
        delegated: { revision: grantRevision },
        manage: null,
      },
    })
    fetchMock.get(`${projectUrl}/merge/overview`, emptyPreview)
    fetchMock.get(`${projectUrl}/state${delegatedQuery}`, 401)
    sinon.stub(console, 'error')

    renderGitSyncModal()
    fireEvent.click(
      await screen.findByRole('button', { name: 'Use project access' })
    )
    await screen.findByText(
      'Project access to GitHub changed. Ask the project owner to verify your access.'
    )

    expect(fetchMock.callHistory.called('/user/github-sync/status')).to.equal(
      false
    )
    expect(
      screen.queryByRole('button', { name: t('link_to_github') })
    ).to.equal(null)
  })

  it('uses the project grant for an unlinked editor and stops on a revoked refresh', async function () {
    const state = {
      ...projectSyncState,
      capability: {
        personal: 'connect',
        delegated: { revision: grantRevision },
        manage: null,
      },
    }
    let revoked = false
    fetchMock.get(`${projectUrl}/state`, state)
    fetchMock.get(`${projectUrl}/merge/overview${delegatedQuery}`, () =>
      revoked ? 409 : readOnlyPreview
    )
    sinon.stub(console, 'error')

    renderGitSyncModal()
    await screen.findByText('Using project access')
    await screen.findByText(t('github_sync_preview_local_status_unknown'))
    expect(screen.getByRole('button', { name: t('sync') })).to.have.property(
      'disabled',
      true
    )
    revoked = true
    fireEvent.click(screen.getByRole('button', { name: t('refresh') }))

    await screen.findByText(
      'Project access to GitHub changed. Ask the project owner to verify your access.'
    )
    expect(fetchMock.callHistory.called(`${projectUrl}/merge`)).to.equal(false)
    expect(
      fetchMock.callHistory.called(`${projectUrl}/merge/overview`)
    ).to.equal(false)
    expect(fetchMock.callHistory.called('/user/github-sync/status')).to.equal(
      false
    )
  })

  it('keeps an existing conflict read-only for an unlinked project editor', async function () {
    fetchMock.get(`${projectUrl}/state`, {
      ...projectSyncState,
      mergeStatus: 'conflict',
      unmergedBranchName: 'overleaf-synthetic',
      capability: {
        personal: 'connect',
        delegated: { revision: grantRevision },
        manage: null,
      },
    })

    renderGitSyncModal()
    await screen.findByText(t('github_sync_project_preview_only'))
    const continueMerge = screen.getByRole('button', {
      name: t('continue_github_merge'),
    })
    expect(continueMerge).to.have.property('disabled', true)
    fireEvent.click(continueMerge)
    expect(fetchMock.callHistory.called(`${projectUrl}/merge`)).to.equal(false)
  })

  it('keeps the personal path until the connected editor explicitly selects project access', async function () {
    const state = {
      ...projectSyncState,
      capability: {
        personal: 'ready',
        delegated: { revision: grantRevision },
        manage: null,
      },
    }
    fetchMock.get(`${projectUrl}/state`, state)
    fetchMock.get(`${projectUrl}/merge/overview`, 500)
    fetchMock.get(`${projectUrl}/state${delegatedQuery}`, {
      ...state,
      capability: { ...state.capability, personal: 'unchecked' },
    })
    let revoked = false
    fetchMock.get(`${projectUrl}/merge/overview${delegatedQuery}`, () =>
      revoked ? 409 : readOnlyPreview
    )
    sinon.stub(console, 'error')

    renderGitSyncModal()
    await screen.findByText(t('generic_something_went_wrong'))
    expect(
      fetchMock.callHistory.called(`${projectUrl}/state${delegatedQuery}`)
    ).to.equal(false)
    fireEvent.click(screen.getByRole('button', { name: 'Use project access' }))
    await screen.findByText('Using project access')
    await screen.findByText(t('github_sync_preview_local_status_unknown'))
    expect(screen.getByRole('button', { name: t('sync') })).to.have.property(
      'disabled',
      true
    )
    expect(
      fetchMock.callHistory.called(
        `${projectUrl}/merge/overview${delegatedQuery}`
      )
    ).to.equal(true)

    revoked = true
    fireEvent.click(screen.getByRole('button', { name: t('refresh') }))
    await screen.findByText(
      'Project access to GitHub changed. Ask the project owner to verify your access.'
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Use my GitHub account' })
    )
    await waitFor(() =>
      expect(fetchMock.callHistory.calls(`${projectUrl}/state`)).to.have.length(
        2
      )
    )
  })

  it('requires a deliberate project choice when the personal account has no repository access', async function () {
    fetchMock.get(`${projectUrl}/state`, {
      ...projectSyncState,
      capability: {
        personal: 'no-permission',
        delegated: { revision: grantRevision },
        manage: null,
      },
    })

    renderGitSyncModal()
    await screen.findByText('Your GitHub account cannot sync this repository.')
    screen.getByRole('button', { name: 'Use project access' })
    expect(fetchMock.callHistory.calls()).to.have.length(1)
  })

  it('confirms the existing repository, handles an advanced anchor and reloads before allowing grant management', async function () {
    let isBound = false
    let canBind = false
    const binding = {
      linkId: 'dddddddddddddddddddddddd',
      repoFullName: 'owner/repo',
      defaultBranchName: 'trunk',
      lastSyncCommit: 'a'.repeat(40),
      expectedRevision: null,
    }
    fetchMock.get(`${projectUrl}/state`, () => ({
      ...projectSyncState,
      capability: {
        personal: 'ready',
        delegated: null,
        manage: {
          revision: null,
          editorIds: [],
          ...(isBound ? {} : { legacyBinding: binding }),
        },
      },
    }))
    fetchMock.get(`${projectUrl}/merge/overview`, emptyPreview)
    const bindRoute = `${projectUrl}/repository-binding`
    fetchMock.put(bindRoute, () => {
      if (!canBind) return 409
      isBound = true
      return { repoId: 42 }
    })
    sinon.stub(console, 'error')

    renderGitSyncModal()
    const openBinding = () =>
      screen.findByRole('button', {
        name: t('github_sync_verify_existing_repository'),
      })
    fireEvent.click(await openBinding())
    expect(
      screen.queryByRole('button', { name: 'Manage editor access' })
    ).to.equal(null)
    await screen.findByText(
      `${binding.repoFullName} · ${binding.defaultBranchName}`
    )
    fireEvent.click(
      screen.getByRole('button', { name: t('github_sync_confirm_repository') })
    )
    await screen.findByText(t('github_sync_repository_binding_retry'))
    fireEvent.click(
      screen.getByRole('button', {
        name: t('github_sync_return_to_personal_sync'),
      })
    )

    canBind = true
    fireEvent.click(await openBinding())
    fireEvent.click(
      screen.getByRole('button', { name: t('github_sync_confirm_repository') })
    )
    await screen.findByRole('button', { name: 'Manage editor access' })
    expect(fetchMock.callHistory.calls(bindRoute)).to.have.length(2)
    expect(fetchMock.callHistory.lastCall(bindRoute)?.options?.body).to.equal(
      JSON.stringify(binding)
    )
    expect(fetchMock.callHistory.calls(`${projectUrl}/state`)).to.have.length(3)
    expect(fetchMock.callHistory.called(`${projectUrl}/delegation`)).to.equal(
      false
    )
    expect(fetchMock.callHistory.called(`${projectUrl}/merge`)).to.equal(false)
  })

  it('lets the owner enable selected editors and revoke only the current revision', async function () {
    let revision: string | null = null
    let editorIds: string[] = []
    const revokedRevision = 'ee112233-4455-4677-8899-aabbccddeeff'
    fetchMock.get(`${projectUrl}/state`, () => ({
      ...projectSyncState,
      capability: {
        personal: 'ready',
        delegated: null,
        manage: { revision, editorIds },
      },
    }))
    fetchMock.get(`${projectUrl}/merge/overview`, emptyPreview)
    fetchMock.put(
      `${projectUrl}/delegation`,
      () => {
        revision = grantRevision
        editorIds = [eligibleEditor._id]
        return { revision }
      },
      { name: 'enable' }
    )
    fetchMock.delete(
      `${projectUrl}/delegation`,
      () => {
        revision = revokedRevision
        editorIds = []
        return { revision }
      },
      { name: 'revoke' }
    )

    renderGitSyncModal([eligibleEditor, reviewer])
    fireEvent.click(
      await screen.findByRole('button', { name: 'Manage editor access' })
    )
    expect(
      screen.queryByRole('checkbox', { name: /Project Reviewer/ })
    ).to.equal(null)
    const editor = screen.getByRole('checkbox', {
      name: 'Invited Editor (editor@example.invalid)',
    })
    expect(editor).to.have.property('checked', false)
    fireEvent.click(editor)
    fireEvent.click(screen.getByRole('button', { name: t('save_changes') }))
    await waitFor(() =>
      expect(fetchMock.callHistory.lastCall('enable')?.options?.body).to.equal(
        JSON.stringify({
          expectedRevision: null,
          editorIds: [eligibleEditor._id],
        })
      )
    )
    fireEvent.click(
      await screen.findByRole('button', { name: 'Manage editor access' })
    )
    expect(
      screen.getByRole('checkbox', {
        name: 'Invited Editor (editor@example.invalid)',
      })
    ).to.have.property('checked', true)
    fireEvent.click(
      screen.getByRole('button', { name: 'Revoke project access' })
    )
    await waitFor(() =>
      expect(fetchMock.callHistory.lastCall('revoke')?.options?.body).to.equal(
        JSON.stringify({ expectedRevision: grantRevision })
      )
    )
    fireEvent.click(
      await screen.findByRole('button', { name: 'Manage editor access' })
    )
    expect(
      screen.queryByRole('button', { name: 'Revoke project access' })
    ).to.equal(null)
    expect(
      screen.getByRole('checkbox', {
        name: 'Invited Editor (editor@example.invalid)',
      })
    ).to.have.property('checked', false)
  })

  it('previews pending mixed recovery read-only and requires an owner action to settle', async function () {
    const recovery = `${projectUrl}/delegation/recovery`
    const attempt = {
      direction: 'mixed',
      attemptId: '3aec54b7-9acb-4d4d-a692-d2f133742792',
      expectedRevision: grantRevision,
    }
    let provable = false
    fetchMock.get(`${projectUrl}/state`, {
      ...projectSyncState,
      capability: {
        personal: 'ready',
        delegated: null,
        manage: { revision: grantRevision, editorIds: [], mixedRecovery: true },
      },
    })
    fetchMock.get(`${projectUrl}/merge/overview`, emptyPreview)
    fetchMock.get(
      recovery,
      { attempts: [attempt], personalSyncInFlight: false },
      { name: 'recovery-preview' }
    )
    fetchMock.post(recovery, () => (provable ? { outcome: 'settled' } : 409), {
      name: 'recovery-settle',
    })
    renderGitSyncModal()
    expect(fetchMock.callHistory.called('recovery-preview')).to.equal(false)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Manage editor access' })
    )
    const button = async () =>
      screen.findByRole('button', {
        name: t('github_sync_delegated_mixed_recovery_check'),
      })
    await button()
    expect(fetchMock.callHistory.calls('recovery-preview')).to.have.length(1)
    expect(fetchMock.callHistory.called('recovery-settle')).to.equal(false)
    fireEvent.click(await button())
    await screen.findByText(t('github_sync_delegated_mixed_recovery_pending'))
    expect(
      fetchMock.callHistory.lastCall('recovery-settle')?.options?.body
    ).to.equal(JSON.stringify(attempt))
    provable = true
    fireEvent.click(await button())
    await screen.findByText(t('github_sync_delegated_mixed_recovery_settled'))
    expect(
      screen.queryByRole('button', {
        name: t('github_sync_delegated_mixed_recovery_check'),
      })
    ).to.equal(null)
    expect(fetchMock.callHistory.calls('recovery-settle')).to.have.length(2)
    expect(fetchMock.callHistory.called(`${projectUrl}/merge`)).to.equal(false)
  })
})
