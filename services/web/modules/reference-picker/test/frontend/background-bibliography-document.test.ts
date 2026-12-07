import { expect } from 'chai'
import sinon from 'sinon'
import { OpenDocuments } from '@/features/ide-react/editor/open-documents'
import { DocumentContainer } from '@/features/ide-react/editor/document-container'
import { OfflineDocBackup } from '@/features/ide-react/editor/offline-doc-backup'
import EditorWatchdogManager from '@/features/ide-react/connection/editor-watchdog-manager'
import { createIdeEventEmitter } from '@/features/ide-react/create-ide-event-emitter'
import type { Socket } from '@/features/ide-react/connection/types/socket'
import { StringFileData } from 'overleaf-editor-core'

function fixture(history = false) {
  const callbacks = new Map<string, Set<(...args: unknown[]) => void>>()
  const sent: unknown[] = []
  function receive(event: string, ...args: unknown[]) {
    callbacks.get(event)?.forEach(callback => callback(...args))
  }
  const socket: Socket = {
    publicId: 'local-fixture',
    on(event, callback) {
      const group = callbacks.get(event) ?? new Set()
      group.add(callback)
      callbacks.set(event, group)
    },
    removeListener(event, callback) {
      callbacks.get(event)?.delete(callback)
    },
    emit(event, ...args: unknown[]) {
      const callback = args[args.length - 1]
      if (typeof callback !== 'function') throw new Error('fixture callback')
      if (event === 'joinDoc') {
        const contents = history
          ? new StringFileData('original').toRaw()
          : ['original']
        callback(
          null,
          contents,
          5,
          [],
          { changes: [], comments: [] },
          history ? 'history-ot' : 'sharejs-text-ot',
          { canSkipLeaveDoc: true }
        )
      } else if (event === 'applyOtUpdate') {
        sent.push(args[1])
        callback(null)
      } else {
        throw new Error('unexpected fixture message ' + event)
      }
    },
    socket: {
      connected: true,
      connecting: false,
      sessionid: 'synthetic',
      connect() {},
      disconnect() {},
      transports: [],
    },
    disconnect() {},
    forceDisconnectWithoutEvent() {},
  }
  const docs = new OpenDocuments(
    socket,
    new EditorWatchdogManager({ onTimeoutHandler: () => {} }),
    createIdeEventEmitter()
  )
  return { docs, receive, sent }
}

describe('reserved collaborative bibliography document', function () {
  beforeEach(function () {
    sinon.stub(OfflineDocBackup, 'readRecoverable').returns(null)
  })

  afterEach(function () {
    sinon.restore()
  })

  for (const history of [false, true]) {
    it(
      'waits for the exact server ack and keeps the editor reservation (' +
        (history ? 'history OT' : 'ShareJS') +
        ')',
      async function () {
        const { docs, receive, sent } = fixture(history)
        const action = Promise.withResolvers<DocumentContainer>()
        const signal = new AbortController().signal
        const append = docs.withBackgroundDocument('bib', async document => {
          action.resolve(document)
          await document.appendAcknowledged('original', '\nnew entry', signal)
          expect(document.getSnapshot()).to.equal('original\nnew entry')
          return 'confirmed'
        })
        const document = await action.promise
        expect(document.getSnapshot()).to.equal('original\nnew entry')
        expect(sent).to.have.length(1)
        expect(docs.getBackgroundDocumentSettlement('bib')).to.be.instanceOf(
          Promise
        )
        expect(() => docs.getDocument('bib')).to.throw('reservation')
        await expect(docs.withBackgroundDocument('bib', async () => 'wrong')).to
          .be.rejected
        let resolved = false
        void append.then(() => {
          resolved = true
        })
        await Promise.resolve()
        expect(resolved).to.equal(false)
        receive('otUpdateApplied', { doc: 'bib', v: 5 })
        expect(await append).to.equal('confirmed')
        expect(docs.getBackgroundDocumentSettlement('bib')).to.equal(undefined)
      }
    )
  }

  it('cancellation does not discard an in-flight edit or prematurely release the reservation', async function () {
    const { docs, receive, sent } = fixture()
    const action = Promise.withResolvers<void>()
    const controller = new AbortController()
    const append = docs.withBackgroundDocument('bib', async document => {
      const submitted = document.appendAcknowledged(
        'original',
        '\nnew',
        controller.signal
      )
      action.resolve()
      await submitted
    })
    const failure = expect(append).to.be.rejectedWith('not confirmed')
    await action.promise
    expect(sent.length).to.equal(1)
    controller.abort()
    await Promise.resolve()
    expect(docs.getBackgroundDocumentSettlement('bib')).to.be.instanceOf(
      Promise
    )
    expect(() => docs.getDocument('bib')).to.throw('reservation')
    receive('otUpdateApplied', { doc: 'bib', v: 5 })
    await failure
    expect(docs.getBackgroundDocumentSettlement('bib')).to.equal(undefined)
  })

  it('does not submit if the live snapshot or tracked state differs', async function () {
    const { docs, sent } = fixture()
    await docs.withBackgroundDocument('bib', async document => {
      const signal = new AbortController().signal
      expect(() =>
        document.appendAcknowledged('stale', '\nnew', signal)
      ).to.throw()
      document.setTrackChangesUserId('reviewer')
      expect(() =>
        document.appendAcknowledged('original', '\nnew', signal)
      ).to.throw()
    })
    expect(sent).to.have.length(0)
  })

  it('refuses a bibliography already owned by the visible editor', async function () {
    const { docs } = fixture()
    docs.getDocument('bib')
    await expect(docs.withBackgroundDocument('bib', async () => 'wrong')).to.be
      .rejected
  })
})
