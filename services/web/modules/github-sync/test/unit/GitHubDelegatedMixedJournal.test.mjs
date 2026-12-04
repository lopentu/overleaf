// @ts-check
import assert from 'node:assert/strict'
import { beforeEach, expect, it, vi } from 'vitest'

import {
  admitMixedOperation,
  claimMixedDocumentDispatch,
  claimMixedRefDispatch,
  finishMixedOperationUnderLease,
  confirmMixedDocumentDispatch,
  matchesMixedJournal,
  matchesMixedPublication,
  loadOwnerMixedPublication,
  sealMixedCommit,
  verifyMixedOutcome,
  settleMixedOperation,
} from '../../app/src/GitHubDelegatedMixedJournal.mjs'
import SyncStateManager from '../../app/src/SyncStateManager.mjs'

const mocks = vi.hoisted(() => ({
  projectUpdate: vi.fn(),
  refUpdate: vi.fn(),
  startSession: vi.fn(),
  projectExists: vi.fn(),
  refExists: vi.fn(),
  projectDelete: vi.fn(),
  projectFind: vi.fn(),
}))
vi.mock('../../../../app/src/infrastructure/Mongoose.mjs', () =>
  vi.importActual('mongoose')
)
vi.mock('../../app/src/HistoryManager.mjs', () => ({ default: {} }))
vi.mock('../../app/models/githubSyncProjectStates.mjs', () => ({
  GitHubSyncExportClaims: {},
  GitHubSyncProjectStates: {
    updateOne: mocks.projectUpdate,
    startSession: mocks.startSession,
    exists: mocks.projectExists,
    deleteMany: mocks.projectDelete,
    findOne: mocks.projectFind,
  },
  GitHubSyncRefUpdateLedgers: {
    updateOne: mocks.refUpdate,
    exists: mocks.refExists,
  },
}))

const ids = {
  projectId: 'a'.repeat(24),
  editorId: 'b'.repeat(24),
  linkId: 'c'.repeat(24),
  ownerId: 'd'.repeat(24),
  expectedRevision: '0ea8cd7e-3ede-45c7-907a-87fa598d07d5',
}
const uuid = '3aec54b7-9acb-4d4d-a692-d2f133742792'
const scope = {
  repoId: 42,
  repoFullName: 'test/synthetic',
  defaultBranchName: 'Main',
  installationId: 71,
  revision: ids.expectedRevision,
}
const grant = {
  ownerId: ids.ownerId,
  ownershipRevision: null,
  connectionGeneration: 'c7a26045-dc2d-416e-b892-61e8f084ff79',
}
const out = {
  path: 'main.tex',
  docId: 'e'.repeat(24),
  version: 4,
  baseSha: '1'.repeat(40),
  localSha: '2'.repeat(40),
  remoteSha: '1'.repeat(40),
  resultSha: '2'.repeat(40),
}
const incoming = {
  path: 'refs.tex',
  docId: 'f'.repeat(24),
  version: 8,
  baseSha: '3'.repeat(40),
  localSha: '3'.repeat(40),
  remoteSha: '4'.repeat(40),
  resultSha: '4'.repeat(40),
}
const plan = {
  format: 1,
  checkpoint: {
    projectId: ids.projectId,
    baseCommit: '5'.repeat(40),
    remoteCommit: '6'.repeat(40),
    baseVersion: 2,
    currentVersion: 8,
  },
  baseTreeSha: '7'.repeat(40),
  remoteTreeSha: '8'.repeat(40),
  resultTreeSha: '9'.repeat(40),
  localContentDigest: '1'.repeat(64),
  resultContentDigest: '2'.repeat(64),
  incoming: [incoming],
  outgoing: [out],
}
const commit = {
  commit: 'a'.repeat(40),
  treeSha: plan.resultTreeSha,
  parentCommit: plan.checkpoint.remoteCommit,
}
const verified = {
  remoteHead: commit.commit,
  remoteTreeSha: commit.treeSha,
  historyVersion: 9,
  historyDigest: plan.resultContentDigest,
  documents: [
    { path: incoming.path, docId: incoming.docId, version: 9 },
    { path: out.path, docId: out.docId, version: 4 },
  ],
}
const attempt = {
  attemptId: uuid,
  message: 'Synthetic disjoint merge',
  plan,
  grant,
}

function lease() {
  return { assertHeldFor: vi.fn(async () => Infinity) }
}
const currentLink = {
  _id: ids.linkId,
  projectId: ids.projectId,
  repoId: scope.repoId,
  repoFullName: scope.repoFullName,
  defaultBranchName: scope.defaultBranchName,
  delegationRevision: scope.revision,
  delegation: { ...scope, ...grant },
}
const currentOwner = {
  link: currentLink,
  ownershipRevision: grant.ownershipRevision,
  connectionGeneration: grant.connectionGeneration,
}

