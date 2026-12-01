// @ts-check
import assert from 'node:assert/strict'
import { Types } from 'mongoose'
import { beforeEach, expect, it, vi } from 'vitest'

import SyncStateManager from '../../app/src/SyncStateManager.mjs'
import { updateDelegatedRefWithLedger } from '../../app/src/GitHubDelegatedRefLedger.mjs'

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  projectUpdate: vi.fn(),
  projectExists: vi.fn(),
  projectReadSession: vi.fn(),
  projectReadTimeout: vi.fn(),
  startSession: vi.fn(),
  find: vi.fn(),
  findPersonal: vi.fn(),
  exists: vi.fn(),
  primary: vi.fn(),
  concern: vi.fn(),
  lean: vi.fn(),
  guarded: vi.fn(),
}))
vi.mock('../../../../app/src/infrastructure/Mongoose.mjs', () =>
  vi.importActual('mongoose')
)
vi.mock('../../app/models/githubSyncProjectStates.mjs', () => ({
  GitHubSyncExportClaims: {},
  GitHubSyncProjectStates: {
    updateOne: mocks.projectUpdate,
    exists: mocks.projectExists,
    startSession: mocks.startSession,
  },
  GitHubSyncRefUpdateLedgers: {
    updateOne: mocks.update,
    findOne: mocks.find,
    find: mocks.findPersonal,
    exists: mocks.exists,
  },
}))
vi.mock('../../app/src/GitHubDelegatedRefUpdate.mjs', () => ({
  updateDelegatedRef: mocks.guarded,
}))

const request = {
  projectId: 'a'.repeat(24),
  editorId: 'b'.repeat(24),
  linkId: 'c'.repeat(24),
  expectedRevision: '0ea8cd7e-3ede-45c7-907a-87fa598d07d5',
  expectedHead: '1'.repeat(40),
  intendedHead: '2'.repeat(40),
}
const first = {
  ...request,
  attemptId: '3aec54b7-9acb-4d4d-a692-d2f133742792',
  repoId: 42,
  ref: 'refs/heads/release/Main',
}
const second = {
  ...first,
  projectId: 'd'.repeat(24),
  linkId: 'e'.repeat(24),
  attemptId: 'c7a26045-dc2d-416e-b892-61e8f084ff79',
}
const owner = 'f'.repeat(24)
const replacementRevision = 'c5a2c500-5ee6-422c-8e4d-47ef61eb32b8'
const recoveryAuthority = {
  ownerId: owner,
  ownershipRevision: null,
  connectionGeneration: '41d95b24-f0b5-495f-9d78-6ebc09b6a78b',
  installationId: 45,
}
const outgoing = {
  ...first,
  repoFullName: 'test/synthetic',
  expectedVersion: 4,
  intendedVersion: 7,
  recoveryAuthority,
}
const app = { verifyRepositoryInstallation: vi.fn(), mintToken: vi.fn() }
const personalBinding = {
  repoId: first.repoId,
  repoFullName: outgoing.repoFullName,
  defaultBranchName: 'release/Main',
}
const appendIntent = {
  ...personalBinding,
  projectId: first.projectId,
  linkId: first.linkId,
  attemptId: first.attemptId,
  ownerId: owner,
  ownershipRevision: null,
  actorId: owner,
  connectionGeneration: recoveryAuthority.connectionGeneration,
  repositoryNodeId: 'R_synthetic',
  refNodeId: 'REF_synthetic',
  expectedHead: first.expectedHead,
  expectedVersion: 4,
  intendedVersion: 7,
  expectedTreeOid: '3'.repeat(40),
  snapshotDigest: 'a'.repeat(64),
}

function transaction() {
  const session = {
    startTransaction: vi.fn(),
    commitTransaction: vi.fn().mockResolvedValue(undefined),
    abortTransaction: vi.fn().mockResolvedValue(undefined),
    endSession: vi.fn().mockResolvedValue(undefined),
    inTransaction: vi.fn().mockReturnValue(true),
  }
  session.commitTransaction.mockImplementation(async () => {
    session.inTransaction.mockReturnValue(false)
  })
  mocks.startSession.mockResolvedValueOnce(session)
  mocks.projectUpdate.mockResolvedValueOnce({
    acknowledged: true,
    modifiedCount: 1,
  })
  return session
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.update.mockResolvedValue({
    acknowledged: true,
    upsertedCount: 0,
    modifiedCount: 1,
  })
  mocks.find.mockReturnValue({ read: mocks.primary })
  mocks.primary.mockReturnValue({ readConcern: mocks.concern })
  mocks.concern.mockReturnValue({ lean: mocks.lean })
  mocks.lean.mockResolvedValue(null)
  mocks.projectExists.mockReturnValue({ session: mocks.projectReadSession })
  mocks.projectReadSession.mockReturnValue({
    maxTimeMS: mocks.projectReadTimeout,
  })
  mocks.projectReadTimeout.mockResolvedValue({ _id: appendIntent.linkId })
})

