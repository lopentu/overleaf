// @ts-check
import { beforeEach, expect, it, vi } from 'vitest'

import {
  gitBlobSha,
  snapshotContentDigest,
} from '../../app/src/GitHubAppSnapshotReader.mjs'
import { applyMixedLocalDocuments } from '../../app/src/GitHubDelegatedMixedLocal.mjs'

const calls = vi.hoisted(() => ({
  progress: vi.fn(),
  held: vi.fn(),
  claim: vi.fn(),
  confirm: vi.fn(),
  authorize: vi.fn(),
  flush: vi.fn(),
  latest: vi.fn(),
  checkpoint: vi.fn(),
  capture: vi.fn(),
  upsert: vi.fn(),
}))
vi.mock('../../app/src/GitHubDelegatedMixedJournal.mjs', () => ({
  readMixedDocumentProgress: calls.progress,
  matchesMixedJournal: calls.held,
  claimMixedDocumentDispatch: calls.claim,
  confirmMixedDocumentDispatch: calls.confirm,
  authorizeMixedDocumentDispatch: calls.authorize,
}))
vi.mock('../../app/src/GitMerge.mjs', () => ({
  captureImportTargets: calls.capture,
}))
vi.mock('../../app/src/HistoryManager.mjs', () => ({
  default: {
    latestVersion: calls.latest,
    getCheckpointSnapshot: calls.checkpoint,
  },
}))
vi.mock(
  '../../../../app/src/Features/Project/ProjectEntityUpdateHandler.mjs',
  () => ({
    default: { promises: { upsertDocWithPath: calls.upsert } },
  })
)
vi.mock(
  '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs',
  () => ({ default: { promises: { flushProjectToMongo: calls.flush } } })
)

const projectId = 'a'.repeat(24)
const editorId = 'b'.repeat(24)
const remoteCommit = 'c'.repeat(40)
const remoteTreeSha = 'd'.repeat(40)
const sha = (/** @type {string} */ text) => gitBlobSha(Buffer.from(text))
const files = ['one.tex', 'two.tex', 'local.tex', 'unrelated.tex']
const initial = ['old one', 'old two', 'local edit', 'retained']
const next = ['new one', 'new two', 'local edit', 'retained']
const desiredDigest = snapshotContentDigest(
  new Map(files.map((path, i) => [path, sha(next[i])]))
)
const incoming = files.slice(0, 2).map((path, i) => ({
  path,
  docId: 'd'.repeat(23) + i,
  version: 4,
  localSha: sha(initial[i]),
  remoteSha: sha(next[i]),
  resultSha: sha(next[i]),
}))
const outgoing = [
  {
    path: files[2],
    docId: 'e'.repeat(24),
    version: 8,
    localSha: sha(initial[2]),
  },
]
const intent = {
  editorId,
  plan: {
    checkpoint: { projectId, currentVersion: 10, remoteCommit },
    remoteTreeSha,
    localContentDigest: snapshotContentDigest(
      new Map(files.map((path, i) => [path, sha(initial[i])]))
    ),
    resultContentDigest: desiredDigest,
    incoming,
    outgoing,
  },
}
const git = { commit: 'f'.repeat(40) }
const leases = /** @type {Parameters<typeof applyMixedLocalDocuments>[3]} */ (
  /** @type {unknown} */ ({})
)

function fixture() {
  let completed = 0
  let drift = false
  let raced = false
  let liveDrift = false
  let liveVersion = 10
  /** @type {Array<{ticketId: string, verified?: unknown} | null>} */
  const slots = [null, null]
  const pinned = () => ({ head: remoteCommit, treeSha: remoteTreeSha })
  const source = {
    observe: vi.fn(async () => pinned()),
    readBlob: vi.fn(async path => Buffer.from(next[files.indexOf(path)])),
  }
  calls.progress.mockImplementation(async () => ({
    intent,
    slots: slots.slice(),
  }))
  calls.held.mockResolvedValue(true)
  calls.latest.mockImplementation(async () => liveVersion)
  calls.checkpoint.mockImplementation(async (_, version) =>
    Object.fromEntries(
      files.map((path, i) => [
        path,
        {
          data: {
            content:
              i === 3 && drift && version === liveVersion && version !== 10
                ? 'unrelated edit'
                : i < version - 10 && i < 2
                  ? next[i]
                  : initial[i],
          },
        },
      ])
    )
  )
  calls.capture.mockImplementation(
    async () =>
      new Map(
        [...incoming, ...outgoing].map((doc, i) => [
          '/' + doc.path,
          {
            docId: doc.docId,
            version:
              doc.version +
              (i < completed && i < 2 ? 1 : 0) +
              (raced && i === 2 ? 1 : 0),
            contentHash: sha(
              liveDrift && i === 0
                ? 'unexpected live doc'
                : i < completed && i < 2
                  ? next[i]
                  : initial[i]
            ),
          },
        ])
      )
  )
  calls.claim.mockImplementation(async (_, __, { path }) => {
    const i = files.indexOf(path)
    if (slots[i]) return null
    const ticketId = `claim-${i}`
    slots[i] = { ticketId }
    return { ticketId }
  })
  calls.confirm.mockImplementation(async (_, __, proof) => {
    const i = files.indexOf(proof.path)
    slots[i] = { ticketId: proof.ticketId, verified: proof }
    return true
  })
  calls.upsert.mockImplementation(
    async (_projectId, path, lines, _source, _editor, expected) => {
      await expected.authorizeWrite(30_000)
      const ordinal = files.indexOf(path.slice(1))
      expect(ordinal).toBe(completed)
      expect(lines).toEqual([next[ordinal]])
      expect(expected.docId).toBe(incoming[ordinal].docId)
      expect(expected.version).toBe(4)
      completed++
      liveVersion++
    }
  )
  return {
    source,
    slots,
    run: () => applyMixedLocalDocuments(intent, git, source, leases),
    change: (count = 1) => {
      completed += count
      liveVersion += count
    },
    setDrift: () => {
      drift = true
    },
    setLiveDrift: () => {
      liveDrift = true
    },
    race: () => {
      raced = true
    },
  }
}