function authority() {
  const { ownerId, editorId, ...shared } = ids
  const authority = {
    project: lease(),
    owner: lease(),
    reauthorize: vi.fn(async () => scope),
  }
  return {
    editor: { ...authority, binding: { ...shared, editorId } },
    owner: {
      ...authority,
      binding: { ...shared, ownerId },
      reauthorize: vi.fn(
        async () =>
          /** @type {Awaited<ReturnType<Parameters<typeof settleMixedOperation>[3]['reauthorize']>>} */ (
            /** @type {unknown} */ (currentOwner)
          )
      ),
    },
  }
}
function transaction() {
  const session = {
    startTransaction: vi.fn(),
    commitTransaction: vi.fn(),
    abortTransaction: vi.fn(),
    endSession: vi.fn(),
    inTransaction: vi.fn(() => true),
  }
  session.commitTransaction.mockImplementation(async () => {
    session.inTransaction.mockReturnValue(false)
  })
  mocks.startSession.mockResolvedValue(session)
  return session
}
const written = { acknowledged: true, modifiedCount: 1, upsertedCount: 0 }

beforeEach(() => {
  vi.resetAllMocks()
  transaction()
  mocks.projectUpdate.mockResolvedValue(written)
  mocks.refUpdate.mockResolvedValue(written)
})

it('admits a single attempt across the exact clean link and repo/ref in one majority transaction', async () => {
  const session = transaction()
  const intent = await admitMixedOperation(attempt, scope, authority().editor)
  assert(intent)
  expect(mocks.projectUpdate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      _id: expect.anything(),
      lastSyncCommit: plan.checkpoint.baseCommit,
      lastSyncVersion: 2,
      pendingPull: { $exists: false },
      personalMergeId: { $exists: false },
      'delegation.ownerId': ids.ownerId,
    }),
    {
      $set: {
        pendingPull: expect.objectContaining({
          attemptId: uuid,
          mixed: expect.objectContaining({ intent }),
        }),
      },
    },
    expect.objectContaining({ session })
  )
  expect(mocks.refUpdate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      repoId: 42,
      ref: 'refs/heads/Main',
      pending: { $exists: false },
    }),
    expect.objectContaining({
      $set: expect.objectContaining({
        pending: expect.objectContaining({
          mixedIntentDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        }),
      }),
    }),
    expect.objectContaining({ session, upsert: true })
  )
  expect(session.startTransaction).toHaveBeenCalledWith(
    expect.objectContaining({
      readPreference: 'primary',
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    })
  )
  expect(session.commitTransaction).toHaveBeenCalledOnce()
  expect(session.abortTransaction).not.toHaveBeenCalled()
})

it('aborts both reservations on ref contention or changed authorization', async () => {
  const session = transaction()
  mocks.refUpdate.mockRejectedValueOnce(
    Object.assign(new Error('duplicate fixture key'), { code: 11000 })
  )
  assert.equal(
    await admitMixedOperation(attempt, scope, authority().editor),
    null
  )
  expect(session.abortTransaction).toHaveBeenCalledOnce()
  expect(session.commitTransaction).not.toHaveBeenCalled()

  const auth = authority().editor
  auth.reauthorize
    .mockResolvedValueOnce(scope)
    .mockResolvedValueOnce({ ...scope, installationId: 72 })
  await assert.rejects(admitMixedOperation(attempt, scope, auth), /changed/i)
  expect(session.commitTransaction).not.toHaveBeenCalled()
})

it('refuses overlapping intent and verifies exact lease ownership before using a transaction', async () => {
  const auth = authority().editor
  await assert.rejects(
    admitMixedOperation(
      {
        ...attempt,
        plan: { ...plan, incoming: [{ ...incoming, docId: out.docId }] },
      },
      scope,
      auth
    ),
    /invalid/i
  )
  auth.owner.assertHeldFor.mockResolvedValueOnce(-1)
  await assert.rejects(admitMixedOperation(attempt, scope, auth), /changed/i)
  expect(mocks.startSession).not.toHaveBeenCalled()
})