it('claims one slot per exact numeric repository and full ref across projects', async () => {
  await SyncStateManager.claimRefUpdate(first)
  mocks.update.mockRejectedValueOnce(
    Object.assign(new Error('synthetic private duplicate record'), {
      code: 11000,
    })
  )
  await assert.rejects(
    SyncStateManager.claimRefUpdate(second),
    /pending or already recorded/
  )
  const [firstMatch, firstUpdate, options] = mocks.update.mock.calls[0]
  const [secondMatch] = mocks.update.mock.calls[1]
  expect(firstMatch._id).toBe(secondMatch._id)
  expect(firstMatch).toMatchObject({
    repoId: 42,
    ref: first.ref,
    pending: { $exists: false },
    personal: { $exists: false },
    'lastOutcome.intent.attemptId': { $ne: first.attemptId },
  })
  expect(firstUpdate.$set).toMatchObject({
    pending: first,
    pendingSince: expect.any(Date),
  })
  expect(options).toMatchObject({
    upsert: true,
    writeConcern: { w: 'majority' },
    runValidators: true,
  })

  await SyncStateManager.claimRefUpdate({
    ...first,
    ref: 'refs/heads/release/main',
  })
  await SyncStateManager.claimRefUpdate({ ...first, repoId: first.repoId + 1 })
  expect(
    new Set([
      firstMatch._id,
      mocks.update.mock.calls[2][0]._id,
      mocks.update.mock.calls[3][0]._id,
    ]).size
  ).toBe(3)
})

it('reserves and releases both personal-sync records in a majority transaction', async () => {
  const claimed = transaction()
  expect(
    await SyncStateManager.claimPersonalMerge(
      first.projectId,
      new Types.ObjectId(first.linkId),
      first.attemptId,
      personalBinding
    )
  ).toBe(true)
  expect(mocks.projectUpdate.mock.calls[0][0]).toMatchObject({
    repoFullName: personalBinding.repoFullName,
    defaultBranchName: personalBinding.defaultBranchName,
    repoId: { $exists: false },
  })
  expect(mocks.projectUpdate.mock.calls[0][2].session).toBe(claimed)
  const [match, update, options] = mocks.update.mock.calls[0]
  expect(match).toMatchObject({
    repoId: first.repoId,
    ref: first.ref,
    pending: { $exists: false },
    personal: { $exists: false },
  })
  const personal = {
    projectId: first.projectId,
    linkId: first.linkId,
    attemptId: first.attemptId,
  }
  expect(update.$set.personal).toEqual(personal)
  expect(options.session).toBe(claimed)
  expect(claimed.startTransaction).toHaveBeenCalledWith(
    expect.objectContaining({ writeConcern: { w: 'majority' } })
  )
  expect(claimed.commitTransaction).toHaveBeenCalledOnce()

  const released = transaction()
  expect(
    await SyncStateManager.releasePersonalMerge(
      first.projectId,
      new Types.ObjectId(first.linkId),
      first.attemptId,
      personalBinding
    )
  ).toBe(true)
  const [releaseMatch, releaseUpdate, releaseOptions] =
    mocks.update.mock.calls[1]
  expect(releaseMatch['personal.attemptId']).toBe(first.attemptId)
  expect(releaseMatch['personal.projectId']).toBe(first.projectId)
  expect(releaseMatch['personal.linkId']).toBe(first.linkId)
  expect(releaseMatch['personal.append']).toEqual({ $exists: false })
  expect(releaseUpdate).toEqual({ $unset: { personal: '' } })
  expect(releaseOptions.session).toBe(released)
  expect(released.commitTransaction).toHaveBeenCalledOnce()
})

