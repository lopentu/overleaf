import { useRef, useState } from 'react'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect } from 'chai'
import sinon from 'sinon'
import { ReferencesContext } from '@/features/ide-react/context/references-context'
import ReferencePickerModal from '../../frontend/js/components/reference-picker-modal'

function Picker() {
  const [show, setShow] = useState(false)
  const opener = useRef<HTMLButtonElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)

  return (
    <ReferencesContext.Provider
      value={{
        referenceKeys: new Set(),
        indexAllReferences: async () => {},
        searchLocalReferences: async () => ({ hits: [] }),
      }}
    >
      <textarea aria-label="Editor" ref={editor} />
      <button type="button" ref={opener} onClick={() => setShow(true)}>
        Insert citation
      </button>
      {show && (
        <ReferencePickerModal
          show
          initialKeys={[]}
          onApply={() => true}
          onClose={() => setShow(false)}
          returnFocus={applied => {
            const target = applied ? editor.current : opener.current
            if (!target) throw new Error('Missing focus target')
            return target
          }}
        />
      )}
    </ReferencesContext.Provider>
  )
}

describe('Reference picker dialog focus', function () {
  beforeEach(function () {
    // JSDOM has no layout. Give tabbable visible geometry for this test.
    const rect = new window.DOMRect(0, 0, 20, 20)
    const rects = Object.assign([rect], {
      item: (index: number) => (index === 0 ? rect : null),
    })
    sinon.stub(HTMLElement.prototype, 'getClientRects').returns(rects)
  })

  afterEach(function () {
    cleanup()
    sinon.restore()
  })

  it('names the dialog, focuses search and returns focus to the trigger on Escape', async function () {
    const user = userEvent.setup()
    render(<Picker />)
    const opener = screen.getByRole('button', { name: 'Insert citation' })
    await user.click(opener)
    await screen.findByRole('dialog', { name: 'Select references' })
    const search = screen.getByRole('searchbox')
    await waitFor(() => expect(document.activeElement).to.equal(search))
    fireEvent.keyDown(search, { key: 'Escape', keyCode: 27 })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).to.equal(null)
      expect(document.activeElement).to.equal(opener)
    })
  })

  it('returns focus to the editor after applying a citation', async function () {
    const user = userEvent.setup()
    render(<Picker />)
    await user.click(screen.getByRole('button', { name: 'Insert citation' }))
    await user.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).to.equal(null)
      expect(document.activeElement).to.equal(
        screen.getByRole('textbox', { name: 'Editor' })
      )
    })
  })
})