it('requires the exact prepared remote-parent commit, complete trees and document-version proof', async () => {
  const auth = authority().editor
  const intent = await admitMixedOperation(attempt, scope, auth)
  assert(intent)
  mocks.projectUpdate.mockClear()
  expect(
    await sealMixedCommit(
      intent,
      { ...commit, parentCommit: plan.checkpoint.baseCommit },
      auth
    )
  ).toBe(false)
  expect(
    await verifyMixedOutcome(
      intent,
      commit,
      { ...verified, remoteHead: plan.checkpoint.remoteCommit },
      auth
    )
  ).toBe(false)
  expect(
    await verifyMixedOutcome(
      intent,
      commit,
      { ...verified, historyDigest: plan.localContentDigest },
      auth
    )
  ).toBe(false)
  expect(
    await verifyMixedOutcome(
      intent,
      commit,
      { ...verified, documents: verified.documents.slice(1) },
      auth
    )
  ).toBe(false)
  expect(
    await verifyMixedOutcome(
      intent,
      commit,
      {
        ...verified,
        documents: [
          verified.documents[0],
          { ...verified.documents[1], version: 5 },
        ],
      },
      auth
    )
  ).toBe(false)
  expect(mocks.projectUpdate).not.toHaveBeenCalled()
  expect(await sealMixedCommit(intent, commit, auth)).toBe(true)
  expect(await verifyMixedOutcome(intent, commit, verified, auth)).toBe(true)
  expect(mocks.projectUpdate.mock.calls[1][0]).toEqual(
    expect.objectContaining({
      'pendingPull.mixed.commit': commit.commit,
      'pendingPull.mixed.verified': { $exists: false },
    })
  )
})

it('requires the original owner and settles both reservations only on matching proof', async () => {
  const { editor, owner } = authority()
  const intent = await admitMixedOperation(attempt, scope, editor)
  assert(intent)
  const session = transaction()
  mocks.projectUpdate.mockClear()
  expect(
    await settleMixedOperation(
      intent,
      commit,
      verified,
      {
        ...owner,
        binding: { ...owner.binding, ownerId: 'f'.repeat(24) },
      },
      publicationId,
      Number.MAX_SAFE_INTEGER
    )
  ).toBe(false)
  const wrongRole = /** @type {typeof owner} */ (
    /** @type {unknown} */ (editor)
  )
  expect(
    await settleMixedOperation(
      intent,
      commit,
      verified,
      wrongRole,
      publicationId,
      Number.MAX_SAFE_INTEGER
    )
  ).toBe(false)
  expect(mocks.projectUpdate).not.toHaveBeenCalled()
  expect(
    await settleMixedOperation(
      intent,
      commit,
      verified,
      owner,
      publicationId,
      Number.MAX_SAFE_INTEGER
    )
  ).toBe(true)
  expect(mocks.projectUpdate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      'pendingPull.attemptId': uuid,
      'pendingPull.mixed.refDispatch': publicationId,
      $or: expect.arrayContaining([
        expect.objectContaining({
          'pendingPull.mixed.verified': expect.objectContaining({
            historyVersion: 9,
          }),
        }),
      ]),
    }),
    {
      $set: {
        lastSyncCommit: commit.commit,
        lastSyncVersion: 9,
        lastSettledMixedAttemptId: uuid,
      },
      $unset: { pendingPull: '' },
    },
    expect.objectContaining({ session })
  )
  expect(mocks.refUpdate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      'pending.mixedIntentDigest': expect.any(String),
    }),
    expect.objectContaining({ $unset: { pending: '', pendingSince: '' } }),
    expect.objectContaining({ session })
  )
  expect(session.commitTransaction).toHaveBeenCalledOnce()
})

it('retains both sides when either exact final CAS fails or transaction acknowledgement is uncertain', async () => {
  const { editor, owner } = authority()
  const intent = await admitMixedOperation(attempt, scope, editor)
  assert(intent)
  const session = transaction()
  mocks.refUpdate.mockResolvedValueOnce({ ...written, modifiedCount: 0 })
  expect(
    await settleMixedOperation(
      intent,
      commit,
      verified,
      owner,
      publicationId,
      Number.MAX_SAFE_INTEGER
    )
  ).toBe(false)
  expect(session.abortTransaction).toHaveBeenCalledOnce()
  expect(session.commitTransaction).not.toHaveBeenCalled()

  session.commitTransaction.mockRejectedValueOnce(
    new Error('UnknownTransactionCommitResult')
  )
  await assert.rejects(
    settleMixedOperation(
      intent,
      commit,
      verified,
      owner,
      publicationId,
      Number.MAX_SAFE_INTEGER
    ),
    /UnknownTransactionCommitResult/
  )
  expect(session.commitTransaction).toHaveBeenCalledOnce()
})

function majorityExists() {
  const query = { read: vi.fn(), readConcern: vi.fn(), maxTimeMS: vi.fn() }
  query.read.mockReturnValue(query)
  query.readConcern.mockReturnValue(query)
  query.maxTimeMS.mockResolvedValue({ _id: 'synthetic' })
  return query
}

