// @ts-check
import assert from 'node:assert/strict'
import { Types } from 'mongoose'
import { describe, expect, it, vi } from 'vitest'
import {
  createStructuralPullJournal,
  readStructuralPullJournal,
  dispatchStructuralPullStep,
  confirmStructuralPullStep,
  sealStructuralPullJournal,
  isStructuralPullTransition,
} from '../../app/src/GitHubStructuralPullEvidence.mjs'

vi.mock('../../../../app/src/infrastructure/Mongoose.mjs', async () => ({
  default: (await import('mongoose')).default,
}))

const id = '1'.repeat(24)
const id2 = '2'.repeat(24)
const uuid = 'b76a11a0-45f1-4a6b-9fac-5f0505113ec5'
const ticketA = '8a568b76-edd5-4a94-9579-fa135c3175e2'
const ticketB = '4a278cab-a018-4f24-95c2-69c407c34cfa'
const old = 'a'.repeat(40)
const updated = 'b'.repeat(40)
const ending = 'c'.repeat(64)
const leaf = (/** @type {string} */ path, /** @type {string} */ sha) => ({
  path,
  type: 'blob',
  mode: '100644',
  sha,
})
function intent() {
  return {
    attemptId: uuid,
    projectId: id,
    editorId: id2,
    linkId: '3'.repeat(24),
    grant: {
      ownerId: '4'.repeat(24),
      connectionGeneration: uuid,
      ownershipRevision: null,
    },
    scope: {
      repoId: 1,
      repoFullName: 'owner/repo',
      defaultBranchName: 'main',
      installationId: 2,
      revision: uuid,
    },
    plan: {
      format: 1,
      checkpoint: { baseCommit: old, remoteCommit: updated, baseVersion: 5 },
      baseTreeSha: old,
      remoteTreeSha: updated,
      baseContentDigest: 'd'.repeat(64),
      remoteContentDigest: ending,
      steps: [
        {
          kind: 'delete',
          path: 'old.tex',
          before: leaf('old.tex', old),
          target: { kind: 'document', docId: id, version: 2, contentHash: old },
        },
        {
          kind: 'add',
          path: 'new.png',
          after: leaf('new.png', updated),
          target: { kind: 'vacant' },
        },
      ],
    },
    resultKinds: ['absent', 'file'],
    parentBindings: [{ parentId }, { parentId }],
  }
}
const parentId = '5'.repeat(24)
const candidateA = {
  action: 'delete',
  path: 'old.tex',
  entityId: id,
  entityKind: 'document',
  parentId,
  contentHash: old,
  priorVersionOrRev: 2,
}
const candidateB = {
  action: 'add',
  path: 'new.png',
  entityId: id2,
  entityKind: 'file',
  parentId,
  contentHash: updated,
}
const removed = {
  kind: 'absent',
  path: 'old.tex',
  retiredId: id,
  parentId,
  retirementId: ticketA,
}
const added = {
  kind: 'file',
  path: 'new.png',
  fileId: id2,
  parentId,
  rev: 0,
  contentHash: updated,
}
const receiptA = {
  ticketId: ticketA,
  historyVersion: 6,
  historyDigest: 'e'.repeat(64),
  effect: removed,
}
const receiptB = {
  ticketId: ticketB,
  historyVersion: 7,
  historyDigest: ending,
  effect: added,
}
const claimTime = new Date('2026-12-04T00:00:00Z')
function prepared() {
  return createStructuralPullJournal(intent())
}
function confirmed() {
  const first = dispatchStructuralPullStep(
    prepared(),
    ticketA,
    claimTime,
    candidateA
  )
  const one = confirmStructuralPullStep(first, receiptA)
  const second = dispatchStructuralPullStep(one, ticketB, claimTime, candidateB)
  return confirmStructuralPullStep(second, receiptB)
}
const terminal = {
  remoteCommit: updated,
  remoteTreeSha: updated,
  historyVersion: 7,
  historyDigest: ending,
  effects: [removed, added],
}

