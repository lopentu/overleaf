// @ts-check
import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'

import { classifyDelegatedChanges } from '../../app/src/GitHubDelegatedChangePlan.mjs'

const baseCommit = '1'.repeat(40)
const remoteCommit = '2'.repeat(40)

/** @param {string} content */
function blobHashFromString(content) {
  return createHash('sha1')
    .update(`blob ${Buffer.byteLength(content)}\0`)
    .update(content)
    .digest('hex')
}

/** @param {string} content */
const file = content => ({ data: { content } })
/** @param {string} path @param {string} content */
const blob = (path, content) => ({
  path,
  type: 'blob',
  mode: '100644',
  sha: blobHashFromString(content),
})
/** @param {object[]} base @param {object[]} remote */
const git = (base, remote) => ({
  baseCommit,
  remoteCommit,
  fastForward: true,
  base,
  remote,
})

it('uses exact Git blob identities to separate local-only, remote-only, matching and conflicting content changes', () => {
  const paths = ['local.tex', 'remote.tex', 'equal.tex', 'conflict.tex']
  const base = paths.map(path => blob(path, 'before'))
  const remote = [
    base[0],
    blob(paths[1], 'remote'),
    blob(paths[2], '一致'),
    blob(paths[3], 'remote'),
  ]
  const localBase = Object.fromEntries(
    paths.map(path => [path, file('before')])
  )
  const local = {
    [paths[0]]: file('local'),
    [paths[1]]: file('before'),
    [paths[2]]: { data: { hash: blobHashFromString('一致') } },
    [paths[3]]: file('local'),
  }
  expect(
    classifyDelegatedChanges(git(base, remote), localBase, local)
  ).toMatchObject({
    kind: 'classified',
    localOnly: 1,
    remoteOnly: 1,
    matching: 1,
    conflicting: 1,
    ancestorCollision: false,
    possibleRename: false,
  })
})

it('does not call disjoint-looking deltas proven when their complete base snapshots disagree', () => {
  expect(
    classifyDelegatedChanges(
      git(
        [blob('draft.tex', 'provider base')],
        [blob('draft.tex', 'provider change')]
      ),
      { 'draft.tex': file('different local base') },
      { 'draft.tex': file('local change') }
    )
  ).toEqual({ kind: 'base-unproven' })
})

it('classifies directory replacement as an ancestor conflict and records unresolved rename candidates', () => {
  const root = {
    path: 'chapter',
    type: 'tree',
    mode: '040000',
    sha: '3'.repeat(40),
  }
  const origin = [root, blob('chapter/file.tex', 'old')]
  const localBase = { 'chapter/file.tex': file('old') }
  const local = { chapter: file('replacement bytes') }
  const remote = [
    { ...root, sha: '4'.repeat(40) },
    blob('chapter/file.tex', 'new remote content'),
  ]
  expect(
    classifyDelegatedChanges(git(origin, remote), localBase, local)
  ).toEqual({
    kind: 'classified',
    local: { added: 1, deleted: 1, modified: 0, mode: 0 },
    remote: { added: 0, deleted: 0, modified: 1, mode: 0 },
    localOnly: 1,
    remoteOnly: 0,
    matching: 0,
    conflicting: 1,
    ancestorCollision: true,
    possibleRename: true,
  })
})

it('classifies a remote mode change without assuming executable metadata in local History', () => {
  const entry = blob('build.sh', 'baseline')
  expect(
    classifyDelegatedChanges(
      git([entry], [{ ...entry, mode: '100755' }]),
      { 'build.sh': file('baseline') },
      { 'build.sh': file('local edit') }
    )
  ).toMatchObject({ kind: 'classified', conflicting: 1, remote: { mode: 1 } })
})

it.each([
  { path: 'same.tex', mode: '120000', type: 'blob', sha: '3'.repeat(40) },
  { path: 'same.tex', mode: '160000', type: 'commit', sha: '3'.repeat(40) },
  blob('nested/file.tex', 'missing explicit tree parent'),
])('refuses unsupported or incomplete provider records', entry => {
  const base = blob('same.tex', 'before')
  expect(
    classifyDelegatedChanges(
      git([base], [entry]),
      { 'same.tex': file('before') },
      { 'same.tex': file('edited') }
    )
  ).toEqual({ kind: 'unsupported' })
})

it('refuses duplicate paths, malformed local snapshots and workflow changes before classifying', () => {
  const base = blob('same.tex', 'before')
  const before = { 'same.tex': file('before') }
  expect(
    classifyDelegatedChanges(git([base], [base, base]), before, before)
  ).toEqual({ kind: 'unsupported' })
  expect(
    classifyDelegatedChanges(git([base], [base]), before, { 'same.tex': null })
  ).toEqual({ kind: 'unsupported' })
  expect(
    classifyDelegatedChanges(git([base], [base]), before, {
      ...before,
      '.github/workflows/check.yml': file('example'),
    })
  ).toEqual({ kind: 'unsupported' })
})