it('fences each verified hold on both majority records and exact phase', async () => {
  const auth = authority().editor
  const intent = await admitMixedOperation(attempt, scope, auth)
  assert(intent)
  const project = majorityExists()
  const ref = majorityExists()
  mocks.projectExists.mockReturnValue(project)
  mocks.refExists.mockReturnValue(ref)
  expect(await matchesMixedJournal(intent, undefined, auth)).toBe(true)
  expect(mocks.projectExists.mock.calls[0][0]).toMatchObject({
    'pendingPull.mixed.commit': { $exists: false },
  })
  expect(await matchesMixedJournal(intent, commit, auth)).toBe(true)
  expect(mocks.projectExists.mock.calls[1][0]).toMatchObject({
    'pendingPull.mixed.commit': commit.commit,
    'pendingPull.mixed.verified': { $exists: false },
  })
  for (const query of [project, ref]) {
    expect(query.read).toHaveBeenCalledWith('primary')
    expect(query.readConcern).toHaveBeenCalledWith('majority')
  }
  ref.maxTimeMS.mockResolvedValueOnce(null)
  expect(await matchesMixedJournal(intent, commit, auth)).toBe(false)
})

it('accepts a commit-free reservation only with the mixed discriminator in the real schema', async () => {
  const { GitHubSyncRefUpdateLedgers: Model } =
    /** @type {typeof import('../../app/models/githubSyncProjectStates.mjs')} */ (
      await vi.importActual('../../app/models/githubSyncProjectStates.mjs')
    )
  const intent = await admitMixedOperation(attempt, scope, authority().editor)
  assert(intent)
  const [filter, update] = mocks.refUpdate.mock.calls[0]
  const pending = update.$set.pending
  const { mixedIntentDigest, ...withoutMarker } = pending
  expect(
    new Model({
      _id: filter._id,
      repoId: filter.repoId,
      ref: filter.ref,
      pending,
    }).validateSync()
  ).toBeUndefined()
  expect(
    new Model({
      _id: filter._id,
      repoId: filter.repoId,
      ref: filter.ref,
      pending: withoutMarker,
    }).validateSync()?.errors['pending.intendedHead']
  ).toBeDefined()
})

it('legacy unlink keeps a project link with unresolved mixed work', async () => {
  const intent = await admitMixedOperation(attempt, scope, authority().editor)
  assert(intent)
  const pending = mocks.projectUpdate.mock.calls[0][1].$set.pendingPull
  mocks.projectDelete.mockResolvedValue({ deletedCount: 0 })
  mocks.projectFind.mockReturnValue({
    read: () => ({ lean: async () => ({ pendingPull: pending }) }),
  })
  await assert.rejects(
    SyncStateManager.removeProjectState(ids.projectId),
    /needs review/
  )
  expect(mocks.projectDelete).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      projectId: ids.projectId,
      pendingPull: { $exists: false },
    }),
    expect.anything()
  )
})

const liveBefore = {
  path: incoming.path,
  docId: incoming.docId,
  version: incoming.version,
  blobSha: incoming.localSha,
}

it('claims the exact incoming document once under the sealed journal', async () => {
  const auth = authority().editor
  const intent = await admitMixedOperation(attempt, scope, auth)
  assert(intent)
  mocks.projectExists.mockReturnValue(majorityExists())
  mocks.refExists.mockReturnValue(majorityExists())
  mocks.projectUpdate.mockClear()
  const ticket = await claimMixedDocumentDispatch(
    intent,
    commit,
    liveBefore,
    auth
  )
  expect(ticket).toEqual({
    ticketId: expect.any(String),
    path: incoming.path,
    docId: incoming.docId,
    expectedVersion: incoming.version,
    expectedBlobSha: incoming.localSha,
    intendedBlobSha: incoming.resultSha,
  })
  expect(mocks.projectUpdate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      'pendingPull.attemptId': uuid,
      'pendingPull.mixed.commit': commit.commit,
      'pendingPull.mixed.verified': { $exists: false },
      'pendingPull.mixed.documentDispatches.doc0': { $exists: false },
    }),
    {
      $set: {
        'pendingPull.mixed.documentDispatches.doc0': {
          ticketId: ticket?.ticketId,
          claimedAt: expect.any(Date),
        },
      },
    },
    expect.objectContaining({ writeConcern: { w: 'majority' } })
  )
  expect(auth.owner.assertHeldFor).toHaveBeenLastCalledWith(30_250)
  mocks.projectUpdate.mockResolvedValueOnce({ ...written, modifiedCount: 0 })
  expect(
    await claimMixedDocumentDispatch(intent, commit, liveBefore, auth)
  ).toBeNull()
})

