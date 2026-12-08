import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { expect } from 'chai'
import fetchMock from 'fetch-mock'
import sinon from 'sinon'
import ZoteroReferenceSearch from '../../frontend/js/components/zotero-reference-search'
import ReferencePickerModal from '../../frontend/js/components/reference-picker-modal'
import { ReferencesContext } from '@/features/ide-react/context/references-context'

const item = {
  key: 'ABCD1234',
  title: 'Zotero test article',
  creators: 'A. Smith',
  date: '2026',
}
const bibtex = '@article{Smith2026,title={Zotero test article}}'
const controls = () => ({
  onImport: sinon.stub().resolves('Smith2026'),
  onImported: sinon.stub(),
  onBusyChange: sinon.stub(),
  canWrite: true,
  targetName: 'references.bib',
})
const itemsURL = '/user/zotero/items?query=article'

describe('direct Zotero reference search', function () {
  beforeEach(function () {
    // The shared bootstrap uses JSDOM AbortControllers with Node's native
    // AbortSignal and a minimal BroadcastChannel lacking close().
    sinon.stub(globalThis, 'AbortSignal').value(window.AbortSignal)
    class ClosableChannel extends BroadcastChannel {
      close() {}
    }
    sinon.stub(globalThis, 'BroadcastChannel').value(ClosableChannel)
  })

  afterEach(function () {
    cleanup()
    fetchMock.removeRoutes().clearHistory()
    sinon.restore()
  })

  it('does not query Zotero until the local picker source is explicitly changed', async function () {
    fetchMock.get('/user/zotero/groups', { status: 200, body: [] })
    const localSearch = sinon.stub().resolves({ hits: [] })
    render(
      <ReferencesContext.Provider
        value={{
          referenceKeys: new Set(),
          indexAllReferences: async () => {},
          searchLocalReferences: localSearch,
        }}
      >
        <ReferencePickerModal
          show
          onApply={() => {}}
          onClose={() => {}}
          initialKeys={[]}
          zoteroEnabled
          zoteroCanWrite
          zoteroTargetName="references.bib"
          onZoteroImport={async () => 'Smith2026'}
        />
      </ReferencesContext.Provider>
    )
    await waitFor(() => expect(localSearch.callCount).to.equal(1))
    expect(fetchMock.callHistory.calls()).to.have.length(0)
    fireEvent.click(screen.getByRole('button', { name: 'Search Zotero' }))
    await waitFor(() =>
      expect(fetchMock.callHistory.calls('/user/zotero/groups')).to.have.length(
        1
      )
    )
  })

  it('selects the citation key only after the guarded bibliography promise resolves', async function () {
    const deferred = Promise.withResolvers<string>()
    const props = controls()
    props.onImport.returns(deferred.promise)
    fetchMock.get('/user/zotero/groups', { status: 200, body: [] })
    fetchMock.get(itemsURL, { status: 200, body: [item] })
    fetchMock.get('/user/zotero/item?key=ABCD1234&format=bibtex', { bibtex })
    render(<ZoteroReferenceSearch {...props} />)
    const search = await screen.findByRole('searchbox', {
      name: 'Search Zotero',
    })
    fireEvent.change(search, { target: { value: 'article' } })
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Add to bibliography and select',
      })
    )
    await waitFor(() => expect(props.onImport.calledOnce).to.equal(true))
    expect(props.onImported.called).to.equal(false)
    await act(async () => deferred.resolve('Smith2026'))
    expect(props.onImported.calledOnceWithExactly('Smith2026')).to.equal(true)
  })

  it('does not import for a read-only editor', async function () {
    const props = controls()
    fetchMock.get('/user/zotero/groups', { status: 200, body: [] })
    fetchMock.get(itemsURL, { status: 200, body: [item] })
    render(<ZoteroReferenceSearch {...props} canWrite={false} />)
    fireEvent.change(await screen.findByRole('searchbox'), {
      target: { value: 'article' },
    })
    const add = await screen.findByRole('button', {
      name: 'Add to bibliography and select',
    })
    expect(add.hasAttribute('disabled')).to.equal(true)
    fireEvent.click(add)
    expect(props.onImport.called).to.equal(false)
  })

  it('does not select an item after its picker has closed', async function () {
    const deferred = Promise.withResolvers<string>()
    const props = controls()
    props.onImport.returns(deferred.promise)
    fetchMock.get('/user/zotero/groups', { status: 200, body: [] })
    fetchMock.get(itemsURL, { status: 200, body: [item] })
    fetchMock.get('/user/zotero/item?key=ABCD1234&format=bibtex', { bibtex })
    const view = render(<ZoteroReferenceSearch {...props} />)
    fireEvent.change(await screen.findByRole('searchbox'), {
      target: { value: 'article' },
    })
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Add to bibliography and select',
      })
    )
    await waitFor(() => expect(props.onImport.calledOnce).to.equal(true))
    view.unmount()
    await act(async () => deferred.resolve('Smith2026'))
    expect(props.onImported.called).to.equal(false)
    expect(props.onImport.firstCall.args[1].aborted).to.equal(true)
  })
})
