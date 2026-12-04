// @ts-check
import { describe, expect, it, vi } from 'vitest'

import {
  gitBlobSha,
  gitTreeSha,
  maxSnapshotBlobBytes,
  snapshotContentDigest,
} from '../../app/src/GitHubAppSnapshotReader.mjs'
import {
  planDelegatedStructuralPull,
  expandStructuralPullFolders,
  maxStructuralScheduleSteps,
  verifyStructuralPullBlobs,
} from '../../app/src/GitHubDelegatedStructuralPullPlan.mjs'

const baseCommit = 'a'.repeat(40)
const remoteCommit = 'b'.repeat(40)
const docId = 'c'.repeat(24)
const fileId = 'd'.repeat(24)
const otherId = 'e'.repeat(24)
const hashText = (/** @type {string} */ text) => gitBlobSha(Buffer.from(text))
const image = Buffer.from([0, 1, 2, 255])

/** @typedef {import('../../app/src/GitHubAppSnapshotReader.mjs').SnapshotTreeEntry} TreeEntry */
/** @param {string} path @param {string | Buffer} content @param {string} [mode] @returns {TreeEntry} */
function blob(path, content, mode = '100644') {
  return {
    path,
    type: 'blob',
    mode,
    sha: gitBlobSha(Buffer.from(content)),
  }
}

/** @param {TreeEntry[]} leaves */
function tree(leaves) {
  const dirs = new Set()
  for (const { path } of leaves) {
    for (
      let slash = path.lastIndexOf('/');
      slash >= 0;
      slash = path.lastIndexOf('/', slash - 1)
    )
      dirs.add(path.slice(0, slash))
  }
  const entries = [
    ...leaves,
    ...[...dirs].map(path => ({
      path,
      type: /** @type {const} */ ('tree'),
      mode: '040000',
      sha: '0'.repeat(40),
    })),
  ]
  for (const entry of entries) {
    if (entry.type !== 'tree') continue
    const prefix = entry.path + '/'
    const sha = gitTreeSha(
      entries
        .filter(child => child.path.startsWith(prefix))
        .map(child => ({ ...child, path: child.path.slice(prefix.length) })),
      false
    )
    if (!sha) throw new Error('Bad synthetic directory')
    entry.sha = sha
  }
  return entries
}

/** @param {TreeEntry[]} base @param {TreeEntry[]} remote @param {Map<string, unknown>} targets */
function fixture(base, remote, targets) {
  const baseTree = tree(base)
  const remoteTree = tree(remote)
  const history = Object.fromEntries(
    base.map(({ path, sha }) => [path, { data: { hash: sha } }])
  )
  return {
    checkpoint: { baseCommit, baseVersion: 12, currentVersion: 12 },
    git: {
      baseCommit,
      remoteCommit,
      fastForward: true,
      base: baseTree,
      remote: remoteTree,
    },
    treeHeads: {
      base: gitTreeSha(baseTree, true),
      remote: gitTreeSha(remoteTree, true),
    },
    previousHistory: history,
    currentHistory: { ...history },
    targets,
  }
}

function mainFixture() {
  const base = [
    blob('main.tex', 'old'),
    blob('fig.png', image),
    blob('old.tex', 'retire'),
    blob('copy.tex', 'same bytes'),
    blob('unchanged.txt', 'keep'),
  ]
  const remote = [
    blob('main.tex', 'new'),
    blob('fig.png', image),
    blob('nested/moved.tex', 'same bytes'),
    blob('nested/new.png', Buffer.from([1, 0, 2])),
    blob('unchanged.txt', 'keep'),
  ]
  return fixture(
    base,
    remote,
    new Map([
      ['/main.tex', { docId, version: 5, contentHash: hashText('old') }],
      [
        '/old.tex',
        { docId: otherId, version: 2, contentHash: hashText('retire') },
      ],
      ['/copy.tex', { fileId, rev: 11 }],
      ['/nested/moved.tex', null],
      ['/nested/new.png', null],
    ])
  )
}

