// @ts-check
import assert from 'node:assert/strict'
import { Types } from 'mongoose'
import { describe, expect, it, vi } from 'vitest'
import {
  createScheduledStructuralPullJournal,
  readScheduledStructuralPullJournal,
  dispatchScheduledStructuralPullStep,
  confirmScheduledStructuralPullStep,
  sealScheduledStructuralPullJournal,
  isScheduledStructuralPullTransition,
  scheduledStructuralPullPrefixDigest,
} from '../../app/src/GitHubStructuralPullScheduleEvidence.mjs'
import {
  readStoredStructuralPullJournal,
  isStoredStructuralPullTransition,
} from '../../app/src/GitHubStructuralPullJournal.mjs'

vi.mock('../../../../app/src/infrastructure/Mongoose.mjs', async () => ({
  default: (await import('mongoose')).default,
}))
const root = '1'.repeat(24)
const firstId = '2'.repeat(24)
const secondId = '3'.repeat(24)
const docId = '4'.repeat(24)
const uuid = 'b76a11a0-45f1-4a6b-9fac-5f0505113ec5'
const tickets = [
  '8a568b76-edd5-4a94-9579-fa135c3175e2',
  '4a278cab-a018-4f24-95c2-69c407c34cfa',
  '0ea8cd7e-3ede-45c7-907a-87fa598d07d5',
]
const base = 'a'.repeat(40)
const next = 'b'.repeat(40)
const blob = 'c'.repeat(40)
const baseDigest = 'd'.repeat(64)
const nextDigest = 'e'.repeat(64)
const now = new Date('2026-12-04T00:00:00Z')
function intent() {
  return {
    attemptId: uuid,
    projectId: '5'.repeat(24),
    editorId: '6'.repeat(24),
    linkId: '7'.repeat(24),
    grant: {
      ownerId: '8'.repeat(24),
      ownershipRevision: null,
      connectionGeneration: uuid,
    },
    scope: {
      repoId: 1,
      repoFullName: 'owner/repo',
      defaultBranchName: 'main',
      installationId: 2,
      revision: uuid,
    },
    baseStructureVersion: 10,
    stepHistoryDigests: [baseDigest, baseDigest, nextDigest],
    plan: {
      format: 2,
      checkpoint: { baseCommit: base, remoteCommit: next, baseVersion: 5 },
      baseTreeSha: base,
      remoteTreeSha: next,
      baseContentDigest: baseDigest,
      remoteContentDigest: nextDigest,
      steps: [
        {
          kind: 'add-folder',
          path: 'chapter',
          parent: { kind: 'existing', path: '', folderId: root },
        },
        {
          kind: 'add-folder',
          path: 'chapter/sub',
          parent: { kind: 'created', path: 'chapter', ordinal: 0 },
        },
        {
          kind: 'add',
          path: 'chapter/sub/new.tex',
          after: {
            path: 'chapter/sub/new.tex',
            type: 'blob',
            mode: '100644',
            sha: blob,
          },
          target: { kind: 'vacant' },
          parent: { kind: 'created', path: 'chapter/sub', ordinal: 1 },
        },
      ],
    },
    resultKinds: ['folder', 'folder', 'document'],
  }
}
const candidates = [
  {
    action: 'add-folder',
    path: 'chapter',
    entityKind: 'folder',
    entityId: firstId,
    parentId: root,
    structureVersionBefore: 10,
  },
  {
    action: 'add-folder',
    path: 'chapter/sub',
    entityKind: 'folder',
    entityId: secondId,
    parentId: firstId,
    structureVersionBefore: 11,
  },
  {
    action: 'add',
    path: 'chapter/sub/new.tex',
    entityKind: 'document',
    entityId: docId,
    parentId: secondId,
    contentHash: blob,
    structureVersionBefore: 12,
  },
]
const effects = [
  {
    kind: 'folder',
    path: 'chapter',
    folderId: firstId,
    parentId: root,
    empty: true,
  },
  {
    kind: 'folder',
    path: 'chapter/sub',
    folderId: secondId,
    parentId: firstId,
    empty: true,
  },
  {
    kind: 'document',
    path: 'chapter/sub/new.tex',
    docId,
    parentId: secondId,
    contentHash: blob,
    version: 0,
  },
]
const receipts = effects.map((effect, index) => ({
  ticketId: tickets[index],
  structureVersion: 11 + index,
  historyVersion: index === 2 ? 6 : 5,
  historyDigest: index === 2 ? nextDigest : baseDigest,
  effect,
}))
const observedTerminal = {
  structureVersion: 13,
  historyVersion: 6,
  historyDigest: nextDigest,
  remoteCommit: next,
  remoteTreeSha: next,
  effects: effects.map(({ empty: _empty, ...other }) => other),
}
function prepared() {
  return createScheduledStructuralPullJournal(intent())
}
function complete() {
  let journal = prepared()
  for (let i = 0; i < candidates.length; i++) {
    journal = dispatchScheduledStructuralPullStep(
      journal,
      tickets[i],
      now,
      candidates[i]
    )
    assert(journal)
    journal = confirmScheduledStructuralPullStep(journal, receipts[i])
    assert(journal)
  }
  return journal
}