it('records the exact owned append and advances it through a single dispatch and verified commit', async () => {
  const prepared = transaction()
  const authorize = vi.fn().mockResolvedValue(true)
  expect(
    await SyncStateManager.preparePersonalAppend(appendIntent, authorize)
  ).toBe(true)
  expect(mocks.projectExists).toHaveBeenCalledWith(
    expect.objectContaining({
      _id: new Types.ObjectId(appendIntent.linkId),
      projectId: appendIntent.projectId,
      repoId: { $exists: false },
      repoFullName: appendIntent.repoFullName,
      defaultBranchName: appendIntent.defaultBranchName,
      personalMergeId: appendIntent.attemptId,
      lastSyncCommit: appendIntent.expectedHead,
      lastSyncVersion: appendIntent.expectedVersion,
      mergeStatus: 'clean',
      pendingPull: { $exists: false },
    })
  )
  expect(mocks.projectReadSession).toHaveBeenCalledWith(prepared)
  const [admission, seal, options] = mocks.update.mock.calls[0]
  expect(admission).toMatchObject({
    repoId: appendIntent.repoId,
    ref: first.ref,
    pending: { $exists: false },
    'personal.projectId': appendIntent.projectId,
    'personal.linkId': appendIntent.linkId,
    'personal.attemptId': appendIntent.attemptId,
    'personal.append': { $exists: false },
  })
  const saved = seal.$set['personal.append']
  expect(saved).toMatchObject({
    phase: 'prepared',
    intentDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    repositoryNodeId: appendIntent.repositoryNodeId,
    refNodeId: appendIntent.refNodeId,
    ownerId: owner,
    ownershipRevision: null,
    actorId: owner,
    connectionGeneration: appendIntent.connectionGeneration,
    expectedHead: appendIntent.expectedHead,
    intendedVersion: appendIntent.intendedVersion,
    expectedTreeOid: appendIntent.expectedTreeOid,
    snapshotDigest: appendIntent.snapshotDigest,
  })
  expect(options.session).toBe(prepared)
  expect(authorize).toHaveBeenCalledTimes(2)

  transaction()
  expect(
    await SyncStateManager.beginPersonalAppend(appendIntent, authorize)
  ).toBe(true)
  expect(mocks.update.mock.calls[1][0]).toMatchObject({
    'personal.append.intentDigest': saved.intentDigest,
    'personal.append.phase': 'prepared',
  })
  expect(mocks.update.mock.calls[1][1]).toEqual({
    $set: { 'personal.append.phase': 'dispatching' },
  })

  transaction()
  expect(
    await SyncStateManager.verifyPersonalAppend(
      appendIntent,
      first.intendedHead,
      authorize
    )
  ).toBe(true)
  expect(mocks.update.mock.calls[2][0]).toMatchObject({
    'personal.append.intentDigest': saved.intentDigest,
    'personal.append.phase': 'dispatching',
  })
  expect(mocks.update.mock.calls[2][1]).toEqual({
    $set: {
      'personal.append.phase': 'verified',
      'personal.append.commitOid': first.intendedHead,
    },
  })
})

it('does not write an append for lost authority or a replaced project link', async () => {
  const ownerAfterTransferBack = {
    ownerId: owner,
    ownershipRevision: replacementRevision,
  }
  const denied = vi.fn(
    async intent =>
      intent.ownerId === ownerAfterTransferBack.ownerId &&
      intent.ownershipRevision === ownerAfterTransferBack.ownershipRevision
  )
  expect(
    await SyncStateManager.preparePersonalAppend(appendIntent, denied)
  ).toBe(false)
  expect(mocks.startSession).not.toHaveBeenCalled()
  expect(mocks.update).not.toHaveBeenCalled()
  expect(mocks.projectUpdate).not.toHaveBeenCalled()

  const replaced = transaction()
  mocks.projectReadTimeout.mockResolvedValueOnce(null)
  expect(
    await SyncStateManager.beginPersonalAppend(
      appendIntent,
      vi.fn().mockResolvedValue(true)
    )
  ).toBe(false)
  expect(mocks.projectExists.mock.calls[0][0]).toMatchObject({
    _id: new Types.ObjectId(appendIntent.linkId),
    personalMergeId: appendIntent.attemptId,
  })
  expect(mocks.update).not.toHaveBeenCalled()
  expect(replaced.commitTransaction).not.toHaveBeenCalled()
  expect(replaced.abortTransaction).toHaveBeenCalledOnce()
})

it('fences a re-created same-name repository or pending counterpart before dispatch', async () => {
  const authorize = vi.fn().mockResolvedValue(true)
  transaction()
  expect(
    await SyncStateManager.preparePersonalAppend(appendIntent, authorize)
  ).toBe(true)
  const sealed = mocks.update.mock.calls[0][1].$set['personal.append']
  const rejected = transaction()
  mocks.update.mockResolvedValueOnce({ acknowledged: true, modifiedCount: 0 })
  expect(
    await SyncStateManager.beginPersonalAppend(
      {
        ...appendIntent,
        repositoryNodeId: 'R_recreated',
        refNodeId: 'REF_recreated',
      },
      authorize
    )
  ).toBe(false)
  expect(mocks.update.mock.calls[1][0]).toMatchObject({
    repoId: appendIntent.repoId,
    pending: { $exists: false },
    'personal.append.phase': 'prepared',
  })
  expect(
    mocks.update.mock.calls[1][0]['personal.append.intentDigest']
  ).not.toBe(sealed.intentDigest)
  expect(rejected.commitTransaction).not.toHaveBeenCalled()
  expect(rejected.abortTransaction).toHaveBeenCalledOnce()
})

it('aborts an append transition if authority changes before commit', async () => {
  const session = transaction()
  const authorize = vi
    .fn()
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false)
  expect(
    await SyncStateManager.beginPersonalAppend(appendIntent, authorize)
  ).toBe(false)
  expect(session.commitTransaction).not.toHaveBeenCalled()
  expect(session.abortTransaction).toHaveBeenCalledOnce()
})