describe('delegated structural pull plan (not a mutation authorization)', () => {
  it('proves complete source and result and emits a deterministic identity-bound delta', () => {
    const input = mainFixture()
    const result = planDelegatedStructuralPull(input)
    expect(result.kind).toBe('planned')
    if (result.kind !== 'planned') throw new Error('Expected plan')
    expect(result.plan.steps).toEqual([
      {
        kind: 'delete',
        path: 'old.tex',
        before: blob('old.tex', 'retire'),
        target: {
          kind: 'document',
          docId: otherId,
          version: 2,
          contentHash: hashText('retire'),
        },
      },
      {
        kind: 'move',
        path: 'copy.tex',
        before: blob('copy.tex', 'same bytes'),
        after: blob('nested/moved.tex', 'same bytes'),
        target: { kind: 'file', fileId, rev: 11 },
        destination: { kind: 'vacant' },
      },
      {
        kind: 'replace',
        path: 'main.tex',
        before: blob('main.tex', 'old'),
        after: blob('main.tex', 'new'),
        target: {
          kind: 'document',
          docId,
          version: 5,
          contentHash: hashText('old'),
        },
      },
      {
        kind: 'add',
        path: 'nested/new.png',
        after: blob('nested/new.png', Buffer.from([1, 0, 2])),
        target: { kind: 'vacant' },
      },
    ])
    expect(result.plan.baseContentDigest).toEqual(
      snapshotContentDigest(
        new Map(
          input.git.base
            .filter(entry => entry.type === 'blob')
            .map(entry => [entry.path, entry.sha])
        )
      )
    )
    expect(result.plan.remoteContentDigest).toEqual(
      snapshotContentDigest(
        new Map(
          input.git.remote
            .filter(entry => entry.type === 'blob')
            .map(entry => [entry.path, entry.sha])
        )
      )
    )
    expect(result.plan.baseTreeSha).toBe(input.treeHeads.base)
    expect(result.plan.remoteTreeSha).toBe(input.treeHeads.remote)
    input.git.base.reverse()
    input.git.remote.reverse()
    input.targets = new Map([...input.targets].reverse())
    expect(planDelegatedStructuralPull(input)).toEqual(result)
  })

  it('requires complete saved history, a clean current checkpoint and pinned tree identities', () => {
    const input = mainFixture()
    delete input.previousHistory['unchanged.txt']
    expect(planDelegatedStructuralPull(input)).toEqual({
      kind: 'refused',
      reason: 'base-unproven',
    })
    const dirty = mainFixture()
    dirty.currentHistory['unchanged.txt'] = {
      data: { hash: hashText('different') },
    }
    expect(planDelegatedStructuralPull(dirty)).toEqual({
      kind: 'refused',
      reason: 'local-changed',
    })
    const wrongTree = mainFixture()
    wrongTree.treeHeads.remote = '0'.repeat(40)
    expect(planDelegatedStructuralPull(wrongTree)).toEqual({
      kind: 'refused',
      reason: 'tree-unproven',
    })
  })

  it('denies stale identity or missing explicit vacancy, never guesses an absent target', () => {
    const missing = mainFixture()
    missing.targets.delete('/nested/new.png')
    expect(planDelegatedStructuralPull(missing)).toEqual({
      kind: 'refused',
      reason: 'target-unproven',
    })
    const stale = mainFixture()
    stale.targets.set('/main.tex', {
      docId,
      version: 5,
      contentHash: hashText('wrong'),
    })
    expect(planDelegatedStructuralPull(stale)).toEqual({
      kind: 'refused',
      reason: 'target-unproven',
    })
    const occupied = mainFixture()
    occupied.targets.set('/nested/new.png', { fileId, rev: 2 })
    expect(planDelegatedStructuralPull(occupied)).toEqual({
      kind: 'refused',
      reason: 'target-unproven',
    })
  })

  it('does not infer rename identity from duplicate-content or changed-content pairs', () => {
    const input = fixture(
      [blob('old.tex', 'same'), blob('keep.tex', 'same')],
      [blob('new.tex', 'same'), blob('keep.tex', 'same')],
      new Map([
        ['/old.tex', { docId, version: 1, contentHash: hashText('same') }],
        ['/new.tex', null],
      ])
    )
    const result = planDelegatedStructuralPull(input)
    expect(result.kind).toBe('planned')
    if (result.kind !== 'planned') throw new Error('Expected plan')
    expect(result.plan.steps.map(step => step.kind)).toEqual(['delete', 'add'])
    const changed = fixture(
      [blob('old.tex', 'old')],
      [blob('new.tex', 'new')],
      new Map([
        ['/old.tex', { docId, version: 1, contentHash: hashText('old') }],
        ['/new.tex', null],
      ])
    )
    const renamed = planDelegatedStructuralPull(changed)
    expect(renamed.kind).toBe('planned')
    if (renamed.kind !== 'planned') throw new Error('Expected plan')
    expect(renamed.plan.steps.map(step => step.kind)).toEqual(['delete', 'add'])
  })

  it('refuses protected, unrepresentable, mode-changing, case-colliding and ancestor-transition paths', () => {
    const base = [blob('main.tex', 'a')]
    const target = new Map([
      ['/main.tex', { docId, version: 1, contentHash: hashText('a') }],
    ])
    for (const [path, reason] of [
      ['.github/workflows/ci.yml', 'protected-path'],
      ['odd*/bad.tex', 'unsafe-path'],
      ['Main.tex', 'case-collision'],
      ['main.tex/nested.tex', 'ancestor-transition'],
    ]) {
      expect(
        planDelegatedStructuralPull(
          fixture(
            base,
            [blob(path, 'b')],
            new Map([...target, ['/' + path, null]])
          )
        )
      ).toEqual({ kind: 'refused', reason })
    }
    expect(
      planDelegatedStructuralPull(
        fixture(base, [blob('main.tex', 'b', '100755')], target)
      )
    ).toEqual({ kind: 'refused', reason: 'unsupported-mode' })
  })

  it('plans an existing binary replacement with exact file identity and preserves a unique doc move', () => {
    const beforeImage = Buffer.from([0, 1])
    const afterImage = Buffer.from([0, 255])
    const input = fixture(
      [blob('image.png', beforeImage), blob('main.tex', 'root')],
      [blob('image.png', afterImage), blob('nested/main.tex', 'root')],
      new Map([
        ['/image.png', { fileId, rev: 19 }],
        ['/main.tex', { docId, version: 2, contentHash: hashText('root') }],
        ['/nested/main.tex', null],
      ])
    )
    const result = planDelegatedStructuralPull(input)
    expect(result.kind).toBe('planned')
    if (result.kind !== 'planned') throw new Error('Expected plan')
    expect(result.plan.steps).toEqual([
      {
        kind: 'move',
        path: 'main.tex',
        before: blob('main.tex', 'root'),
        after: blob('nested/main.tex', 'root'),
        target: {
          kind: 'document',
          docId,
          version: 2,
          contentHash: hashText('root'),
        },
        destination: { kind: 'vacant' },
      },
      {
        kind: 'replace',
        path: 'image.png',
        before: blob('image.png', beforeImage),
        after: blob('image.png', afterImage),
        target: { kind: 'file', fileId, rev: 19 },
      },
    ])
  })

  it('refuses special Git objects, cross-snapshot directory aliases, duplicate target IDs and reverse ancestor exchange', () => {
    const duplicateId = mainFixture()
    duplicateId.targets.set('/old.tex', {
      docId,
      version: 2,
      contentHash: hashText('retire'),
    })
    expect(planDelegatedStructuralPull(duplicateId)).toEqual({
      kind: 'refused',
      reason: 'target-unproven',
    })
    const symlink = fixture(
      [],
      [blob('link', 'target', '120000')],
      new Map([['/link', null]])
    )
    expect(planDelegatedStructuralPull(symlink)).toEqual({
      kind: 'refused',
      reason: 'unsupported-snapshot',
    })
    const modeOnly = fixture(
      [blob('main.tex', 'same')],
      [blob('main.tex', 'same', '100755')],
      new Map([
        ['/main.tex', { docId, version: 2, contentHash: hashText('same') }],
      ])
    )
    expect(planDelegatedStructuralPull(modeOnly)).toEqual({
      kind: 'refused',
      reason: 'unsupported-mode',
    })
    const alias = fixture(
      [blob('fig/one.png', image)],
      [blob('Fig/two.png', image)],
      new Map([
        ['/fig/one.png', { fileId, rev: 2 }],
        ['/Fig/two.png', null],
      ])
    )
    expect(planDelegatedStructuralPull(alias)).toEqual({
      kind: 'refused',
      reason: 'case-collision',
    })
    const reverse = fixture(
      [blob('src/main.tex', 'old')],
      [blob('src', 'new')],
      new Map([
        ['/src/main.tex', { docId, version: 2, contentHash: hashText('old') }],
        ['/src', null],
      ])
    )
    expect(planDelegatedStructuralPull(reverse)).toEqual({
      kind: 'refused',
      reason: 'ancestor-transition',
    })
  })

  it('accepts an exact no-op tree and refuses unbounded structural sets', () => {
    const unchanged = blob('script.sh', 'keep', '100755')
    const noOp = fixture([unchanged], [unchanged], new Map())
    noOp.git.remoteCommit = baseCommit
    expect(planDelegatedStructuralPull(noOp)).toMatchObject({
      kind: 'planned',
      plan: { steps: [] },
    })
    const mismatch = fixture(
      [],
      [blob('new.tex', 'new')],
      new Map([['/new.tex', null]])
    )
    mismatch.git.remoteCommit = baseCommit
    expect(planDelegatedStructuralPull(mismatch)).toEqual({
      kind: 'refused',
      reason: 'tree-unproven',
    })
    const entries = Array.from({ length: 9 }, (_, i) =>
      blob('file' + i + '.tex', String(i))
    )
    const targets = new Map(entries.map(entry => ['/' + entry.path, null]))
    expect(planDelegatedStructuralPull(fixture([], entries, targets))).toEqual({
      kind: 'refused',
      reason: 'path-limit',
    })
  })

  it('enforces the aggregate byte limit before requesting another immutable blob', async () => {
    const contents = new Map(
      Array.from({ length: 5 }, (_, i) => [
        'asset' + i + '.bin',
        Buffer.alloc(maxSnapshotBlobBytes, i),
      ])
    )
    const entries = [...contents].map(([path, bytes]) => blob(path, bytes))
    const targets = new Map(entries.map(entry => ['/' + entry.path, null]))
    const result = planDelegatedStructuralPull(fixture([], entries, targets))
    if (result.kind !== 'planned') throw new Error('Expected plan')
    const read = vi.fn(async (/** @type {TreeEntry} */ entry) => {
      const bytes = contents.get(entry.path)
      if (!bytes) throw new Error('Missing synthetic blob')
      return bytes
    })
    expect(await verifyStructuralPullBlobs(result.plan, read)).toEqual({
      kind: 'refused',
      reason: 'blob-unproven',
    })
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('reads only planned incoming blobs, checks exact hashes and keeps byte bounds', async () => {
    const result = planDelegatedStructuralPull(mainFixture())
    if (result.kind !== 'planned') throw new Error('Expected plan')
    const read = vi.fn(
      async (/** @type {TreeEntry} */ entry, /** @type {number} */ limit) => {
        expect(limit).toBeLessThanOrEqual(maxSnapshotBlobBytes)
        return entry.path === 'main.tex'
          ? Buffer.from('new')
          : Buffer.from([1, 0, 2])
      }
    )
    expect(await verifyStructuralPullBlobs(result.plan, read)).toEqual({
      kind: 'verified',
      totalBytes: 6,
      blobs: [
        { path: 'main.tex', sha: hashText('new'), bytes: 3 },
        {
          path: 'nested/new.png',
          sha: gitBlobSha(Buffer.from([1, 0, 2])),
          bytes: 3,
        },
      ],
    })
    expect(read.mock.calls.map(([entry]) => entry.path)).toEqual([
      'main.tex',
      'nested/new.png',
    ])
    expect(
      await verifyStructuralPullBlobs(result.plan, async () =>
        Buffer.from('wrong')
      )
    ).toEqual({ kind: 'refused', reason: 'blob-unproven' })
    expect(
      await verifyStructuralPullBlobs(result.plan, async () =>
        Buffer.alloc(maxSnapshotBlobBytes + 1)
      )
    ).toEqual({ kind: 'refused', reason: 'blob-unproven' })
  })
})

describe('structural pull folder schedule', () => {
  const rootId = '1'.repeat(24)
  const outerId = '2'.repeat(24)

  /** @param {ReturnType<typeof fixture>} input */
  function plan(input) {
    const result = planDelegatedStructuralPull(input)
    if (result.kind !== 'planned') throw new Error('Expected leaf plan')
    return result.plan
  }

  /** @param {ReturnType<typeof fixture>} input */
  function baseLeaves(input) {
    return input.git.base
      .filter(entry => entry.type === 'blob')
      .map(({ path, sha }) => ({ path, sha }))
  }

  it('inserts an exact missing parent before the move, then shares its confirmed ordinal with the add', () => {
    const input = mainFixture()
    const leafPlan = plan(input)
    const result = expandStructuralPullFolders(
      leafPlan,
      [{ path: '', folderId: rootId }],
      baseLeaves(input)
    )
    expect(result).toEqual({
      kind: 'planned',
      plan: {
        ...leafPlan,
        format: 2,
        steps: [
          {
            ...leafPlan.steps[0],
            parent: { kind: 'existing', path: '', folderId: rootId },
          },
          {
            kind: 'add-folder',
            path: 'nested',
            parent: { kind: 'existing', path: '', folderId: rootId },
          },
          {
            ...leafPlan.steps[1],
            parent: { kind: 'existing', path: '', folderId: rootId },
            destinationParent: { kind: 'created', path: 'nested', ordinal: 1 },
          },
          {
            ...leafPlan.steps[2],
            parent: { kind: 'existing', path: '', folderId: rootId },
          },
          {
            ...leafPlan.steps[3],
            parent: { kind: 'created', path: 'nested', ordinal: 1 },
          },
        ],
      },
    })
    expect(
      expandStructuralPullFolders(
        leafPlan,
        [{ path: '', folderId: rootId }],
        baseLeaves(input).reverse()
      )
    ).toEqual(result)
  })

  it('binds a deep parent chain to the explicitly existing empty ancestor by earlier ordinals', () => {
    const input = fixture(
      [blob('main.tex', 'base')],
      [
        blob('main.tex', 'base'),
        blob('outer/inner/deep/a.tex', 'a'),
        blob('outer/inner/deep/b.tex', 'b'),
      ],
      new Map([
        ['/outer/inner/deep/a.tex', null],
        ['/outer/inner/deep/b.tex', null],
      ])
    )
    const leafPlan = plan(input)
    const folders = [
      { path: 'outer', folderId: outerId },
      { path: '', folderId: rootId },
    ]
    const result = expandStructuralPullFolders(
      leafPlan,
      folders,
      baseLeaves(input)
    )
    expect(result).toEqual({
      kind: 'planned',
      plan: {
        ...leafPlan,
        format: 2,
        steps: [
          {
            kind: 'add-folder',
            path: 'outer/inner',
            parent: { kind: 'existing', path: 'outer', folderId: outerId },
          },
          {
            kind: 'add-folder',
            path: 'outer/inner/deep',
            parent: { kind: 'created', path: 'outer/inner', ordinal: 0 },
          },
          {
            ...leafPlan.steps[0],
            parent: { kind: 'created', path: 'outer/inner/deep', ordinal: 1 },
          },
          {
            ...leafPlan.steps[1],
            parent: { kind: 'created', path: 'outer/inner/deep', ordinal: 1 },
          },
        ],
      },
    })
    expect(
      expandStructuralPullFolders(
        leafPlan,
        folders.reverse(),
        baseLeaves(input)
      )
    ).toEqual(result)
  })

  it('refuses incomplete live topology even for an unchanged base leaf', () => {
    const input = fixture(
      [blob('known/deep/file.tex', 'base')],
      [blob('known/deep/file.tex', 'base'), blob('new.tex', 'new')],
      new Map([['/new.tex', null]])
    )
    const leafPlan = plan(input)
    expect(
      expandStructuralPullFolders(
        leafPlan,
        [
          { path: '', folderId: rootId },
          { path: 'known', folderId: outerId },
        ],
        baseLeaves(input)
      )
    ).toEqual({ kind: 'refused', reason: 'folder-unproven' })
    expect(
      expandStructuralPullFolders(
        leafPlan,
        [
          { path: '', folderId: rootId },
          { path: 'known/deep', folderId: outerId },
        ],
        baseLeaves(input)
      )
    ).toEqual({ kind: 'refused', reason: 'folder-unproven' })
    expect(
      expandStructuralPullFolders(
        leafPlan,
        [{ path: '', folderId: rootId }],
        []
      )
    ).toEqual({ kind: 'refused', reason: 'base-unproven' })
  })

  it('rejects exact cross-kind vacancy or folded aliases in untracked live folders', () => {
    const input = mainFixture()
    const leafPlan = plan(input)
    const root = { path: '', folderId: rootId }
    expect(
      expandStructuralPullFolders(
        leafPlan,
        [root, { path: 'NESTED', folderId: outerId }],
        baseLeaves(input)
      )
    ).toEqual({ kind: 'refused', reason: 'case-collision' })
    expect(
      expandStructuralPullFolders(
        leafPlan,
        [
          root,
          { path: 'nested', folderId: outerId },
          { path: 'nested/new.png', folderId: '3'.repeat(24) },
        ],
        baseLeaves(input)
      )
    ).toEqual({ kind: 'refused', reason: 'ancestor-transition' })
    expect(
      expandStructuralPullFolders(
        leafPlan,
        [root, { path: 'main.tex', folderId: outerId }],
        baseLeaves(input)
      )
    ).toEqual({ kind: 'refused', reason: 'ancestor-transition' })
  })

  it('rejects duplicate folder identities, duplicate paths, or absent root instead of inventing parents', () => {
    const input = mainFixture()
    const leafPlan = plan(input)
    const root = { path: '', folderId: rootId }
    for (const folders of [
      [{ path: 'nested', folderId: outerId }],
      [root, { path: 'nested', folderId: rootId }],
      [
        root,
        { path: 'nested', folderId: outerId },
        { path: 'nested', folderId: '3'.repeat(24) },
      ],
    ])
      expect(
        expandStructuralPullFolders(leafPlan, folders, baseLeaves(input))
      ).toEqual({ kind: 'refused', reason: 'folder-unproven' })
  })

  it('caps the expanded schedule and never creates a protected missing ancestor', () => {
    const root = [{ path: '', folderId: rootId }]
    const tooDeep =
      Array.from(
        { length: maxStructuralScheduleSteps },
        (_, i) => 'd' + i
      ).join('/') + '/file.tex'
    const deep = fixture(
      [blob('main.tex', 'base')],
      [blob('main.tex', 'base'), blob(tooDeep, 'new')],
      new Map([['/' + tooDeep, null]])
    )
    expect(
      expandStructuralPullFolders(plan(deep), root, baseLeaves(deep))
    ).toEqual({ kind: 'refused', reason: 'path-limit' })
    const protectedAncestor = fixture(
      [blob('main.tex', 'base')],
      [blob('main.tex', 'base'), blob('.github/readme.md', 'new')],
      new Map([['/.github/readme.md', null]])
    )
    expect(
      expandStructuralPullFolders(
        plan(protectedAncestor),
        root,
        baseLeaves(protectedAncestor)
      )
    ).toEqual({ kind: 'refused', reason: 'protected-path' })
  })

  it('reuses immutable blob verification and never requests content for a folder step', async () => {
    const input = fixture(
      [blob('main.tex', 'base')],
      [blob('main.tex', 'base'), blob('new-dir/new.tex', 'new')],
      new Map([['/new-dir/new.tex', null]])
    )
    const expanded = expandStructuralPullFolders(
      plan(input),
      [{ path: '', folderId: rootId }],
      baseLeaves(input)
    )
    if (expanded.kind !== 'planned') throw new Error('Expected expanded plan')
    const read = vi.fn(async () => Buffer.from('new'))
    expect(await verifyStructuralPullBlobs(expanded.plan, read)).toEqual({
      kind: 'verified',
      totalBytes: 3,
      blobs: [{ path: 'new-dir/new.tex', sha: hashText('new'), bytes: 3 }],
    })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('rejects a stale or edited leaf plan rather than expanding a different remote digest', () => {
    const input = mainFixture()
    const leafPlan = plan(input)
    expect(
      expandStructuralPullFolders(
        { ...leafPlan, steps: leafPlan.steps.slice(0, -1) },
        [{ path: '', folderId: rootId }],
        baseLeaves(input)
      )
    ).toEqual({ kind: 'refused', reason: 'tree-unproven' })
  })
})