describe('versioned ordered structural folder evidence', function () {
  it('resolves a created parent only through its earlier exact confirmed folder ticket', function () {
    const initial = prepared()
    assert(initial)
    const first = dispatchScheduledStructuralPullStep(
      initial,
      tickets[0],
      now,
      candidates[0]
    )
    assert(first)
    expect(
      dispatchScheduledStructuralPullStep(first, tickets[1], now, candidates[1])
    ).toBeNull()
    expect(
      confirmScheduledStructuralPullStep(first, {
        ...receipts[0],
        effect: { ...effects[0], empty: false },
      })
    ).toBeNull()
    expect(
      confirmScheduledStructuralPullStep(first, {
        ...receipts[0],
        structureVersion: 10,
      })
    ).toBeNull()
    expect(
      confirmScheduledStructuralPullStep(first, {
        ...receipts[0],
        historyDigest: nextDigest,
      })
    ).toBeNull()
    const settled = confirmScheduledStructuralPullStep(first, receipts[0])
    assert(settled)
    expect(
      dispatchScheduledStructuralPullStep(settled, tickets[1], now, {
        ...candidates[1],
        parentId: root,
      })
    ).toBeNull()
    expect(
      dispatchScheduledStructuralPullStep(settled, tickets[1], now, {
        ...candidates[1],
        entityId: firstId,
      })
    ).toBeNull()
    expect(
      dispatchScheduledStructuralPullStep(
        settled,
        tickets[1],
        now,
        candidates[1]
      )
    ).not.toBeNull()
  })

  it('seals final folder identity and topology after descendants, not original emptiness', function () {
    const journal = complete()
    assert(journal)
    expect(
      journal.dispatches.every(dispatch => !Object.hasOwn(dispatch, 'executor'))
    ).toBe(true)
    for (const changed of [
      { ...observedTerminal, structureVersion: 12 },
      {
        ...observedTerminal,
        effects: [
          { ...observedTerminal.effects[0], folderId: secondId },
          ...observedTerminal.effects.slice(1),
        ],
      },
      { ...observedTerminal, effects: observedTerminal.effects.slice(1) },
    ]) {
      expect(sealScheduledStructuralPullJournal(journal, changed)).toBeNull()
    }
    const sealed = sealScheduledStructuralPullJournal(journal, observedTerminal)
    assert(sealed)
    expect(readScheduledStructuralPullJournal(sealed)).toEqual(sealed)
    expect(readStoredStructuralPullJournal(sealed)).toEqual(sealed)
    expect(isScheduledStructuralPullTransition(journal, sealed)).toBe(true)
    expect(isScheduledStructuralPullTransition(prepared(), sealed)).toBe(false)
    expect(sealed.verified?.proofDigest).toMatch(/^[a-f0-9]{64}$/)
  })

  it('refuses phantom/forward parents, duplicate existing identities and unused folders before claim', function () {
    const value = intent()
    for (const invalidParent of [
      { kind: 'created', path: 'chapter/sub', ordinal: 1 },
      { kind: 'created', path: 'chapter', ordinal: 2 },
      { kind: 'existing', path: 'chapter', folderId: root },
      { kind: 'existing', path: '', folderId: root },
    ]) {
      expect(
        createScheduledStructuralPullJournal({
          ...value,
          plan: {
            ...value.plan,
            steps: [
              value.plan.steps[0],
              { ...value.plan.steps[1], parent: invalidParent },
              value.plan.steps[2],
            ],
          },
        })
      ).toBeNull()
    }
    expect(
      createScheduledStructuralPullJournal({
        ...value,
        plan: {
          ...value.plan,
          steps: [
            ...value.plan.steps,
            {
              kind: 'add-folder',
              path: 'unused',
              parent: { kind: 'existing', path: '', folderId: root },
            },
          ],
        },
        resultKinds: [...value.resultKinds, 'folder'],
        stepHistoryDigests: [...value.stepHistoryDigests, nextDigest],
      })
    ).toBeNull()
  })
  it('binds a moved leaf to an independently confirmed newly created destination parent', function () {
    const value = intent()
    const plan = createScheduledStructuralPullJournal({
      ...value,
      plan: {
        ...value.plan,
        steps: [
          value.plan.steps[0],
          {
            kind: 'move',
            path: 'old.tex',
            before: {
              path: 'old.tex',
              type: 'blob',
              mode: '100644',
              sha: blob,
            },
            after: {
              path: 'chapter/old.tex',
              type: 'blob',
              mode: '100644',
              sha: blob,
            },
            target: { kind: 'document', docId, version: 4, contentHash: blob },
            destination: { kind: 'vacant' },
            parent: { kind: 'existing', path: '', folderId: root },
            destinationParent: { kind: 'created', path: 'chapter', ordinal: 0 },
          },
        ],
      },
      resultKinds: ['folder', 'document'],
      stepHistoryDigests: [baseDigest, nextDigest],
    })
    const first = dispatchScheduledStructuralPullStep(
      plan,
      tickets[0],
      now,
      candidates[0]
    )
    const folder = confirmScheduledStructuralPullStep(first, receipts[0])
    assert(folder)
    const move = {
      action: 'move',
      path: 'chapter/old.tex',
      sourcePath: 'old.tex',
      entityId: docId,
      entityKind: 'document',
      contentHash: blob,
      parentId: firstId,
      sourceParentId: root,
      priorVersionOrRev: 4,
      structureVersionBefore: 11,
    }
    expect(
      dispatchScheduledStructuralPullStep(folder, tickets[1], now, {
        ...move,
        sourceParentId: firstId,
      })
    ).toBeNull()
    expect(
      dispatchScheduledStructuralPullStep(folder, tickets[1], now, {
        ...move,
        parentId: root,
      })
    ).toBeNull()
    const dispatched = dispatchScheduledStructuralPullStep(
      folder,
      tickets[1],
      now,
      move
    )
    assert(dispatched)
    const effect = {
      kind: 'document',
      path: 'chapter/old.tex',
      docId,
      version: 4,
      contentHash: blob,
      parentId: firstId,
      sourceParentId: root,
      sourceAbsent: 'old.tex',
    }
    const receipt = {
      ticketId: tickets[1],
      structureVersion: 12,
      historyVersion: 6,
      historyDigest: nextDigest,
      effect,
    }
    expect(
      confirmScheduledStructuralPullStep(dispatched, {
        ...receipt,
        effect: { ...effect, docId: secondId },
      })
    ).toBeNull()
    const settled = confirmScheduledStructuralPullStep(dispatched, receipt)
    expect(settled).not.toBeNull()
  })

  it('requires no structure version change for ordinary same-document content replacement', function () {
    const value = intent()
    const prepared = createScheduledStructuralPullJournal({
      ...value,
      plan: {
        ...value.plan,
        steps: [
          {
            kind: 'replace',
            path: 'new.tex',
            before: {
              path: 'new.tex',
              type: 'blob',
              mode: '100644',
              sha: base,
            },
            after: { path: 'new.tex', type: 'blob', mode: '100644', sha: blob },
            target: { kind: 'document', docId, version: 4, contentHash: base },
            parent: { kind: 'existing', path: '', folderId: root },
          },
        ],
      },
      resultKinds: ['document'],
      stepHistoryDigests: [nextDigest],
    })
    const dispatched = dispatchScheduledStructuralPullStep(
      prepared,
      tickets[0],
      now,
      {
        action: 'replace',
        path: 'new.tex',
        entityId: docId,
        entityKind: 'document',
        parentId: root,
        contentHash: blob,
        priorVersionOrRev: 4,
        structureVersionBefore: 10,
      }
    )
    assert(dispatched)
    const receipt = {
      ticketId: tickets[0],
      structureVersion: 10,
      historyVersion: 6,
      historyDigest: nextDigest,
      effect: {
        kind: 'document',
        path: 'new.tex',
        docId,
        version: 5,
        parentId: root,
        contentHash: blob,
      },
    }
    expect(
      confirmScheduledStructuralPullStep(dispatched, {
        ...receipt,
        structureVersion: 11,
      })
    ).toBeNull()
    expect(
      confirmScheduledStructuralPullStep(dispatched, receipt)
    ).not.toBeNull()
  })

  it('admits leaf-only schedules and keeps exact v1/v2 persisted CAS boundaries', async function () {
    const value = intent()
    const leaf = {
      ...value,
      plan: {
        ...value.plan,
        steps: [
          {
            kind: 'add',
            path: 'new.tex',
            after: { path: 'new.tex', type: 'blob', mode: '100644', sha: blob },
            target: { kind: 'vacant' },
            parent: { kind: 'existing', path: '', folderId: root },
          },
        ],
      },
      resultKinds: ['document'],
      stepHistoryDigests: [nextDigest],
    }
    expect(createScheduledStructuralPullJournal(leaf)).not.toBeNull()
    const journal = prepared()
    assert(journal)
    const first = dispatchScheduledStructuralPullStep(
      journal,
      tickets[0],
      now,
      candidates[0]
    )
    assert(first)
    expect(isStoredStructuralPullTransition(journal, first)).toBe(true)
    const { default: store } =
      await import('../../app/src/SyncStateManager.mjs')
    const { GitHubSyncProjectStates } =
      await import('../../app/models/githubSyncProjectStates.mjs')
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
        startedAt: now,
        structural: first,
      },
    })
    expect(model.validateSync()).toBeUndefined()
    expect(
      readStoredStructuralPullJournal(model.toObject().pendingPull?.structural)
    ).toEqual(first)
    const spy = vi.spyOn(GitHubSyncProjectStates, 'updateOne')
    spy.mockResolvedValue({
      acknowledged: true,
      modifiedCount: 1,
      matchedCount: 1,
      upsertedCount: 0,
      upsertedId: null,
    })
    try {
      const projectId = journal.intent.projectId
      expect(
        await store.claimStructuralPull(projectId, baseline, journal, now)
      ).toBe(true)
      expect(
        await store.advanceStructuralPull(
          projectId,
          baseline,
          journal,
          first,
          now
        )
      ).toBe(true)
      const settled = confirmScheduledStructuralPullStep(first, receipts[0])
      assert(settled)
      const rotated = { ...baseline, delegationRevision: tickets[2] }
      expect(
        await store.advanceStructuralPullRecovery(
          projectId,
          rotated,
          journal,
          first,
          now
        )
      ).toBe(false)
      expect(
        await store.advanceStructuralPullRecovery(
          projectId,
          rotated,
          first,
          settled,
          now
        )
      ).toBe(true)
      expect(
        await store.abortPreparedStructuralPull(projectId, baseline, first, now)
      ).toBe(false)
      expect(
        await store.finishStructuralPull(projectId, baseline, settled, now)
      ).toBe(false)
      const sealed = sealScheduledStructuralPullJournal(
        complete(),
        observedTerminal
      )
      assert(sealed)
      expect(
        await store.finishStructuralPull(projectId, baseline, sealed, now)
      ).toBe(true)
      const calls =
        /** @type {Array<[Record<string, unknown>,unknown,unknown]>} */ (
          /** @type {unknown} */ (spy.mock.calls)
        )
      expect(calls[1][0]['pendingPull.structural']).toEqual(journal)
      expect(calls[1][2]).toMatchObject({ writeConcern: { w: 'majority' } })
      expect(calls[2][0].delegationRevision).toBe(tickets[2])
    } finally {
      spy.mockRestore()
    }
  })
  it('attributes only a new owner suffix to the frozen owner and preserves the exact editor prefix', function () {
    const initial = prepared()
    assert(initial)
    const ownerId = initial.intent.grant.ownerId
    const executor = { kind: 'owner-resume', ownerId }
    expect(
      dispatchScheduledStructuralPullStep(
        initial,
        tickets[0],
        now,
        candidates[0],
        executor
      )
    ).toBeNull()
    const first = dispatchScheduledStructuralPullStep(
      initial,
      tickets[0],
      now,
      candidates[0]
    )
    assert(first)
    const prefix = confirmScheduledStructuralPullStep(first, receipts[0])
    assert(prefix)
    expect(scheduledStructuralPullPrefixDigest(prefix)).toMatch(
      /^[a-f0-9]{64}$/
    )
    expect(scheduledStructuralPullPrefixDigest(first)).not.toEqual(
      scheduledStructuralPullPrefixDigest(prefix)
    )
    expect(
      dispatchScheduledStructuralPullStep(
        prefix,
        tickets[1],
        now,
        candidates[1],
        { ...executor, ownerId: root }
      )
    ).toBeNull()
    const resumed = dispatchScheduledStructuralPullStep(
      prefix,
      tickets[1],
      now,
      candidates[1],
      executor
    )
    assert(resumed)
    expect(resumed.dispatches[0]).toEqual(prefix.dispatches[0])
    expect(resumed.dispatches[1].executor).toEqual(executor)
    expect(isStoredStructuralPullTransition(prefix, resumed)).toBe(true)
    expect(scheduledStructuralPullPrefixDigest(resumed)).not.toEqual(
      scheduledStructuralPullPrefixDigest(prefix)
    )
    const settled = confirmScheduledStructuralPullStep(resumed, receipts[1])
    assert(settled)
    expect(
      dispatchScheduledStructuralPullStep(
        settled,
        tickets[2],
        now,
        candidates[2]
      )
    ).toBeNull()
    const last = dispatchScheduledStructuralPullStep(
      settled,
      tickets[2],
      now,
      candidates[2],
      executor
    )
    assert(last)
    const complete = confirmScheduledStructuralPullStep(last, receipts[2])
    const sealed = sealScheduledStructuralPullJournal(
      complete,
      observedTerminal
    )
    assert(sealed)
    expect(readStoredStructuralPullJournal(sealed)).toEqual(sealed)
    expect(
      sealed.dispatches.map(dispatch => dispatch.executor?.ownerId ?? null)
    ).toEqual([null, ownerId, ownerId])
    expect(
      readStoredStructuralPullJournal({
        ...sealed,
        dispatches: sealed.dispatches.map((dispatch, index) =>
          index === 1
            ? { ...dispatch, executor: { ...executor, ownerId: root } }
            : dispatch
        ),
      })
    ).toBeNull()
  })

  it('owner append CAS admits exactly the verified prefix under the unchanged active grant', async function () {
    const initial = prepared()
    assert(initial)
    const { intent } = initial,
      { grant, scope } = intent
    const executor = { kind: 'owner-resume', ownerId: grant.ownerId }
    const first = dispatchScheduledStructuralPullStep(
      initial,
      tickets[0],
      now,
      candidates[0]
    )
    const prefix = confirmScheduledStructuralPullStep(first, receipts[0])
    const resumed = dispatchScheduledStructuralPullStep(
      prefix,
      tickets[1],
      now,
      candidates[1],
      executor
    )
    const settled = confirmScheduledStructuralPullStep(resumed, receipts[1])
    assert(first && prefix && resumed && settled)
    const { default: store } =
      await import('../../app/src/SyncStateManager.mjs')
    const { GitHubSyncProjectStates } =
      await import('../../app/models/githubSyncProjectStates.mjs')
    const baseline = {
      _id: new Types.ObjectId(intent.linkId),
      repoId: scope.repoId,
      repoFullName: scope.repoFullName,
      defaultBranchName: scope.defaultBranchName,
      delegationRevision: scope.revision,
      lastSyncCommit: intent.plan.checkpoint.baseCommit,
      lastSyncVersion: intent.plan.checkpoint.baseVersion,
      delegation: {
        ownerId: grant.ownerId,
        ownershipRevision: grant.ownershipRevision,
        connectionGeneration: grant.connectionGeneration,
        repoId: scope.repoId,
        repoFullName: scope.repoFullName,
        defaultBranchName: scope.defaultBranchName,
        installationId: scope.installationId,
        editorIds: [intent.editorId],
      },
    }
    const model = new GitHubSyncProjectStates({
      ...baseline,
      projectId: intent.projectId,
      pendingPull: {
        attemptId: intent.attemptId,
        editorId: intent.editorId,
        remoteCommit: intent.plan.checkpoint.remoteCommit,
        startedAt: now,
        structural: resumed,
      },
    })
    expect(model.validateSync()).toBeUndefined()
    expect(
      readStoredStructuralPullJournal(model.toObject().pendingPull?.structural)
    ).toEqual(resumed)
    const spy = vi.spyOn(GitHubSyncProjectStates, 'updateOne')
    spy.mockResolvedValue({
      acknowledged: true,
      modifiedCount: 1,
      matchedCount: 1,
      upsertedCount: 0,
      upsertedId: null,
    })
    const projectId = intent.projectId,
      owner = grant.ownerId
    try {
      expect(
        await store.advanceStructuralPull(
          projectId,
          baseline,
          prefix,
          resumed,
          now
        )
      ).toBe(false)
      expect(
        await store.advanceStructuralPullRecovery(
          projectId,
          baseline,
          prefix,
          resumed,
          now
        )
      ).toBe(false)
      expect(
        await store.advanceStructuralPullOwnerResume(
          projectId,
          baseline,
          prefix,
          resumed,
          now,
          owner
        )
      ).toBe(false)
      expect(
        await store.appendStructuralPullOwnerResume(
          projectId,
          baseline,
          initial,
          first,
          now,
          owner
        )
      ).toBe(false)
      expect(
        await store.appendStructuralPullOwnerResume(
          projectId,
          baseline,
          first,
          resumed,
          now,
          owner
        )
      ).toBe(false)
      expect(
        await store.appendStructuralPullOwnerResume(
          projectId,
          baseline,
          prefix,
          resumed,
          now,
          root
        )
      ).toBe(false)
      expect(
        await store.appendStructuralPullOwnerResume(
          projectId,
          { ...baseline, delegation: undefined },
          prefix,
          resumed,
          now,
          owner
        )
      ).toBe(false)
      expect(
        await store.appendStructuralPullOwnerResume(
          projectId,
          { ...baseline, delegationRevision: tickets[2] },
          prefix,
          resumed,
          now,
          owner
        )
      ).toBe(false)
      expect(
        await store.appendStructuralPullOwnerResume(
          projectId,
          {
            ...baseline,
            delegation: {
              ...baseline.delegation,
              connectionGeneration: tickets[2],
            },
          },
          prefix,
          resumed,
          now,
          owner
        )
      ).toBe(false)
      expect(
        await store.appendStructuralPullOwnerResume(
          projectId,
          {
            ...baseline,
            delegation: {
              ...baseline.delegation,
              ownershipRevision: tickets[2],
            },
          },
          prefix,
          resumed,
          now,
          owner
        )
      ).toBe(false)
      expect(spy).not.toHaveBeenCalled()
      expect(
        await store.appendStructuralPullOwnerResume(
          projectId,
          baseline,
          prefix,
          resumed,
          now,
          owner
        )
      ).toBe(true)
      expect(
        await store.advanceStructuralPull(
          projectId,
          baseline,
          resumed,
          settled,
          now
        )
      ).toBe(false)
      expect(
        await store.advanceStructuralPullOwnerResume(
          projectId,
          baseline,
          resumed,
          settled,
          now,
          owner
        )
      ).toBe(true)
      expect(
        await store.advanceStructuralPullRecovery(
          projectId,
          { ...baseline, delegationRevision: tickets[2] },
          resumed,
          settled,
          now
        )
      ).toBe(true)
      const calls =
        /** @type {Array<[Record<string,unknown>,unknown,unknown]>} */ (
          /** @type {unknown} */ (spy.mock.calls)
        )
      expect(calls[0][0]).toMatchObject({
        'pendingPull.structural': prefix,
        delegationRevision: scope.revision,
        'delegation.ownerId': owner,
        'delegation.ownershipRevision': grant.ownershipRevision,
        'delegation.connectionGeneration': grant.connectionGeneration,
        'delegation.repoId': scope.repoId,
        'delegation.repoFullName': scope.repoFullName,
        'delegation.defaultBranchName': scope.defaultBranchName,
        'delegation.installationId': scope.installationId,
        'delegation.editorIds': intent.editorId,
      })
      expect(calls[0][2]).toMatchObject({ writeConcern: { w: 'majority' } })
      expect(calls[2][0].delegationRevision).toBe(tickets[2])

      const last = dispatchScheduledStructuralPullStep(
        settled,
        tickets[2],
        now,
        candidates[2],
        executor
      )
      const completed = confirmScheduledStructuralPullStep(last, receipts[2])
      const sealed = sealScheduledStructuralPullJournal(
        completed,
        observedTerminal
      )
      assert(last && completed && sealed)
      expect(
        await store.appendStructuralPullOwnerResume(
          projectId,
          baseline,
          settled,
          completed,
          now,
          owner
        )
      ).toBe(false)
      expect(
        await store.appendStructuralPullOwnerResume(
          projectId,
          baseline,
          settled,
          last,
          now,
          owner
        )
      ).toBe(true)
      expect(
        await store.advanceStructuralPullOwnerResume(
          projectId,
          baseline,
          last,
          completed,
          now,
          owner
        )
      ).toBe(true)
      expect(
        await store.advanceStructuralPullOwnerResume(
          projectId,
          baseline,
          completed,
          sealed,
          now,
          owner
        )
      ).toBe(true)
      expect(
        await store.finishStructuralPullOwnerResume(
          projectId,
          baseline,
          completed,
          now,
          owner
        )
      ).toBe(false)
      expect(
        await store.finishStructuralPull(projectId, baseline, sealed, now)
      ).toBe(false)
      expect(
        await store.finishStructuralPullOwnerResume(
          projectId,
          { ...baseline, delegationRevision: tickets[2] },
          sealed,
          now,
          owner
        )
      ).toBe(false)
      expect(
        await store.finishStructuralPullOwnerResume(
          projectId,
          baseline,
          sealed,
          now,
          owner
        )
      ).toBe(true)
      expect(
        await store.finishStructuralPullRecovery(
          projectId,
          { ...baseline, delegationRevision: tickets[2] },
          sealed,
          now
        )
      ).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })
})
