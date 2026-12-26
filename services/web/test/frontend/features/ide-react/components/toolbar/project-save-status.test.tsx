import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import { useState, type PropsWithChildren } from 'react'
import sinon from 'sinon'
import ProjectSaveStatus from '@/features/ide-react/components/toolbar/project-save-status'
import {
  ConnectionContext,
  useConnectionContext,
} from '@/features/ide-react/context/connection-context'
import { OpenDocuments } from '@/features/ide-react/editor/open-documents'
import DocumentCompiler from '@/features/pdf-preview/util/compiler'
import { EditorProviders } from '../../../../helpers/editor-providers'

function SimulatedConnection({ children }: PropsWithChildren) {
  const connection = useConnectionContext()
  const [connected, setConnected] = useState(true)
  return (
    <ConnectionContext.Provider
      value={{ ...connection, isConnected: connected }}
    >
      <button onClick={() => setConnected(value => !value)}>
        Toggle test connection
      </button>
      {children}
    </ConnectionContext.Provider>
  )
}

describe('<ProjectSaveStatus />', function () {
  beforeEach(function () {
    sinon.stub(DocumentCompiler.prototype, 'compile').resolves()
  })

  afterEach(function () {
    cleanup()
    sinon.restore()
  })

  it('reports browser-buffered edits through disconnection until their save acknowledgment', function () {
    const buffered = sinon
      .stub(OpenDocuments.prototype, 'hasUnsavedChanges')
      .returns(false)
    render(
      <EditorProviders permissionsLevel="owner">
        <SimulatedConnection>
          <ProjectSaveStatus />
        </SimulatedConnection>
      </EditorProviders>
    )

    const status = within(screen.getByRole('status'))
    const toggle = screen.getByRole('button', {
      name: 'Toggle test connection',
    })
    status.getByText('Saved', { exact: true })

    buffered.returns(true)
    act(() => window.dispatchEvent(new CustomEvent('doc:changed')))
    status.getByText('Saving', { exact: true })

    fireEvent.click(toggle)
    status.getByText('Unsaved changes', { exact: true })

    fireEvent.click(toggle)
    status.getByText('Saving', { exact: true })

    buffered.returns(false)
    act(() => window.dispatchEvent(new CustomEvent('doc:saved')))
    status.getByText('Saved', { exact: true })
  })

  it('reports a disconnected editor independently of whether changes are queued', function () {
    sinon.stub(OpenDocuments.prototype, 'hasUnsavedChanges').returns(false)
    render(
      <EditorProviders permissionsLevel="owner">
        <SimulatedConnection>
          <ProjectSaveStatus />
        </SimulatedConnection>
      </EditorProviders>
    )

    fireEvent.click(
      screen.getByRole('button', { name: 'Toggle test connection' })
    )
    within(screen.getByRole('status')).getByText('Disconnected', {
      exact: true,
    })
  })
})