it('blocks stale live document evidence, an outgoing path, and a missing reservation', async () => {
  const auth = authority().editor
  const intent = await admitMixedOperation(attempt, scope, auth)
  assert(intent)
  mocks.projectExists.mockReturnValue(majorityExists())
  mocks.refExists.mockReturnValue(majorityExists())
  mocks.projectUpdate.mockClear()
  for (const evidence of [
    { ...liveBefore, blobSha: incoming.resultSha },
    { ...liveBefore, docId: out.docId },
    { ...liveBefore, version: incoming.version + 1 },
    {
      path: out.path,
      docId: out.docId,
      version: out.version,
      blobSha: out.localSha,
    },
  ]) {
    expect(
      await claimMixedDocumentDispatch(intent, commit, evidence, auth)
    ).toBeNull()
  }
  expect(mocks.projectExists).not.toHaveBeenCalled()
  const ref = majorityExists()
  ref.maxTimeMS.mockResolvedValueOnce(null)
  mocks.refExists.mockReturnValue(ref)
  expect(
    await claimMixedDocumentDispatch(intent, commit, liveBefore, auth)
  ).toBeNull()
  expect(mocks.projectUpdate).not.toHaveBeenCalled()
})

it('never releases or returns a dispatch ticket after uncertain persistence or a lost write lease', async () => {
  const auth = authority().editor
  const intent = await admitMixedOperation(attempt, scope, auth)
  assert(intent)
  mocks.projectExists.mockReturnValue(majorityExists())
  mocks.refExists.mockReturnValue(majorityExists())
  mocks.projectUpdate.mockClear()
  mocks.projectUpdate.mockRejectedValueOnce(
    new Error('uncertain fixture write')
  )
  await assert.rejects(
    claimMixedDocumentDispatch(intent, commit, liveBefore, auth),
    /uncertain fixture write/
  )
  mocks.projectUpdate.mockResolvedValueOnce({ ...written, modifiedCount: 0 })
  expect(
    await claimMixedDocumentDispatch(intent, commit, liveBefore, auth)
  ).toBeNull()
  auth.owner.assertHeldFor
    .mockResolvedValueOnce(Infinity)
    .mockResolvedValueOnce(-1)
  const writesBeforeLoss = mocks.projectUpdate.mock.calls.length
  await assert.rejects(
    claimMixedDocumentDispatch(intent, commit, liveBefore, auth),
    /authority changed/
  )
  expect(mocks.projectUpdate).toHaveBeenCalledTimes(writesBeforeLoss + 1)
  expect(
    mocks.projectUpdate.mock.calls.every(
      ([, update]) => !Object.hasOwn(update, '$unset')
    )
  ).toBe(true)
})

it('keeps the exact ordinal ticket CAS after real Mongoose query casting', async () => {
  const { GitHubSyncProjectStates: Model } =
    /** @type {typeof import('../../app/models/githubSyncProjectStates.mjs')} */ (
      await vi.importActual('../../app/models/githubSyncProjectStates.mjs')
    )
  const auth = authority().editor
  const intent = await admitMixedOperation(attempt, scope, auth)
  assert(intent)
  mocks.projectExists.mockReturnValue(majorityExists())
  mocks.refExists.mockReturnValue(majorityExists())
  const ticket = await claimMixedDocumentDispatch(
    intent,
    commit,
    liveBefore,
    auth
  )
  assert(ticket)
  const [filter, update, options] = mocks.projectUpdate.mock.calls.at(-1) ?? []
  const driver = vi
    .spyOn(Model.collection, 'updateOne')
    .mockResolvedValue({ ...written, matchedCount: 1, upsertedId: null })
  try {
    await Model.updateOne(filter, update, options)
    expect(driver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        'pendingPull.mixed.documentDispatches.doc0': { $exists: false },
      }),
      {
        $set: {
          'pendingPull.mixed.documentDispatches.doc0': expect.objectContaining({
            ticketId: ticket.ticketId,
            claimedAt: expect.any(Date),
          }),
        },
      },
      expect.objectContaining({ writeConcern: { w: 'majority' } })
    )
  } finally {
    driver.mockRestore()
  }
})

