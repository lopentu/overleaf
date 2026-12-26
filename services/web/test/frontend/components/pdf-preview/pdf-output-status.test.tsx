import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect } from 'chai'
import sinon from 'sinon'
import { CommandRegistryProvider } from '@/features/ide-react/context/command-registry-context'
import PdfCompileButton from '@/features/pdf-preview/components/pdf-compile-button'
import PdfHybridDownloadButton from '@/features/pdf-preview/components/pdf-hybrid-download-button'
import { PdfPreviewMessages } from '@/features/pdf-preview/components/pdf-preview-messages'
import { DetachCompileContext } from '@/shared/context/detach-compile-context'
import {
  LayoutContext,
  LayoutContextValue,
} from '@/shared/context/layout-context'
import type { CompileContext } from '@/shared/context/local-compile-context'
import { ProjectProvider } from '@/shared/context/project-context'

const firstPdf = '/download/project/project-id/build/first/output/output.pdf'
const retryPdf = '/download/project/project-id/build/retry/output/output.pdf'

function preview(state: Partial<CompileContext>) {
  return (
    <ProjectProvider>
      <DetachCompileContext.Provider value={state as CompileContext}>
        <LayoutContext.Provider
          value={{ detachRole: null } as LayoutContextValue}
        >
          <CommandRegistryProvider>
            <PdfCompileButton />
            <PdfHybridDownloadButton />
            <PdfPreviewMessages />
          </CommandRegistryProvider>
        </LayoutContext.Provider>
      </DetachCompileContext.Provider>
    </ProjectProvider>
  )
}

describe('PDF output status', function () {
  afterEach(function () {
    sinon.restore()
  })

  it('identifies previous output after edits and a failed compile until a retry succeeds', async function () {
    const checkDownload = sinon
      .stub(globalThis, 'fetch')
      .resolves(
        new Response(null, { headers: { 'Content-Type': 'application/pdf' } })
      )
    const startCompile = sinon.stub().resolves()
    const success = { pdfUrl: firstPdf, pdfDownloadUrl: firstPdf, startCompile }
    const { rerender } = render(preview(success))
    expect(
      screen.getByRole('link', { name: 'Download PDF' }).getAttribute('href')
    ).to.equal(firstPdf)
    expect(screen.queryByText(/include your latest changes/)).to.not.exist

    rerender(preview({ ...success, editedSinceCompileStarted: true }))
    screen.getByText('Recompile to include your latest changes in the PDF.')
    await userEvent.click(screen.getByRole('button', { name: 'Recompile' }))
    expect(startCompile).to.have.been.calledOnce

    rerender(preview({ ...success, compiling: true }))
    screen.getByText('Showing the last compiled PDF while compilation runs.')

    rerender(preview({ ...success, error: 'failure', showLogs: true }))
    expect(
      (
        await screen.findByRole('link', { name: 'Download last compiled PDF' })
      ).getAttribute('href')
    ).to.equal(firstPdf)
    expect(checkDownload).to.have.been.calledOnceWith(
      firstPdf,
      sinon.match({ method: 'HEAD' })
    )
    expect(screen.queryByText(/while compilation runs/)).to.not.exist
    await userEvent.click(screen.getByRole('button', { name: 'Recompile' }))
    expect(startCompile).to.have.been.calledTwice

    rerender(
      preview({ ...success, error: 'failure', showLogs: true, compiling: true })
    )
    expect(screen.queryByRole('link', { name: 'Download last compiled PDF' }))
      .to.not.exist

    rerender(preview({ pdfUrl: retryPdf, pdfDownloadUrl: retryPdf }))
    expect(
      screen.getByRole('link', { name: 'Download PDF' }).getAttribute('href')
    ).to.equal(retryPdf)
    expect(screen.queryByRole('link', { name: 'Download last compiled PDF' }))
      .to.not.exist
  })

  it('shows the previous download when compilation stops on the first error', async function () {
    sinon
      .stub(globalThis, 'fetch')
      .resolves(
        new Response(null, { headers: { 'Content-Type': 'application/pdf' } })
      )
    render(
      preview({
        pdfUrl: firstPdf,
        pdfDownloadUrl: firstPdf,
        showLogs: true,
        stoppedOnFirstError: true,
      })
    )
    expect(
      (
        await screen.findByRole('link', { name: 'Download last compiled PDF' })
      ).getAttribute('href')
    ).to.equal(firstPdf)
  })

  it('withdraws the link if a later failed retry follows output expiry', async function () {
    const checkDownload = sinon.stub(globalThis, 'fetch')
    checkDownload
      .onFirstCall()
      .resolves(
        new Response(null, { headers: { 'Content-Type': 'application/pdf' } })
      )
    checkDownload.onSecondCall().resolves(new Response(null, { status: 404 }))

    const failed = {
      pdfUrl: firstPdf,
      pdfDownloadUrl: firstPdf,
      error: 'failure',
      showLogs: true,
    }
    const { rerender } = render(preview(failed))
    await screen.findByRole('link', { name: 'Download last compiled PDF' })

    rerender(preview({ ...failed, compiling: true }))
    await act(async () => rerender(preview(failed)))

    expect(checkDownload).to.have.been.calledTwice
    expect(screen.queryByRole('link', { name: 'Download last compiled PDF' }))
      .to.not.exist
  })

  it('shows no previous download when the compiler has no retained output', function () {
    render(preview({ error: 'error', showLogs: true }))
    expect(screen.queryByRole('link', { name: /Download/ })).to.not.exist
  })
})