it('completes the exact verified checkpoint and clears both claims in one transaction', async () => {
  const session = transaction()
  const authorize = vi.fn().mockResolvedValue(true)
  expect(
    await SyncStateManager.finishPersonalAppend(
      appendIntent,
      first.intendedHead,
      authorize
    )
  ).toBe(true)
  expect(mocks.projectUpdate.mock.calls[0][0]).toMatchObject({
    _id: new Types.ObjectId(appendIntent.linkId),
    personalMergeId: appendIntent.attemptId,
    lastSyncCommit: appendIntent.expectedHead,
    lastSyncVersion: appendIntent.expectedVersion,
  })
  expect(mocks.projectUpdate.mock.calls[0][1]).toEqual({
    $set: {
      lastSyncCommit: first.intendedHead,
      lastSyncVersion: appendIntent.intendedVersion,
    },
    $unset: { personalMergeId: '' },
  })
  expect(mocks.projectUpdate.mock.calls[0][2].session).toBe(session)
  const [match, change, options] = mocks.update.mock.calls[0]
  expect(match).toMatchObject({
    'personal.append.phase': 'verified',
    'personal.append.commitOid': first.intendedHead,
  })
  expect(change).toMatchObject({
    $unset: { personal: '' },
    $set: {
      lastPersonalAppendOutcome: {
        attemptId: appendIntent.attemptId,
        projectId: appendIntent.projectId,
        linkId: appendIntent.linkId,
        commitOid: first.intendedHead,
        finishedAt: expect.any(Date),
      },
    },
  })
  expect(change.$set).not.toHaveProperty('lastOutcome')
  expect(options.session).toBe(session)
  expect(session.commitTransaction).toHaveBeenCalledOnce()
})

it('cannot retire a dispatched append or bypass the journal through generic release', async () => {
  const legacy = transaction()
  mocks.update.mockResolvedValueOnce({ acknowledged: true, modifiedCount: 0 })
  expect(
    await SyncStateManager.releasePersonalMerge(
      appendIntent.projectId,
      new Types.ObjectId(appendIntent.linkId),
      appendIntent.attemptId,
      personalBinding
    )
  ).toBe(false)
  expect(mocks.update.mock.calls[0][0]['personal.append']).toEqual({
    $exists: false,
  })
  expect(legacy.abortTransaction).toHaveBeenCalledOnce()
  expect(legacy.commitTransaction).not.toHaveBeenCalled()

  const retired = transaction()
  mocks.update.mockResolvedValueOnce({ acknowledged: true, modifiedCount: 0 })
  expect(
    await SyncStateManager.retirePreparedPersonalAppend(
      appendIntent,
      vi.fn().mockResolvedValue(true)
    )
  ).toBe(false)
  expect(mocks.update.mock.calls[1][0]['personal.append.phase']).toBe(
    'prepared'
  )
  expect(retired.abortTransaction).toHaveBeenCalledOnce()
  expect(retired.commitTransaction).not.toHaveBeenCalled()
})

it('retires a prepared append without advancing its checkpoint', async () => {
  const session = transaction()
  expect(
    await SyncStateManager.retirePreparedPersonalAppend(
      appendIntent,
      vi.fn().mockResolvedValue(true)
    )
  ).toBe(true)
  expect(mocks.projectUpdate.mock.calls[0][1]).toEqual({
    $unset: { personalMergeId: '' },
  })
  expect(mocks.update.mock.calls[0][0]).toMatchObject({
    'personal.append.phase': 'prepared',
    'personal.append.commitOid': { $exists: false },
  })
  const receipt = mocks.update.mock.calls[0][1].$set.lastPersonalAppendOutcome
  expect(receipt).toMatchObject({
    attemptId: appendIntent.attemptId,
    outcome: 'not-dispatched',
  })
  expect(receipt).not.toHaveProperty('commitOid')
  expect(session.commitTransaction).toHaveBeenCalledOnce()
})

it('does not acknowledge dispatch if the transaction outcome is uncertain', async () => {
  const session = transaction()
  session.commitTransaction.mockRejectedValueOnce(
    new Error('synthetic lost commit acknowledgement')
  )
  await assert.rejects(
    SyncStateManager.beginPersonalAppend(
      appendIntent,
      vi.fn().mockResolvedValue(true)
    ),
    /synthetic lost commit acknowledgement/
  )
  expect(session.commitTransaction).toHaveBeenCalledOnce()
  expect(session.abortTransaction).toHaveBeenCalledOnce()
})

it('cannot advance the project when a different commit owns the verified phase', async () => {
  const session = transaction()
  mocks.update.mockResolvedValueOnce({ acknowledged: true, modifiedCount: 0 })
  expect(
    await SyncStateManager.finishPersonalAppend(
      appendIntent,
      first.intendedHead,
      vi.fn().mockResolvedValue(true)
    )
  ).toBe(false)
  expect(mocks.update.mock.calls[0][0]).toMatchObject({
    'personal.append.phase': 'verified',
    'personal.append.commitOid': first.intendedHead,
  })
  expect(session.commitTransaction).not.toHaveBeenCalled()
  expect(session.abortTransaction).toHaveBeenCalledOnce()
})

/** @type {import('../../app/src/SyncStateManager.mjs').PersonalAppendLink} */
const appendLink = {
  _id: new Types.ObjectId(appendIntent.linkId),
  repoFullName: appendIntent.repoFullName,
  defaultBranchName: appendIntent.defaultBranchName,
  lastSyncCommit: appendIntent.expectedHead,
  lastSyncVersion: appendIntent.expectedVersion,
  mergeStatus: 'clean',
  personalMergeId: appendIntent.attemptId,
}

