// @ts-check
import { describe, expect, it, vi } from 'vitest'

import { gitBlobSha } from '../../app/src/GitHubAppSnapshotReader.mjs'
import { planDelegatedMixedDocuments } from '../../app/src/GitHubDelegatedMixedPlan.mjs'

const root = 'appendix.tex'
const nested = 'appendix/refs.tex'
const script = 'tools.sh'
const baseCommit = 'a'.repeat(40)
const remoteCommit = 'b'.repeat(40)
const projectId = 'c'.repeat(24)
const baseRoot = '10b347dec0277df2175a52046c2867efff44fbcc'
const baseNested = '889d142ec6ea6968e74724c2194c691fa88d7087'
const localRoot = '86e8f1f81216753585e5c65640e3183d004f4055'
const remoteNested = '3c8edb2b1d83d7b2701737ddb465115010c69538'
const scriptHash = '59e3e016b81fcc5e7af61a5ae4ec6e96fb543e78'
const baseDirectory = 'ec3dde9441572d038e4663a614c9128cff6ee2e1'
const remoteDirectory = '8c0069628878c919c5eeec4391b9166778d68467'
const rootDoc = 'd'.repeat(24)
const nestedDoc = 'e'.repeat(24)

/** @param {string} path @param {string} sha @param {string} [mode] */
const blob = (path, sha, mode = '100644') => ({ path, sha, mode, type: 'blob' })
/** @param {string} sha */
const dir = sha => ({ path: 'appendix', sha, mode: '040000', type: 'tree' })

function fixture() {
  return {
    checkpoint: { projectId, baseCommit, baseVersion: 10, currentVersion: 12 },
    treeHeads: {
      base: '394e7a25b645589a25b97232dfcb2bf5eccaa815',
      remote: 'f773a25d5515337d1ca3be16a1bd79e1442b38ad',
    },
    git: {
      baseCommit,
      remoteCommit,
      fastForward: true,
      base: [
        blob(root, baseRoot),
        dir(baseDirectory),
        blob(nested, baseNested),
        blob(script, scriptHash, '100755'),
      ],
      remote: [
        blob(root, baseRoot),
        dir(remoteDirectory),
        blob(nested, remoteNested),
        blob(script, scriptHash, '100755'),
      ],
    },
    previousHistory: {
      [root]: { data: { content: 'base local\n' } },
      [nested]: { data: { hash: baseNested } },
      [script]: { data: { hash: scriptHash } },
    },
    currentHistory: {
      [root]: { data: { hash: localRoot } },
      [nested]: { data: { content: 'base remote\n' } },
      [script]: { data: { hash: scriptHash } },
    },
    /** @type {Array<{pathname: string, operation?: string, editable?: boolean}>} */
    historyDiff: [
      { pathname: root, operation: 'edited' },
      { pathname: nested, editable: true },
      { pathname: script, editable: false },
    ],
    /** @type {Map<string, unknown>} */
    targets: new Map([
      ['/' + root, { docId: rootDoc, version: 42 }],
      ['/' + nested, { docId: nestedDoc, version: 9 }],
    ]),
    readLocalBlob: vi.fn(async () => Buffer.from('current local\n')),
    readRemoteBlob: vi.fn(async () => Buffer.from('nouveau\n')),
  }
}

