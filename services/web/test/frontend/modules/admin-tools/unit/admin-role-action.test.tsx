import { expect } from 'chai'
import sinon from 'sinon'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import UserListTableRow from '../../../../../modules/admin-tools/frontend/js/user-list/components/table/user-list-table-row'
import ActionsDropdown from '../../../../../modules/admin-tools/frontend/js/user-list/components/dropdown/actions-dropdown'
import { UsersPageProvider } from '../../../../../modules/admin-tools/frontend/js/users-page-context'
import {
  UserListProvider,
  useUserListContext,
} from '../../../../../modules/admin-tools/frontend/js/user-list/context/user-list-context'
import type { User } from '../../../../../modules/admin-tools/types/user/api'
import { resetMeta } from '../../../helpers/reset-meta'

const member: User = {
  id: 'member',
  email: 'member@example.test',
  firstName: 'Lab',
  lastName: 'Member',
  isAdmin: false,
  loginCount: 2,
  signUpDate: '2026-01-01T00:00:00.000Z',
  authMethods: ['local'],
  allowUpdateDetails: true,
  allowUpdateIsAdmin: true,
  suspended: false,
  inactive: false,
  deleted: false,
}

function renderActions(user: User, mobile = false) {
  window.metaAttributesCache.set('ol-user_id', 'site-admin')
  window.metaAttributesCache.set('ol-csrfToken', 'test-csrf')
  window.metaAttributesCache.set('ol-prefetchedUsersBlob', {
    users: [user],
    totalSize: 1,
  })
  function UserActions() {
    const { loadedUsers } = useUserListContext()
    const [currentUser] = loadedUsers
    return mobile ? (
      <ActionsDropdown user={currentUser} />
    ) : (
      <table>
        <tbody>
          <UserListTableRow user={currentUser} selected={false} filter="all" />
        </tbody>
      </table>
    )
  }

  render(
    <UsersPageProvider>
      <UserListProvider>
        <UserActions />
      </UserListProvider>
    </UsersPageProvider>
  )
}

describe('site administrator role actions', function () {
  afterEach(function () {
    cleanup()
    sinon.restore()
    resetMeta()
  })

  it('confirms the selected account before changing only its admin role', async function () {
    const fetch = sinon.stub(globalThis, 'fetch').resolves(
      new Response(JSON.stringify({ isAdmin: true }), {
        headers: { 'Content-Type': 'application/json' },
      })
    )
    renderActions(member)
    expect(screen.queryByText('Site admin')).to.equal(null)
    const action = screen.getByRole('button', { name: 'Grant site admin' })

    fireEvent.click(action)
    let dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByText(/member@example\.test/)).to.exist
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).to.equal(null))
    expect(fetch).not.to.have.been.called

    fireEvent.click(action)
    dialog = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'Grant site admin' }))
    await waitFor(() => expect(fetch).to.have.been.calledOnce)
    const [url, options] = fetch.firstCall.args
    expect(String(url)).to.match(/\/admin\/user\/member\/update$/)
    expect(options?.method).to.equal('POST')
    expect(new Headers(options?.headers).get('X-Csrf-Token')).to.equal(
      'test-csrf'
    )
    expect(JSON.parse(String(options?.body))).to.deep.equal({ isAdmin: true })
    await waitFor(() => expect(screen.queryByRole('dialog')).to.equal(null))
    expect(screen.getByRole('button', { name: 'Revoke site admin' })).to.exist
    const nameCell = within(
      screen.getByRole('cell', { name: 'Lab Member Site admin' })
    )
    expect(nameCell.getByText('Site admin')).to.exist

    fetch.resolves(
      new Response(JSON.stringify({ isAdmin: false }), {
        headers: { 'Content-Type': 'application/json' },
      })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Revoke site admin' }))
    dialog = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'Revoke site admin' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).to.equal(null))
    expect(screen.getByRole('button', { name: 'Grant site admin' })).to.exist
    expect(screen.queryByText('Site admin')).to.equal(null)
  })

  it('shows the matching role action in the mobile actions menu', async function () {
    renderActions({ ...member, isAdmin: true }, true)
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }))
    expect(await screen.findByText('Revoke site admin')).to.exist
  })

  for (const [reason, overrides] of Object.entries({
    'your own account': { id: 'site-admin', isAdmin: true },
    'externally managed roles': { allowUpdateIsAdmin: false },
    'suspended members': { suspended: true },
    'deleted accounts': { deleted: true },
  })) {
    it(`omits role actions for ${reason}`, function () {
      renderActions({ ...member, ...overrides })
      expect(screen.queryByRole('button', { name: /site admin/i })).to.equal(
        null
      )
    })
  }
})