/** @param {Partial<import('../../app/src/SyncStateManager.mjs').PersonalAppendIntent>} [overrides] */
async function journalRow(overrides) {
  const intent = { ...appendIntent, ...overrides }
  transaction()
  assert.equal(
    await SyncStateManager.preparePersonalAppend(
      intent,
      vi.fn().mockResolvedValue(true)
    ),
    true
  )
  const calls = mocks.update.mock.calls.at(-1)
  assert.ok(calls)
  const [filter, change] = calls
  const { _id, ref, repoId } = filter
  return {
    _id,
    ref,
    repoId,
    personal: {
      projectId: intent.projectId,
      linkId: intent.linkId,
      attemptId: intent.attemptId,
      append: change.$set['personal.append'],
    },
  }
}

/** @param {unknown[]} rows */
function personalQuery(rows) {
  const limit = vi.fn().mockResolvedValue(rows)
  const maxTimeMS = vi.fn().mockReturnValue({ limit })
  const lean = vi.fn().mockReturnValue({ maxTimeMS })
  const readConcern = vi.fn().mockReturnValue({ lean })
  const read = vi.fn().mockReturnValue({ readConcern })
  mocks.findPersonal.mockReturnValue({ read })
  return { limit, maxTimeMS, readConcern, read }
}

it('reads one exact personal journal by the local claim even before numeric link migration', async () => {
  const row = await journalRow()
  const query = personalQuery([row])
  const result = await SyncStateManager.readPersonalAppendRecovery(
    appendIntent.projectId,
    appendLink
  )
  expect(result).toEqual({ phase: 'prepared', intent: appendIntent })
  expect(mocks.findPersonal.mock.calls[0][0]).toMatchObject({
    ref: first.ref,
    'personal.projectId': appendIntent.projectId,
    'personal.linkId': appendIntent.linkId,
    'personal.attemptId': appendIntent.attemptId,
  })
  expect(query.read).toHaveBeenCalledWith('primary')
  expect(query.readConcern).toHaveBeenCalledWith('majority')
  expect(query.maxTimeMS).toHaveBeenCalledWith(3_000)
  expect(query.limit).toHaveBeenCalledWith(2)
})

it('requires the exact ledger key, phase, baseline, and sealed intent on recovery lookup', async () => {
  const row = await journalRow()
  const bad = [
    [row, row],
    [{ ...row, _id: 'wrong-key' }],
    [{ ...row, pending: {} }],
    [{ ...row, personal: { ...row.personal, linkId: 'f'.repeat(24) } }],
    [
      {
        ...row,
        personal: {
          ...row.personal,
          append: {
            ...row.personal.append,
            phase: 'dispatching',
            commitOid: first.intendedHead,
          },
        },
      },
    ],
    [
      {
        ...row,
        personal: {
          ...row.personal,
          append: {
            ...row.personal.append,
            snapshotDigest: 'b'.repeat(64),
          },
        },
      },
    ],
  ]
  for (const result of bad) {
    personalQuery(result)
    assert.equal(
      await SyncStateManager.readPersonalAppendRecovery(
        appendIntent.projectId,
        appendLink
      ),
      null
    )
  }
  personalQuery([row])
  assert.equal(
    await SyncStateManager.readPersonalAppendRecovery(appendIntent.projectId, {
      ...appendLink,
      lastSyncVersion: 5,
    }),
    null
  )
})

it.each(/** @type {const} */ (['dispatching', 'verified']))(
  'settles exact %s effect observation and records a distinct receipt atomically',
  async phase => {
    const session = transaction()
    const authorize = vi.fn().mockResolvedValue(true)
    assert.equal(
      await SyncStateManager.settleObservedPersonalAppend(
        appendIntent,
        phase,
        first.intendedHead,
        authorize
      ),
      true
    )
    const [filter, update, options] = mocks.update.mock.calls[0]
    expect(filter).toMatchObject({
      'personal.append.phase': phase,
      'personal.append.commitOid':
        phase === 'verified' ? first.intendedHead : { $exists: false },
    })
    expect(update).toMatchObject({
      $unset: { personal: '' },
      $set: {
        lastPersonalAppendOutcome: {
          outcome: 'effect-observed',
          commitOid: first.intendedHead,
        },
      },
    })
    expect(mocks.projectUpdate.mock.calls[0][2].session).toBe(session)
    expect(options.session).toBe(session)
    expect(session.commitTransaction).toHaveBeenCalledOnce()
  }
)