beforeEach(() => vi.resetAllMocks())

it('uses the guarded updater exactly once for each document, proving every complete prefix first', async () => {
  const f = fixture()
  const result = await f.run()
  expect(result).toEqual({
    outcome: 'local-verified',
    historyVersion: 12,
    historyDigest: desiredDigest,
    documents: [
      ...incoming.map(({ path, docId }) => ({ path, docId, version: 5 })),
      ...outgoing.map(({ path, docId, version }) => ({ path, docId, version })),
    ],
  })
  expect(calls.upsert).toHaveBeenCalledTimes(2)
  expect(calls.confirm.mock.calls.map(args => args[2].historyVersion)).toEqual([
    11, 12,
  ])
  expect(calls.authorize).toHaveBeenCalledTimes(2)
  expect(calls.confirm.mock.invocationCallOrder[0]).toBeLessThan(
    calls.claim.mock.invocationCallOrder[1]
  )
})

it('never re-dispatches a retained claim and resumes only from an exact post-edit state', async () => {
  const f = fixture()
  f.slots[0] = { ticketId: 'lost-ack' }
  expect(await f.run()).toEqual({ outcome: 'unresolved' })
  expect(calls.upsert).not.toHaveBeenCalled()
  f.change()
  expect((await f.run()).outcome).toBe('local-verified')
  expect(calls.upsert).toHaveBeenCalledExactlyOnceWith(
    projectId,
    '/two.tex',
    ['new two'],
    'github',
    editorId,
    expect.any(Object)
  )
  expect(calls.confirm.mock.calls[0][2]).toMatchObject({
    ticketId: 'lost-ack',
    path: 'one.tex',
    version: 5,
    historyVersion: 11,
  })
})

it('stops before continuation if unrelated project content or another planned document version diverges', async () => {
  for (const mode of ['drift', 'race', 'live-drift']) {
    const f = fixture()
    f.slots[0] = { ticketId: 'dispatched' }
    f.change()
    if (mode === 'drift') f.setDrift()
    else if (mode === 'race') f.race()
    else f.setLiveDrift()
    expect(await f.run()).toEqual({ outcome: 'unresolved' })
  }
  expect(calls.confirm).not.toHaveBeenCalled()
  expect(calls.upsert).not.toHaveBeenCalled()
})

it('never uses bad provider bytes or writes after the scoped branch moves', async () => {
  const f = fixture()
  f.source.readBlob.mockResolvedValueOnce(Buffer.from('wrong bytes'))
  expect(await f.run()).toEqual({ outcome: 'unresolved' })
  expect(calls.claim).not.toHaveBeenCalled()
  f.source.observe.mockResolvedValue({
    head: '0'.repeat(40),
    treeSha: remoteTreeSha,
  })
  expect(await f.run()).toEqual({ outcome: 'unresolved' })
  expect(calls.upsert).not.toHaveBeenCalled()
})

it('preserves a new claim if the branch moves at the final updater authorization', async () => {
  const f = fixture()
  const source = { head: remoteCommit, treeSha: remoteTreeSha }
  f.source.observe
    .mockResolvedValueOnce(source)
    .mockResolvedValueOnce(source)
    .mockResolvedValueOnce({ ...source, head: '0'.repeat(40) })
  expect(await f.run()).toEqual({ outcome: 'unresolved' })
  expect(calls.claim).toHaveBeenCalledOnce()
  expect(calls.upsert).toHaveBeenCalledOnce()
  expect(calls.authorize).not.toHaveBeenCalled()
  expect(calls.confirm).not.toHaveBeenCalled()
  expect(await f.run()).toEqual({ outcome: 'unresolved' })
  expect(calls.upsert).toHaveBeenCalledOnce()
})