it('seals only the matching ticket and exact intended document and History revisions', async () => {
  const auth = authority().editor
  const intent = await admitMixedOperation(attempt, scope, auth)
  assert(intent)
  mocks.projectExists.mockReturnValue(majorityExists())
  mocks.refExists.mockReturnValue(majorityExists())
  mocks.projectUpdate.mockClear()
  const proof = {
    path: incoming.path,
    docId: incoming.docId,
    version: incoming.version + 1,
    blobSha: incoming.resultSha,
    ticketId: uuid,
    historyVersion: plan.checkpoint.currentVersion + 1,
    historyDigest: plan.resultContentDigest,
  }
  for (const value of [
    { ...proof, historyVersion: proof.historyVersion + 1 },
    { ...proof, version: proof.version + 1 },
    { ...proof, blobSha: incoming.localSha },
    { ...proof, historyDigest: plan.localContentDigest },
  ])
    expect(
      await confirmMixedDocumentDispatch(intent, commit, value, auth)
    ).toBe(false)
  expect(mocks.projectUpdate).not.toHaveBeenCalled()
  expect(await confirmMixedDocumentDispatch(intent, commit, proof, auth)).toBe(
    true
  )
  expect(mocks.projectUpdate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      'pendingPull.mixed.documentDispatches.doc0.ticketId': uuid,
      'pendingPull.mixed.documentDispatches.doc0.verified': { $exists: false },
      'pendingPull.mixed.commit': commit.commit,
    }),
    { $set: { 'pendingPull.mixed.documentDispatches.doc0.verified': proof } },
    expect.objectContaining({ writeConcern: { w: 'majority' } })
  )
})

it('requires the durable previous receipt before the next ordinal ticket CAS', async () => {
  const auth = authority().editor
  const later = { ...incoming, path: 'zed.tex', docId: '7'.repeat(24) }
  const intent = await admitMixedOperation(
    { ...attempt, plan: { ...plan, incoming: [incoming, later] } },
    scope,
    auth
  )
  assert(intent)
  mocks.projectExists.mockReturnValue(majorityExists())
  mocks.refExists.mockReturnValue(majorityExists())
  mocks.projectUpdate.mockResolvedValueOnce({ ...written, modifiedCount: 0 })
  expect(
    await claimMixedDocumentDispatch(
      intent,
      commit,
      {
        path: later.path,
        docId: later.docId,
        version: later.version,
        blobSha: later.localSha,
      },
      auth
    )
  ).toBeNull()
  expect(mocks.projectUpdate.mock.calls.at(-1)?.[0]).toMatchObject({
    'pendingPull.mixed.documentDispatches.doc0.verified.historyVersion':
      plan.checkpoint.currentVersion + 1,
    'pendingPull.mixed.documentDispatches.doc1': { $exists: false },
  })
})

const publicationId = '2b4d682a-dcc0-4a0b-a911-bc3e7ec85da1'
const publication = {
  attemptId: publicationId,
  projectId: ids.projectId,
  editorId: ids.editorId,
  linkId: ids.linkId,
  expectedRevision: ids.expectedRevision,
  repoId: scope.repoId,
  ref: `refs/heads/${scope.defaultBranchName}`,
  repoFullName: scope.repoFullName,
  expectedHead: plan.checkpoint.remoteCommit,
  intendedHead: commit.commit,
  expectedVersion: plan.checkpoint.baseVersion,
  intendedVersion: verified.historyVersion,
}
const local = {
  historyVersion: verified.historyVersion,
  historyDigest: verified.historyDigest,
  documents: verified.documents,
}

it('arms the exact expected/tip ref and verified local prefix once in one transaction', async () => {
  const auth = authority().editor
  const intent = await admitMixedOperation(attempt, scope, auth)
  assert(intent)
  const session = transaction()
  mocks.projectUpdate.mockClear()
  expect(
    await claimMixedRefDispatch(intent, commit, local, auth, {
      ...publication,
      ref: 'refs/heads/other',
    })
  ).toBe(false)
  expect(mocks.projectUpdate).not.toHaveBeenCalled()
  expect(
    await claimMixedRefDispatch(intent, commit, local, auth, publication)
  ).toBe(true)
  expect(mocks.projectUpdate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      'pendingPull.mixed.refDispatch': { $exists: false },
      'pendingPull.mixed.documentDispatches.doc0.verified.historyDigest':
        local.historyDigest,
    }),
    { $set: { 'pendingPull.mixed.refDispatch': publicationId } },
    expect.objectContaining({ session })
  )
  expect(mocks.refUpdate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      'pending.intendedHead': { $exists: false },
      'pending.mixedDispatchId': { $exists: false },
    }),
    {
      $set: {
        'pending.intendedHead': commit.commit,
        'pending.mixedDispatchId': publicationId,
      },
    },
    expect.objectContaining({ session })
  )
  mocks.projectUpdate.mockResolvedValueOnce({ ...written, modifiedCount: 0 })
  expect(
    await claimMixedRefDispatch(intent, commit, local, auth, publication)
  ).toBe(false)
  expect(session.commitTransaction).toHaveBeenCalledOnce()
})