it('checks for durable reservations for the exact branch without counting settled history', async () => {
  const maxTimeMS = vi
    .fn()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ _id: 'present' })
  const readConcern = vi.fn().mockReturnValue({ maxTimeMS })
  const read = vi.fn().mockReturnValue({ readConcern })
  mocks.exists.mockReturnValue({ read })
  expect(await SyncStateManager.hasActiveRefReservation(first.ref)).toBe(false)
  expect(await SyncStateManager.hasActiveRefReservation(first.ref)).toBe(true)
  expect(mocks.exists).toHaveBeenCalledWith({
    ref: first.ref,
    $or: [{ pending: { $exists: true } }, { personal: { $exists: true } }],
  })
  expect(read).toHaveBeenCalledWith('primary')
  expect(readConcern).toHaveBeenCalledWith('majority')
  expect(maxTimeMS).toHaveBeenCalledWith(3000)
})

it('verifies the exact owned checkpoint before either record can be released', async () => {
  const linkId = new Types.ObjectId(first.linkId)
  const checkpoint = { lastSyncCommit: first.intendedHead, lastSyncVersion: 7 }
  mocks.projectUpdate.mockResolvedValueOnce({
    acknowledged: true,
    matchedCount: 1,
  })
  expect(
    await SyncStateManager.updatePersonalMergeCheckpoint(
      first.projectId,
      linkId,
      first.attemptId,
      personalBinding,
      checkpoint
    )
  ).toBe(true)
  expect(mocks.projectUpdate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      _id: linkId,
      personalMergeId: first.attemptId,
      repoId: { $exists: false },
      repoFullName: personalBinding.repoFullName,
      defaultBranchName: personalBinding.defaultBranchName,
      pendingPull: { $exists: false },
    }),
    { $set: checkpoint },
    expect.objectContaining({ writeConcern: { w: 'majority' } })
  )
  expect(mocks.update).not.toHaveBeenCalled()
})

it('aborts the project claim when a second linked project already holds the shared ref', async () => {
  const session = transaction()
  mocks.update.mockRejectedValueOnce(
    Object.assign(new Error('synthetic duplicate record'), { code: 11000 })
  )
  await assert.rejects(
    SyncStateManager.claimPersonalMerge(
      second.projectId,
      new Types.ObjectId(second.linkId),
      second.attemptId,
      { ...personalBinding, storedRepoId: second.repoId }
    ),
    /ref requires settlement/
  )
  expect(session.commitTransaction).not.toHaveBeenCalled()
  expect(session.abortTransaction).toHaveBeenCalledOnce()
  expect(session.endSession).toHaveBeenCalledOnce()
})

it('requires write acknowledgement before the guarded adapter may dispatch', async () => {
  mocks.update.mockResolvedValueOnce({
    acknowledged: false,
    upsertedCount: 1,
    modifiedCount: 0,
  })
  await assert.rejects(
    SyncStateManager.claimRefUpdate(first),
    /could not be acknowledged/
  )
})

it('uses MongoDB’s built-in _id uniqueness without creating a collection when disabled', async () => {
  /** @type {typeof import('../../app/models/githubSyncProjectStates.mjs')} */
  const models = await vi.importActual(
    '../../app/models/githubSyncProjectStates.mjs'
  )
  const { schema } = models.GitHubSyncRefUpdateLedgers
  expect(schema.path('_id').instance).toBe('String')
  expect(schema.indexes()).toEqual([])
  expect(schema.options).toMatchObject({
    autoCreate: false,
    collation: { locale: 'simple' },
  })
})

it('rejects malformed targets or an uncertain terminal outcome before any write', async () => {
  await assert.rejects(
    SyncStateManager.claimRefUpdate({ ...first, ref: 'refs/heads/main\u0000' }),
    /invalid github ref update intent/i
  )
  // @ts-expect-error exercise the runtime guard for untyped callers
  await assert.rejects(SyncStateManager.finishRefUpdate(first, 'uncertain'))
  expect(mocks.update).not.toHaveBeenCalled()
})

it.each(/** @type {const} */ (['confirmed', 'not-dispatched']))(
  'only settles the exact pending intent as %s',
  async outcome => {
    await SyncStateManager.finishRefUpdate(first, outcome)
    const [filter, update, options] = mocks.update.mock.calls[0]
    for (const [key, value] of Object.entries(first))
      expect(filter[`pending.${key}`]).toBe(value)
    expect(filter['pending.expectedVersion']).toEqual({ $exists: false })
    expect(filter).toMatchObject({ repoId: first.repoId, ref: first.ref })
    expect(update).toMatchObject({
      $set: {
        lastOutcome: { intent: first, outcome, finishedAt: expect.any(Date) },
      },
      $unset: { pending: '', pendingSince: '' },
    })
    expect(options).toMatchObject({
      writeConcern: { w: 'majority' },
      runValidators: true,
    })
    expect(options.upsert).toBeUndefined()
  }
)

it('compares both versions in the exact ref intent before releasing its pending slot', async () => {
  await SyncStateManager.claimRefUpdate(outgoing)
  await SyncStateManager.finishRefUpdate(outgoing, 'confirmed')
  const [, update] = mocks.update.mock.calls[0]
  const [filter] = mocks.update.mock.calls[1]
  expect(update.$set.pending).toEqual(outgoing)
  expect(filter).toMatchObject({
    'pending.attemptId': outgoing.attemptId,
    'pending.mixedIntentDigest': { $exists: false },
    'pending.repoFullName': outgoing.repoFullName,
    'pending.expectedVersion': outgoing.expectedVersion,
    'pending.intendedVersion': outgoing.intendedVersion,
  })
})