describe('delegated structural evidence', function () {
  it('canonicalizes key order and rejects altered immutable intent', function () {
    const journal = prepared()
    expect(journal?.intentDigest).toMatch(/^[0-9a-f]{64}$/)
    const reordered = Object.fromEntries(Object.entries(intent()).reverse())
    expect(createStructuralPullJournal(reordered)).toEqual(journal)
    expect(
      readStructuralPullJournal({
        ...journal,
        intent: { ...intent(), editorId: '5'.repeat(24) },
      })
    ).toBeNull()
    expect(
      createStructuralPullJournal({ ...intent(), contents: 'test' })
    ).toBeNull()
  })

  it('binds receipts to a single dispatched prefix and retirement ticket', function () {
    const journal = prepared()
    expect(confirmStructuralPullStep(journal, receiptA)).toBeNull()
    const first = dispatchStructuralPullStep(
      journal,
      ticketA,
      claimTime,
      candidateA
    )
    expect(first?.dispatches).toHaveLength(1)
    expect(
      dispatchStructuralPullStep(journal, ticketA, claimTime, {
        ...candidateA,
        priorVersionOrRev: 1,
      })
    ).toBeNull()
    expect(
      dispatchStructuralPullStep(journal, ticketA, claimTime, {
        ...candidateA,
        parentId: id2,
      })
    ).toBeNull()
    expect(
      dispatchStructuralPullStep(journal, ticketA, claimTime, {
        ...candidateA,
        entityId: id2,
      })
    ).toBeNull()
    expect(
      confirmStructuralPullStep(first, {
        ...receiptA,
        effect: { ...removed, parentId: id2 },
      })
    ).toBeNull()
    expect(
      dispatchStructuralPullStep(first, ticketB, claimTime, candidateB)
    ).toBeNull()
    expect(confirmStructuralPullStep(first, receiptB)).toBeNull()
    expect(
      confirmStructuralPullStep(first, {
        ...receiptA,
        effect: { ...removed, retirementId: ticketB },
      })
    ).toBeNull()
    expect(
      confirmStructuralPullStep(first, receiptA)?.dispatches[0].verified
    ).toEqual(receiptA)
    expect(
      dispatchStructuralPullStep(
        confirmStructuralPullStep(first, receiptA),
        ticketA,
        claimTime,
        candidateA
      )
    ).toBeNull()
  })

  it('requires exact terminal full snapshot, ref, history version and all live effects', function () {
    const journal = confirmed()
    expect(journal?.dispatches).toHaveLength(2)
    const first = dispatchStructuralPullStep(
      prepared(),
      ticketA,
      claimTime,
      candidateA
    )
    const settled = confirmStructuralPullStep(first, receiptA)
    expect(
      dispatchStructuralPullStep(settled, ticketB, claimTime, {
        ...candidateB,
        entityId: id,
      })
    ).toBeNull()
    const second = dispatchStructuralPullStep(
      settled,
      ticketB,
      claimTime,
      candidateB
    )
    expect(
      confirmStructuralPullStep(second, {
        ...receiptB,
        effect: { ...added, fileId: '6'.repeat(24) },
      })
    ).toBeNull()
    expect(sealStructuralPullJournal(prepared(), terminal)).toBeNull()
    for (const observation of [
      { ...terminal, remoteCommit: old },
      { ...terminal, historyVersion: 8 },
      { ...terminal, historyDigest: 'f'.repeat(64) },
      { ...terminal, effects: [removed] },
      { ...terminal, effects: [removed, { ...added, fileId: id }] },
    ]) {
      expect(sealStructuralPullJournal(journal, observation)).toBeNull()
    }
    const sealed = sealStructuralPullJournal(journal, terminal)
    expect(sealed?.verified?.proofDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(readStructuralPullJournal(sealed)).toEqual(sealed)
    expect(
      dispatchStructuralPullStep(sealed, ticketB, claimTime, candidateB)
    ).toBeNull()
    expect(sealStructuralPullJournal(sealed, terminal)).toBeNull()
  })

  it('rejects malformed or tampered proof prefixes and nonmonotone history', function () {
    const journal = confirmed()
    if (!journal) throw new Error('fixture did not produce a journal')
    const [first, second] = journal.dispatches
    expect(
      readStructuralPullJournal({
        ...journal,
        dispatches: [second, first],
      })
    ).toBeNull()
    expect(
      readStructuralPullJournal({
        ...journal,
        dispatches: [{ ...first, verified: undefined }, second],
      })
    ).toBeNull()
    expect(
      readStructuralPullJournal({
        ...journal,
        dispatches: [
          first,
          { ...second, verified: { ...receiptB, historyVersion: 6 } },
        ],
      })
    ).toBeNull()
  })
  it('accepts only one CAS transition at a time and preserves the candidate', function () {
    const journal = prepared()
    const first = dispatchStructuralPullStep(
      journal,
      ticketA,
      claimTime,
      candidateA
    )
    const settled = confirmStructuralPullStep(first, receiptA)
    const second = dispatchStructuralPullStep(
      settled,
      ticketB,
      claimTime,
      candidateB
    )
    const complete = confirmStructuralPullStep(second, receiptB)
    const sealed = sealStructuralPullJournal(complete, terminal)
    assert(journal && first && settled && second && complete && sealed)
    expect(isStructuralPullTransition(journal, first)).toBe(true)
    expect(isStructuralPullTransition(first, settled)).toBe(true)
    expect(isStructuralPullTransition(settled, second)).toBe(true)
    expect(isStructuralPullTransition(second, complete)).toBe(true)
    expect(isStructuralPullTransition(complete, sealed)).toBe(true)
    expect(isStructuralPullTransition(journal, settled)).toBe(false)
    expect(isStructuralPullTransition(first, first)).toBe(false)
    expect(isStructuralPullTransition(second, sealed)).toBe(false)
    expect(isStructuralPullTransition(sealed, sealed)).toBe(false)
  })

  it('requires move identity and exact old-path absence', function () {
    const value = intent()
    const journal = createStructuralPullJournal({
      ...value,
      plan: {
        ...value.plan,
        steps: [
          {
            kind: 'move',
            path: 'old.tex',
            before: leaf('old.tex', old),
            after: leaf('new.tex', old),
            target: {
              kind: 'document',
              docId: id,
              version: 2,
              contentHash: old,
            },
            destination: { kind: 'vacant' },
          },
        ],
      },
      resultKinds: ['document'],
      parentBindings: [{ parentId, sourceParentId: '6'.repeat(24) }],
    })
    const candidate = {
      action: 'move',
      path: 'new.tex',
      sourcePath: 'old.tex',
      entityId: id,
      entityKind: 'document',
      contentHash: old,
      parentId,
      sourceParentId: '6'.repeat(24),
      priorVersionOrRev: 2,
    }
    const dispatched = dispatchStructuralPullStep(
      journal,
      ticketA,
      claimTime,
      candidate
    )
    const effect = {
      kind: 'document',
      path: 'new.tex',
      docId: id,
      version: 2,
      contentHash: old,
      parentId,
      sourceParentId: candidate.sourceParentId,
      sourceAbsent: 'old.tex',
    }
    assert(dispatched)
    expect(
      confirmStructuralPullStep(dispatched, {
        ...receiptA,
        effect: { ...effect, sourceAbsent: 'wrong.tex' },
      })
    ).toBeNull()
    expect(
      confirmStructuralPullStep(dispatched, {
        ...receiptA,
        effect: { ...effect, docId: id2 },
      })
    ).toBeNull()
    expect(
      confirmStructuralPullStep(dispatched, { ...receiptA, effect })
    ).not.toBeNull()
  })

  it('requires ordinary binary replacement to publish a fresh exact identity and increment the old revision by one', function () {
    const value = intent()
    const replacement = {
      ...value,
      plan: {
        ...value.plan,
        steps: [
          {
            kind: 'replace',
            path: 'image.png',
            before: leaf('image.png', old),
            after: leaf('image.png', updated),
            target: { kind: 'file', fileId: id, rev: 4 },
          },
        ],
      },
      resultKinds: ['file'],
      parentBindings: [{ parentId }],
    }
    const journal = createStructuralPullJournal(replacement)
    assert(journal)
    const candidate = {
      action: 'replace',
      path: 'image.png',
      entityId: id2,
      entityKind: 'file',
      contentHash: updated,
      parentId,
      priorVersionOrRev: 4,
      replacedId: id,
    }
    const dispatched = dispatchStructuralPullStep(
      journal,
      ticketA,
      claimTime,
      candidate
    )
    assert(dispatched)
    expect(
      dispatchStructuralPullStep(journal, ticketA, claimTime, {
        ...candidate,
        entityId: id,
        replacedId: undefined,
      })
    ).toBeNull()
    expect(
      dispatchStructuralPullStep(journal, ticketA, claimTime, {
        ...candidate,
        priorVersionOrRev: 3,
      })
    ).toBeNull()
    expect(
      dispatchStructuralPullStep(journal, ticketA, claimTime, {
        ...candidate,
        contentHash: old,
      })
    ).toBeNull()
    const effect = {
      kind: 'file',
      path: 'image.png',
      fileId: id2,
      rev: 5,
      contentHash: updated,
      parentId,
      replacedId: id,
    }
    for (const changed of [
      { ...effect, rev: 4 },
      { ...effect, rev: 6 },
      { ...effect, fileId: id },
      { ...effect, replacedId: undefined },
      { ...effect, contentHash: old },
      { ...effect, retirementId: ticketA },
    ]) {
      expect(
        confirmStructuralPullStep(dispatched, { ...receiptA, effect: changed })
      ).toBeNull()
    }
    const complete = confirmStructuralPullStep(dispatched, {
      ...receiptA,
      historyDigest: ending,
      effect,
    })
    assert(complete)
    const sealed = sealStructuralPullJournal(complete, {
      ...terminal,
      historyVersion: receiptA.historyVersion,
      effects: [effect],
    })
    expect(readStructuralPullJournal(sealed)).toEqual(sealed)
    expect(sealed?.verified?.proofDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(
      createStructuralPullJournal({
        ...replacement,
        plan: {
          ...replacement.plan,
          steps: [
            {
              ...replacement.plan.steps[0],
              target: {
                kind: 'file',
                fileId: id,
                rev: Number.MAX_SAFE_INTEGER,
              },
            },
          ],
        },
      })
    ).toBeNull()
  })

  it('preserves edit-only document replacement without permitting a new document identity', function () {
    const value = intent()
    const journal = createStructuralPullJournal({
      ...value,
      plan: {
        ...value.plan,
        steps: [
          {
            kind: 'replace',
            path: 'old.tex',
            before: leaf('old.tex', old),
            after: leaf('old.tex', updated),
            target: {
              kind: 'document',
              docId: id,
              version: 2,
              contentHash: old,
            },
          },
        ],
      },
      resultKinds: ['document'],
      parentBindings: [{ parentId }],
    })
    const candidate = {
      action: 'replace',
      path: 'old.tex',
      entityId: id,
      entityKind: 'document',
      parentId,
      contentHash: updated,
      priorVersionOrRev: 2,
    }
    const dispatched = dispatchStructuralPullStep(
      journal,
      ticketA,
      claimTime,
      candidate
    )
    assert(dispatched)
    expect(
      dispatchStructuralPullStep(journal, ticketA, claimTime, {
        ...candidate,
        entityId: id2,
        replacedId: id,
      })
    ).toBeNull()
    const effect = {
      kind: 'document',
      path: 'old.tex',
      docId: id,
      version: 4,
      parentId,
      contentHash: updated,
    }
    expect(
      confirmStructuralPullStep(dispatched, { ...receiptA, effect })
    ).not.toBeNull()
  })

  it('cannot reuse an earlier retired identity for a new binary replacement', function () {
    const value = intent()
    const secondId = '6'.repeat(24)
    const journal = createStructuralPullJournal({
      ...value,
      plan: {
        ...value.plan,
        steps: [
          value.plan.steps[0],
          {
            kind: 'replace',
            path: 'image.png',
            before: leaf('image.png', old),
            after: leaf('image.png', updated),
            target: { kind: 'file', fileId: secondId, rev: 4 },
          },
        ],
      },
      resultKinds: ['absent', 'file'],
    })
    const first = dispatchStructuralPullStep(
      journal,
      ticketA,
      claimTime,
      candidateA
    )
    const settled = confirmStructuralPullStep(first, receiptA)
    assert(settled)
    const next = {
      action: 'replace',
      path: 'image.png',
      entityId: id,
      entityKind: 'file',
      contentHash: updated,
      parentId,
      priorVersionOrRev: 4,
      replacedId: secondId,
    }
    expect(
      dispatchStructuralPullStep(settled, ticketB, claimTime, next)
    ).toBeNull()
    expect(
      dispatchStructuralPullStep(settled, ticketB, claimTime, {
        ...next,
        entityId: id2,
      })
    ).not.toBeNull()
  })

  it('binds a document-to-file replacement to exact retirement and replacement IDs', function () {
    const value = intent()
    const journal = createStructuralPullJournal({
      ...value,
      plan: {
        ...value.plan,
        steps: [
          {
            kind: 'replace',
            path: 'old.tex',
            before: leaf('old.tex', old),
            after: leaf('old.tex', updated),
            target: {
              kind: 'document',
              docId: id,
              version: 2,
              contentHash: old,
            },
          },
        ],
      },
      resultKinds: ['file'],
      parentBindings: [{ parentId }],
    })
    const candidate = {
      action: 'replace',
      path: 'old.tex',
      entityId: id2,
      entityKind: 'file',
      contentHash: updated,
      parentId,
      priorVersionOrRev: 2,
      replacedId: id,
    }
    const dispatched = dispatchStructuralPullStep(
      journal,
      ticketA,
      claimTime,
      candidate
    )
    const effect = {
      kind: 'file',
      path: 'old.tex',
      fileId: id2,
      rev: 0,
      contentHash: updated,
      parentId,
      replacedId: id,
      retirementId: ticketA,
    }
    assert(dispatched)
    expect(
      confirmStructuralPullStep(dispatched, {
        ...receiptA,
        effect: { ...effect, retirementId: ticketB },
      })
    ).toBeNull()
    expect(
      confirmStructuralPullStep(dispatched, {
        ...receiptA,
        effect: { ...effect, replacedId: id2 },
      })
    ).toBeNull()
    expect(
      confirmStructuralPullStep(dispatched, { ...receiptA, effect })
    ).not.toBeNull()
  })

  it('persists the exact journal through Mongoose and atomically binds the previous prefix', async function () {
    const { default: store } =
      await import('../../app/src/SyncStateManager.mjs')
    const { GitHubSyncProjectStates } =
      await import('../../app/models/githubSyncProjectStates.mjs')
    const journal = prepared()
    const first = dispatchStructuralPullStep(
      journal,
      ticketA,
      claimTime,
      candidateA
    )
    const complete = confirmed()
    const sealed = sealStructuralPullJournal(complete, terminal)
    assert(journal && first && complete && sealed)
    const baseline = {
      _id: new Types.ObjectId(journal.intent.linkId),
      repoId: journal.intent.scope.repoId,
      repoFullName: journal.intent.scope.repoFullName,
      defaultBranchName: journal.intent.scope.defaultBranchName,
      delegationRevision: journal.intent.scope.revision,
      lastSyncCommit: journal.intent.plan.checkpoint.baseCommit,
      lastSyncVersion: journal.intent.plan.checkpoint.baseVersion,
    }
    const model = new GitHubSyncProjectStates({
      ...baseline,
      projectId: journal.intent.projectId,
      pendingPull: {
        attemptId: journal.intent.attemptId,
        editorId: journal.intent.editorId,
        remoteCommit: journal.intent.plan.checkpoint.remoteCommit,
        startedAt: claimTime,
        structural: first,
      },
    })
    expect(model.validateSync()).toBeUndefined()
    expect(model.toObject().pendingPull?.structural).toEqual(first)
    const bad = new GitHubSyncProjectStates({
      ...baseline,
      projectId: journal.intent.projectId,
      pendingPull: {
        attemptId: journal.intent.attemptId,
        editorId: journal.intent.editorId,
        remoteCommit: journal.intent.plan.checkpoint.remoteCommit,
        startedAt: claimTime,
        structural: { ...first, intentDigest: '0'.repeat(64) },
      },
    })
    expect(bad.validateSync()).toBeDefined()
    const update = vi.spyOn(GitHubSyncProjectStates, 'updateOne')
    update.mockResolvedValue({
      acknowledged: true,
      modifiedCount: 1,
      matchedCount: 1,
      upsertedCount: 0,
      upsertedId: null,
    })
    try {
      const projectId = journal.intent.projectId
      expect(
        await store.claimStructuralPull(projectId, baseline, first, claimTime)
      ).toBe(false)
      expect(
        await store.claimStructuralPull(
          projectId,
          { ...baseline, delegationRevision: ticketB },
          journal,
          claimTime
        )
      ).toBe(false)
      expect(
        await store.claimStructuralPull(projectId, baseline, journal, claimTime)
      ).toBe(true)
      expect(
        await store.advanceStructuralPull(
          projectId,
          baseline,
          journal,
          complete,
          claimTime
        )
      ).toBe(false)
      expect(
        await store.advanceStructuralPull(
          projectId,
          baseline,
          journal,
          first,
          claimTime
        )
      ).toBe(true)
      expect(
        await store.finishStructuralPull(
          projectId,
          baseline,
          complete,
          claimTime
        )
      ).toBe(false)
      expect(
        await store.finishStructuralPull(projectId, baseline, sealed, claimTime)
      ).toBe(true)
      // The spy's inferred overload is updateOne(update); the invoked model
      // overload is updateOne(filter, update, options). Keep the captured
      // arguments typed as an explicit tuple.
      const calls =
        /** @type {Array<[Record<string, unknown>, unknown, unknown]>} */ (
          /** @type {unknown} */ (update.mock.calls)
        )
      const [filter, write] = calls[1]
      expect(filter).toMatchObject({
        'pendingPull.structural': journal,
        'pendingPull.mixed': { $exists: false },
        'pendingPull.recovery': { $exists: false },
        'pendingPull.verified': { $exists: false },
        'pendingPull.startedAt': claimTime,
      })
      expect(write).toEqual({ $set: { 'pendingPull.structural': first } })
      expect(
        GitHubSyncProjectStates.findOne(filter).cast()['pendingPull.structural']
      ).toEqual(journal)
      expect(calls[2][1]).toEqual({
        $set: {
          lastSyncCommit: terminal.remoteCommit,
          lastSyncVersion: terminal.historyVersion,
        },
        $unset: { pendingPull: '' },
      })
      expect(
        await store.abortPreparedStructuralPull(
          projectId,
          baseline,
          first,
          claimTime
        )
      ).toBe(false)
      expect(
        await store.abortPreparedStructuralPull(
          projectId,
          baseline,
          journal,
          claimTime
        )
      ).toBe(true)
      expect(calls[3][1]).toEqual({ $unset: { pendingPull: '' } })
      expect(calls[2][2]).toMatchObject({
        writeConcern: { w: 'majority' },
      })
      const rotated = { ...baseline, delegationRevision: ticketB }
      const confirmed = confirmStructuralPullStep(first, receiptA)
      assert(confirmed)
      expect(
        await store.advanceStructuralPull(
          projectId,
          rotated,
          first,
          confirmed,
          claimTime
        )
      ).toBe(false)
      expect(
        await store.advanceStructuralPullRecovery(
          projectId,
          rotated,
          journal,
          first,
          claimTime
        )
      ).toBe(false)
      expect(
        await store.advanceStructuralPullRecovery(
          projectId,
          rotated,
          first,
          confirmed,
          claimTime
        )
      ).toBe(true)
      expect(calls[4][0].delegationRevision).toBe(ticketB)
      expect(
        await store.finishStructuralPull(projectId, rotated, sealed, claimTime)
      ).toBe(false)
      expect(
        await store.finishStructuralPullRecovery(
          projectId,
          rotated,
          sealed,
          claimTime
        )
      ).toBe(true)
      expect(calls[5][0].delegationRevision).toBe(ticketB)
    } finally {
      update.mockRestore()
    }
  })
})
