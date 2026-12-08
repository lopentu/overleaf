import { expect } from 'chai'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { insertCite } from '@/features/source-editor/extensions/toolbar/commands'

describe('Insert citation toolbar command', function () {
  let view: EditorView
  let container: HTMLElement

  beforeEach(function () {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(function () {
    view.destroy()
    container.remove()
  })

  function createView(readOnly = false) {
    view = new EditorView({
      parent: container,
      state: EditorState.create({
        doc: 'Text',
        selection: { anchor: 4 },
        extensions: [EditorState.readOnly.of(readOnly)],
      }),
    })
  }

  it('opens the installed picker without writing a placeholder', function () {
    createView()
    let opened = false
    const open = (event: Event) => {
      opened = true
      event.preventDefault()
    }
    window.addEventListener('reference:openPicker', open)
    try {
      expect(insertCite(view)).to.be.true
      expect(opened).to.be.true
      expect(view.state.doc.toString()).to.equal('Text')
    } finally {
      window.removeEventListener('reference:openPicker', open)
    }
  })

  it('preserves the ordinary snippet when no picker is installed', function () {
    createView()
    expect(insertCite(view)).to.be.true
    expect(view.state.doc.toString()).to.equal('Text\\cite{}')
  })

  it('does not start a picker or write when the editor is read-only', function () {
    createView(true)
    let opened = false
    const open = () => {
      opened = true
    }
    window.addEventListener('reference:openPicker', open)
    try {
      expect(insertCite(view)).to.be.false
      expect(opened).to.be.false
      expect(view.state.doc.toString()).to.equal('Text')
    } finally {
      window.removeEventListener('reference:openPicker', open)
    }
  })
})