it('checkpoints only the exact clean link, repository, branch, grant and old history anchor with majority acknowledgment', async () => {
  mocks.projectUpdate.mockResolvedValue({
    acknowledged: true,
    modifiedCount: 1,
  })
  expect(await SyncStateManager.commitOutgoingCheckpoint(outgoing)).toBe(true)
  const [filter, update, options] = mocks.projectUpdate.mock.calls[0]
  expect(filter._id.toString()).toBe(outgoing.linkId)
  expect(filter).toMatchObject({
    projectId: outgoing.projectId,
    repoId: outgoing.repoId,
    repoFullName: outgoing.repoFullName,
    defaultBranchName: 'release/Main',
    delegationRevision: outgoing.expectedRevision,
    mergeStatus: 'clean',
    unmergedBranchName: null,
    unmergedBranchHead: null,
    conflictVersion: null,
    pendingPull: { $exists: false },
    lastSyncCommit: outgoing.expectedHead,
    lastSyncVersion: outgoing.expectedVersion,
  })
  expect(update).toEqual({
    $set: {
      lastSyncCommit: outgoing.intendedHead,
      lastSyncVersion: outgoing.intendedVersion,
    },
  })
  expect(options).toMatchObject({
    writeConcern: { w: 'majority' },
    runValidators: true,
    maxTimeMS: 3000,
  })
  expect(options.upsert).toBeUndefined()
  mocks.projectUpdate.mockResolvedValueOnce({
    acknowledged: false,
    modifiedCount: 1,
  })
  expect(await SyncStateManager.commitOutgoingCheckpoint(outgoing)).toBe(false)
  await assert.rejects(
    SyncStateManager.commitOutgoingCheckpoint(first),
    /invalid github outgoing checkpoint/i
  )
  expect(mocks.projectUpdate).toHaveBeenCalledTimes(2)
})

it('atomically confirms only the same pending ref and already-durable checkpoint with owner provenance', async () => {
  const session = transaction()
  const authorize = vi.fn().mockResolvedValue(undefined)
  expect(
    await SyncStateManager.settleConfirmedOutgoingRef(
      outgoing,
      { ownerId: owner, linkRevision: replacementRevision },
      authorize
    )
  ).toBe(true)
  expect(session.startTransaction).toHaveBeenCalledExactlyOnceWith({
    readPreference: 'primary',
    readConcern: { level: 'snapshot' },
    writeConcern: { w: 'majority' },
    maxCommitTimeMS: 3000,
  })
  const [linkFilter, linkUpdate, linkOptions] =
    mocks.projectUpdate.mock.calls[0]
  expect(linkFilter).toMatchObject({
    projectId: outgoing.projectId,
    repoId: outgoing.repoId,
    repoFullName: outgoing.repoFullName,
    defaultBranchName: 'release/Main',
    delegationRevision: replacementRevision,
    mergeStatus: 'clean',
    pendingPull: { $exists: false },
    lastSyncCommit: outgoing.intendedHead,
    lastSyncVersion: outgoing.intendedVersion,
    lastSettledOutgoingAttemptId: { $ne: outgoing.attemptId },
  })
  expect(linkUpdate).toEqual({
    $set: { lastSettledOutgoingAttemptId: outgoing.attemptId },
  })
  expect(linkOptions).toMatchObject({ session })
  const [filter, update, options] = mocks.update.mock.calls[0]
  for (const [key, value] of Object.entries(outgoing))
    expect(filter[`pending.${key}`]).toEqual(value)
  expect(linkFilter).not.toHaveProperty('delegation.ownerId')
  expect(update).toEqual({
    $set: {
      lastOutcome: {
        intent: outgoing,
        outcome: 'confirmed',
        settledByOwnerId: owner,
        finishedAt: expect.any(Date),
      },
    },
    $unset: { pending: '', pendingSince: '' },
  })
  expect(options).toMatchObject({ session })
  expect(mocks.update.mock.invocationCallOrder[0]).toBeLessThan(
    authorize.mock.invocationCallOrder[0]
  )
  expect(authorize.mock.invocationCallOrder[0]).toBeLessThan(
    session.commitTransaction.mock.invocationCallOrder[0]
  )
  expect(session.abortTransaction).not.toHaveBeenCalled()
  expect(session.endSession).toHaveBeenCalledOnce()
})