describe('mixed delegated document plan', () => {
  it('binds exact source and target revisions to a complete combined Git tree', async () => {
    const input = fixture()
    const plan = await planDelegatedMixedDocuments(input)
    // The three exact tree OIDs were independently produced with git write-tree.
    expect(plan).toEqual({
      format: 1,
      checkpoint: { ...input.checkpoint, remoteCommit },
      baseTreeSha: '394e7a25b645589a25b97232dfcb2bf5eccaa815',
      remoteTreeSha: 'f773a25d5515337d1ca3be16a1bd79e1442b38ad',
      resultTreeSha: '3f5816e54152d593fc8e93efbf3cdd9e9cb2948a',
      localContentDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      resultContentDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      outgoing: [
        {
          path: root,
          docId: rootDoc,
          version: 42,
          baseSha: baseRoot,
          localSha: localRoot,
          remoteSha: baseRoot,
          resultSha: localRoot,
        },
      ],
      incoming: [
        {
          path: nested,
          docId: nestedDoc,
          version: 9,
          baseSha: baseNested,
          localSha: baseNested,
          remoteSha: remoteNested,
          resultSha: remoteNested,
        },
      ],
    })
    expect(plan?.localContentDigest).not.toBe(plan?.resultContentDigest)
    expect(input.readLocalBlob).toHaveBeenCalledExactlyOnceWith(
      12,
      root,
      expect.any(Number)
    )
    expect(input.readRemoteBlob).toHaveBeenCalledExactlyOnceWith(
      blob(nested, remoteNested),
      expect.any(Number)
    )

    input.git.base.reverse()
    input.git.remote.reverse()
    input.historyDiff.reverse()
    expect(
      await planDelegatedMixedDocuments({
        ...input,
        currentHistory: Object.fromEntries(
          Object.entries(input.currentHistory).reverse()
        ),
      })
    ).toEqual(plan)
  })

  it.each([
    'replaced',
    'overlap',
    'added',
    'mode',
    'base',
    'subtree',
    'unbound-root-tree',
    'binary-target',
    'same-doc',
    'partial-diff',
    'stale-version',
  ])('rejects %s before reading bytes', async reason => {
    const input = fixture()
    switch (reason) {
      case 'replaced':
        input.historyDiff[0].operation = 'added'
        break
      case 'overlap':
        input.historyDiff[1].operation = 'edited'
        break
      case 'added':
        input.git.remote.push(blob('new.tex', remoteNested))
        break
      case 'mode':
        input.git.remote[2].mode = '100755'
        break
      case 'base':
        input.checkpoint.baseCommit = 'f'.repeat(40)
        break
      case 'subtree':
        input.git.remote[1].sha = 'f'.repeat(40)
        break
      case 'unbound-root-tree':
        input.treeHeads.remote = 'e'.repeat(40)
        break
      case 'binary-target':
        input.targets.set('/' + nested, { fileId: nestedDoc, rev: 1 })
        break
      case 'same-doc':
        input.targets.set('/' + nested, { docId: rootDoc, version: 7 })
        break
      case 'partial-diff':
        input.historyDiff.pop()
        break
      case 'stale-version':
        input.checkpoint.currentVersion = 10
        break
    }
    expect(await planDelegatedMixedDocuments(input)).toBeNull()
    expect(input.readLocalBlob).not.toHaveBeenCalled()
    expect(input.readRemoteBlob).not.toHaveBeenCalled()
  })

  it.each([
    Buffer.from('line\r\n'),
    Buffer.from('\uFEFFwrapped'),
    Buffer.from([255]),
    Buffer.from([0]),
    Buffer.from('🌳'),
  ])('refuses exact but non-editable or normalized bytes', async bytes => {
    const input = fixture()
    input.currentHistory[root].data.hash = gitBlobSha(bytes)
    input.readLocalBlob.mockResolvedValueOnce(bytes)
    expect(await planDelegatedMixedDocuments(input)).toBeNull()
    expect(input.readLocalBlob).toHaveBeenCalledOnce()
    expect(input.readRemoteBlob).not.toHaveBeenCalled()
  })

  it('cannot plan rewritten, missing, or unchecked byte inputs', async () => {
    const input = fixture()
    input.readLocalBlob.mockResolvedValueOnce(
      Buffer.from('changed after inspection')
    )
    expect(await planDelegatedMixedDocuments(input)).toBeNull()
    expect(input.readRemoteBlob).not.toHaveBeenCalled()
    input.readRemoteBlob.mockRejectedValueOnce(
      new Error('private transport detail')
    )
    expect(await planDelegatedMixedDocuments(input)).toBeNull()
    input.readRemoteBlob.mockResolvedValueOnce(Buffer.alloc(512 * 1024 + 1))
    expect(await planDelegatedMixedDocuments(input)).toBeNull()
  })
})