it('settles the original editor only against both matching service records and a fresh observation', async () => {
  const { editor } = authority()
  const intent = await admitMixedOperation(attempt, scope, editor)
  assert(intent)
  const session = transaction()
  mocks.projectUpdate.mockClear()
  await assert.rejects(
    finishMixedOperationUnderLease(
      intent,
      commit,
      verified,
      editor,
      publicationId,
      -1
    ),
    /proof expired/
  )
  expect(mocks.projectUpdate).not.toHaveBeenCalled()
  expect(
    await finishMixedOperationUnderLease(
      intent,
      commit,
      verified,
      editor,
      publicationId,
      Number.MAX_SAFE_INTEGER
    )
  ).toBe(true)
  expect(mocks.projectUpdate.mock.calls[0][0]).toMatchObject({
    'pendingPull.mixed.refDispatch': publicationId,
    'pendingPull.mixed.verified': verified,
  })
  expect(mocks.refUpdate.mock.calls.at(-1)?.[0]).toMatchObject({
    'pending.intendedHead': commit.commit,
    'pending.mixedDispatchId': publicationId,
  })
  expect(session.commitTransaction).toHaveBeenCalledOnce()
})

it('loads the exact armed intent with both original owner epochs and rejects a different owner', async () => {
  const { editor, owner } = authority()
  const intent = await admitMixedOperation(attempt, scope, editor)
  assert(intent)
  const stored = mocks.projectUpdate.mock.calls[0][1].$set.pendingPull.mixed
  const project = majorityExists()
  const ref = majorityExists()
  const lean = vi.fn(async () => ({
    pendingPull: {
      mixed: { ...stored, commit: commit.commit, refDispatch: publicationId },
    },
  }))
  const find = majorityExists()
  find.maxTimeMS.mockReturnValue({ lean })
  mocks.projectFind.mockReturnValue(find)
  mocks.projectExists.mockReturnValue(project)
  mocks.refExists.mockReturnValue(ref)
  expect(await loadOwnerMixedPublication(uuid, owner)).toEqual({
    intent,
    gitProof: commit,
    publicationId,
  })
  expect(find.readConcern).toHaveBeenCalledWith('majority')
  expect(mocks.projectExists).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      'delegation.ownerId': ids.ownerId,
      'delegation.ownershipRevision': null,
      'delegation.connectionGeneration': grant.connectionGeneration,
      'pendingPull.mixed.refDispatch': publicationId,
    })
  )
  expect(mocks.refExists).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      'pending.intendedHead': commit.commit,
      'pending.mixedDispatchId': publicationId,
    })
  )
  expect(
    await loadOwnerMixedPublication(uuid, {
      ...owner,
      binding: { ...owner.binding, ownerId: 'f'.repeat(24) },
    })
  ).toBeNull()
  project.maxTimeMS.mockResolvedValueOnce(null)
  expect(await loadOwnerMixedPublication(uuid, owner)).toBeNull()
})

it('settles a published owner recovery with absent or exact verification, retaining the receipt predicates', async () => {
  const { editor, owner } = authority()
  const intent = await admitMixedOperation(attempt, scope, editor)
  assert(intent)
  transaction()
  mocks.projectUpdate.mockClear()
  expect(
    await settleMixedOperation(
      intent,
      commit,
      verified,
      owner,
      publicationId,
      Number.MAX_SAFE_INTEGER
    )
  ).toBe(true)
  expect(mocks.projectUpdate.mock.calls[0][0]).toMatchObject({
    'pendingPull.mixed.refDispatch': publicationId,
    'pendingPull.mixed.documentDispatches.doc0.verified.historyDigest':
      verified.historyDigest,
    $or: [
      { 'pendingPull.mixed.verified': verified },
      { 'pendingPull.mixed.verified': { $exists: false } },
    ],
  })
  expect(mocks.refUpdate.mock.calls.at(-1)?.[0]).toMatchObject({
    'pending.intendedHead': commit.commit,
    'pending.mixedDispatchId': publicationId,
  })
})

const regrantedRevision = '968a4f44-7a42-4c1e-b33a-fa0cc776c79e'