it.each(['checkpoint', 'pending', 'authority'])(
  'aborts settlement when its %s predicate fails',
  async guard => {
    const session = transaction()
    const authorize = vi.fn().mockResolvedValue(undefined)
    if (guard === 'checkpoint')
      mocks.projectUpdate
        .mockReset()
        .mockResolvedValueOnce({ acknowledged: true, modifiedCount: 0 })
    else if (guard === 'pending')
      mocks.update.mockResolvedValueOnce({
        acknowledged: true,
        modifiedCount: 0,
      })
    else authorize.mockRejectedValueOnce(new Error('synthetic stale authority'))
    const operation = SyncStateManager.settleConfirmedOutgoingRef(
      outgoing,
      { ownerId: owner, linkRevision: replacementRevision },
      authorize
    )
    if (guard === 'authority')
      await assert.rejects(operation, /stale authority/)
    else expect(await operation).toBe(false)
    if (guard === 'checkpoint') expect(mocks.update).not.toHaveBeenCalled()
    expect(session.commitTransaction).not.toHaveBeenCalled()
    expect(session.abortTransaction).toHaveBeenCalledOnce()
    expect(session.endSession).toHaveBeenCalledOnce()
  }
)

it('denies a stale or altered attempt instead of clearing another project’s pending receipt', async () => {
  mocks.update.mockResolvedValue({
    acknowledged: true,
    modifiedCount: 0,
    matchedCount: 0,
  })
  await assert.rejects(
    SyncStateManager.finishRefUpdate(second, 'confirmed'),
    /attempt changed/
  )
  expect(mocks.find).toHaveBeenCalledWith(
    expect.objectContaining({
      'lastOutcome.intent.attemptId': second.attemptId,
      'lastOutcome.intent.expectedHead': second.expectedHead,
      'lastOutcome.outcome': 'confirmed',
    })
  )
  expect(mocks.primary).toHaveBeenCalledWith('primary')
  expect(mocks.concern).toHaveBeenCalledWith('majority')
})

it('accepts acknowledgement of the exact finished attempt without touching a later pending slot', async () => {
  mocks.update.mockResolvedValueOnce({
    acknowledged: true,
    modifiedCount: 0,
    matchedCount: 0,
  })
  mocks.lean.mockResolvedValueOnce({
    pending: second,
    lastOutcome: { intent: first, outcome: 'confirmed' },
  })
  await SyncStateManager.finishRefUpdate(first, 'confirmed')
  expect(mocks.update).toHaveBeenCalledTimes(1)
  expect(mocks.find).toHaveBeenCalledTimes(1)
})

it('reads a pending receipt without deleting it', async () => {
  mocks.lean.mockResolvedValueOnce({ pending: first })
  const received = await SyncStateManager.getRefUpdateLedger(
    first.repoId,
    first.ref
  )
  expect(received?.pending).toEqual(first)
  expect(mocks.primary).toHaveBeenCalledWith('primary')
  expect(mocks.concern).toHaveBeenCalledWith('majority')
  expect(mocks.update).not.toHaveBeenCalled()
})

it('keeps declared uncertainty and thrown execution pending', async () => {
  mocks.guarded.mockImplementationOnce(async (_app, _request, pending) => {
    await pending(first)
    return { attemptId: first.attemptId, outcome: 'uncertain' }
  })
  expect(await updateDelegatedRefWithLedger(app, request)).toEqual({
    attemptId: first.attemptId,
    outcome: 'uncertain',
  })
  mocks.guarded.mockImplementationOnce(async (_app, _request, pending) => {
    await pending(second)
    throw new Error('synthetic interruption')
  })
  await assert.rejects(
    updateDelegatedRefWithLedger(app, request),
    /synthetic interruption/
  )
  expect(mocks.update).toHaveBeenCalledTimes(2)
  for (const [, update] of mocks.update.mock.calls)
    expect(update.$unset).toBeUndefined()
})

it.each(/** @type {const} */ (['confirmed', 'not-dispatched']))(
  'durably settles an acknowledged adapter attempt as %s',
  async outcome => {
    mocks.guarded.mockImplementationOnce(async (_app, _request, pending) => {
      await pending(first)
      return { attemptId: first.attemptId, outcome }
    })
    expect(await updateDelegatedRefWithLedger(app, request)).toEqual({
      attemptId: first.attemptId,
      outcome,
    })
    expect(mocks.update).toHaveBeenCalledTimes(2)
    expect(mocks.update.mock.calls[1][1].$set.lastOutcome.outcome).toBe(outcome)
  }
)

it('keeps an ambiguous claim acknowledgement or mismatched result from releasing any intent', async () => {
  mocks.update.mockRejectedValueOnce(
    new Error('synthetic uncertain claim acknowledgement')
  )
  mocks.guarded.mockImplementationOnce(async (_app, _request, pending) => {
    await assert.rejects(pending(first))
    return { attemptId: first.attemptId, outcome: 'not-dispatched' }
  })
  expect((await updateDelegatedRefWithLedger(app, request)).outcome).toBe(
    'not-dispatched'
  )
  mocks.guarded.mockImplementationOnce(async (_app, _request, pending) => {
    await pending(first)
    return { attemptId: second.attemptId, outcome: 'confirmed' }
  })
  await assert.rejects(
    updateDelegatedRefWithLedger(app, request),
    /intent does not match/
  )
  expect(mocks.update).toHaveBeenCalledTimes(2)
  for (const [, update] of mocks.update.mock.calls)
    expect(update.$unset).toBeUndefined()
})