it.each(['revoked', 'regranted'])(
  'settles only the original exact operation while preserving %s grant fields',
  async mode => {
    const { editor, owner } = authority()
    const intent = await admitMixedOperation(attempt, scope, editor)
    assert(intent)
    const approved = {
      ...currentLink,
      delegationRevision: regrantedRevision,
      delegation:
        mode === 'revoked'
          ? undefined
          : { ...currentLink.delegation, editorIds: ['8'.repeat(24)] },
    }
    owner.reauthorize.mockResolvedValue(
      /** @type {Awaited<ReturnType<typeof owner.reauthorize>>} */ (
        /** @type {unknown} */ ({ ...currentOwner, link: approved })
      )
    )
    const recoveryOwner = {
      ...owner,
      binding: { ...owner.binding, expectedRevision: regrantedRevision },
    }
    const session = transaction()
    mocks.projectUpdate.mockClear()
    expect(
      await settleMixedOperation(
        intent,
        commit,
        verified,
        recoveryOwner,
        publicationId,
        Number.MAX_SAFE_INTEGER
      )
    ).toBe(true)
    const [filter, update] = mocks.projectUpdate.mock.calls[0]
    expect(filter).toMatchObject({
      delegationRevision: regrantedRevision,
      'pendingPull.attemptId': uuid,
      'pendingPull.mixed.refDispatch': publicationId,
      'pendingPull.mixed.intentDigest': expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    if (mode === 'revoked')
      expect(filter.delegation).toEqual({ $exists: false })
    else expect(filter['delegation.installationId']).toBe(scope.installationId)
    expect(update).toEqual({
      $set: {
        lastSyncCommit: commit.commit,
        lastSyncVersion: verified.historyVersion,
        lastSettledMixedAttemptId: uuid,
      },
      $unset: { pendingPull: '' },
    })
    expect(mocks.refUpdate.mock.calls.at(-1)?.[0]).toMatchObject({
      'pending.expectedRevision': ids.expectedRevision,
      'pending.mixedDispatchId': publicationId,
    })
    expect(session.commitTransaction).toHaveBeenCalledOnce()
    expect(
      await matchesMixedPublication(intent, commit, publicationId, {
        ...editor,
        binding: { ...editor.binding, expectedRevision: regrantedRevision },
      })
    ).toBe(false)
  }
)

it.each(['ownership', 'credential', 'link', 'installation', 'repository'])(
  'keeps regranted work pending when the %s identity changed',
  async identity => {
    const { editor, owner } = authority()
    const intent = await admitMixedOperation(attempt, scope, editor)
    assert(intent)
    const link = {
      ...currentLink,
      delegationRevision: regrantedRevision,
      delegation: { ...currentLink.delegation },
    }
    const active = { ...currentOwner, link }
    if (identity === 'ownership')
      Object.assign(active, { ownershipRevision: regrantedRevision })
    if (identity === 'credential')
      active.connectionGeneration = regrantedRevision
    if (identity === 'link') link._id = '8'.repeat(24)
    if (identity === 'project') link.projectId = '8'.repeat(24)
    if (identity === 'installation') link.delegation.installationId++
    if (identity === 'repository') link.defaultBranchName = 'other'
    owner.reauthorize.mockResolvedValue(
      /** @type {Awaited<ReturnType<typeof owner.reauthorize>>} */ (
        /** @type {unknown} */ (active)
      )
    )
    mocks.projectUpdate.mockClear()
    await assert.rejects(
      settleMixedOperation(
        intent,
        commit,
        verified,
        {
          ...owner,
          binding: { ...owner.binding, expectedRevision: regrantedRevision },
        },
        publicationId,
        Number.MAX_SAFE_INTEGER
      ),
      /authority changed/
    )
    expect(mocks.projectUpdate).not.toHaveBeenCalled()
  }
)

it('aborts both settlement records if the original credential epoch changes before transaction commit', async () => {
  const { editor, owner } = authority()
  const intent = await admitMixedOperation(attempt, scope, editor)
  assert(intent)
  const active = {
    ...currentOwner,
    link: {
      ...currentLink,
      delegationRevision: regrantedRevision,
      delegation: undefined,
    },
  }
  const observed =
    /** @type {Awaited<ReturnType<typeof owner.reauthorize>>} */ (
      /** @type {unknown} */ (active)
    )
  owner.reauthorize.mockResolvedValueOnce(observed).mockResolvedValueOnce({
    ...observed,
    connectionGeneration: regrantedRevision,
  })
  const session = transaction()
  await assert.rejects(
    settleMixedOperation(
      intent,
      commit,
      verified,
      {
        ...owner,
        binding: { ...owner.binding, expectedRevision: regrantedRevision },
      },
      publicationId,
      Number.MAX_SAFE_INTEGER
    ),
    /authority changed/
  )
  expect(session.commitTransaction).not.toHaveBeenCalled()
  expect(session.abortTransaction).toHaveBeenCalledOnce()
})
