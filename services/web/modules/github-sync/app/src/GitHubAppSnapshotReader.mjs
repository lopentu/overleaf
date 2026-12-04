// @ts-check
import { createHash } from 'node:crypto'
import { fetchJsonWithResponse } from '@overleaf/fetch-utils'
import OError from '@overleaf/o-error'
import Settings from '@overleaf/settings'
import { z } from 'zod'

import { withProviderHttpsAgent } from '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs'
import { repositoryRoute } from './GitHubAppInstallationClient.mjs'

const maxTreeEntries = 10_000
const requestTimeoutMs = 10_000
// Three installation checks, a scoped token request, and the branch read.
export const branchObservationTimeoutMs = 5 * requestTimeoutMs
const readTimeoutMs = 45_000
const maxMetadataBytes = 256 * 1024
const maxCompareBytes = 2 * 1024 * 1024
const maxTreeBytes = 4 * 1024 * 1024
export const maxSnapshotBlobBytes = 512 * 1024
export const snapshotGitHash = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const sha = z.string().regex(/^[0-9a-f]{40}$/)
const object = z.object({ sha })
const treeEntry = z.strictObject({
  path: z.string().min(1).max(1024),
  type: z.enum(['blob', 'tree', 'commit']),
  mode: z.string().regex(/^[0-7]{6}$/),
  sha: snapshotGitHash,
})
const tree = z.array(treeEntry).max(maxTreeEntries)
export const pullSnapshotSchema = z.strictObject({
  baseCommit: snapshotGitHash,
  remoteCommit: snapshotGitHash,
  fastForward: z.literal(true),
  base: tree,
  remote: tree,
})

const branchReply = z.object({ name: z.string(), commit: object })
const compareReply = z.object({
  status: z.literal('ahead'),
  ahead_by: z.number().int().positive(),
  behind_by: z.literal(0),
  base_commit: object,
  merge_base_commit: object,
})
const commitReply = object.extend({ tree: object })
const byteSize = z.number().int().nonnegative()
const providerTreeEntry = z.object({
  ...treeEntry.shape,
  sha,
  size: byteSize.optional(),
})
const treeReply = object.extend({
  truncated: z.literal(false),
  tree: z.array(providerTreeEntry).max(maxTreeEntries),
})
const blobReply = object.extend({
  encoding: z.literal('base64'),
  size: byteSize,
  content: z.string(),
})
const blobModes = new Set(['100644', '100755'])
const treeModes = {
  blob: new Set([...blobModes, '120000']),
  commit: new Set(['160000']),
  tree: new Set(['040000']),
}

/** @typedef {Pick<import('./GitHubAppInstallationClient.mjs').GitHubAppInstallationClient, 'verifyRepositoryInstallation' | 'mintToken'>} InstallationClient */
/** @typedef {import('./GitHubProjectDelegation.mjs').AuthorizedInstallation} AuthorizedInstallation */
/** @typedef {z.infer<typeof treeEntry>} SnapshotTreeEntry */
/** @typedef {z.infer<typeof providerTreeEntry>} ProviderTreeEntry */
/** @typedef {z.infer<typeof pullSnapshotSchema>} VerifiedSnapshot */
/** @typedef {(entry: SnapshotTreeEntry, maxBytes: number) => Promise<Buffer>} ReadSnapshotBlob */
/** @typedef {{base: string, remote: string}} SnapshotTreeHeads */

/** @param {string} path */
export function validTreePath(path) {
  return (
    Buffer.byteLength(path) <= 1024 &&
    Buffer.from(path).toString('utf8') === path &&
    Array.from(path).every(
      char =>
        char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127 && char !== '\\'
    ) &&
    path.split('/').every(part => part && part !== '.' && part !== '..')
  )
}

/** @param {unknown} reply @param {string} expectedSha */
export function parseSnapshotTree(reply, expectedSha) {
  const result = treeReply.safeParse(reply)
  const failure = () =>
    new OError('Invalid GitHub snapshot tree', { status: 502 })
  if (!result.success || result.data.sha !== expectedSha) throw failure()
  const entries = new Map(result.data.tree.map(entry => [entry.path, entry]))
  if (entries.size !== result.data.tree.length) throw failure()
  for (const { path, type, mode } of entries.values()) {
    const slash = path.lastIndexOf('/')
    if (
      !validTreePath(path) ||
      !treeModes[type].has(mode) ||
      (slash >= 0 && entries.get(path.slice(0, slash))?.type !== 'tree')
    )
      throw failure()
  }
  return entries
}

/** @param {Map<string, ProviderTreeEntry>} entries */
function snapshotEntries(entries) {
  return [...entries.values()].map(({ path, type, mode, sha }) => ({
    path,
    type,
    mode,
    sha,
  }))
}

/** @param {Map<string, unknown>} files */
export function snapshotContentDigest(files) {
  if (
    files.size > maxTreeEntries ||
    [...files.values()].some(hash => !snapshotGitHash.safeParse(hash).success)
  )
    return null
  const sorted = [...files].sort(([a], [b]) => (a > b ? 1 : a < b ? -1 : 0))
  return createHash('sha256')
    .update(JSON.stringify(['github-pull-project-content-v1', sorted]))
    .digest('hex')
}

/** @param {Buffer} bytes */
export function gitBlobSha(bytes) {
  return createHash('sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex')
}

/** @param {string} a @param {string} b */
export function gitPathOrder(a, b) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b))
}

/**
 * Build the SHA-1 Git tree object IDs from the complete flattened tree. For
 * the pinned source trees also verify every declared subtree object identity.
 * @param {SnapshotTreeEntry[]} entries
 * @param {boolean} verifyDirectories
 */
export function gitTreeSha(entries, verifyDirectories) {
  /** @type {Map<string, SnapshotTreeEntry[]>} */
  const children = new Map([['', []]])
  for (const entry of entries) {
    if (entry.type === 'tree') children.set(entry.path, [])
  }
  for (const entry of entries) {
    const parent = children.get(
      entry.path.slice(0, Math.max(0, entry.path.lastIndexOf('/')))
    )
    if (!parent) return null
    parent.push(entry)
  }
  /** @type {Map<string, string>} */
  const hashes = new Map()
  for (const [directory, entries] of [...children].sort(
    ([a], [b]) => b.length - a.length
  )) {
    const slash = directory.length ? directory.length + 1 : 0
    const sorted = entries
      .map(entry => ({
        entry,
        name: entry.path.slice(slash),
        sortName: entry.path.slice(slash) + (entry.type === 'tree' ? '/' : ''),
      }))
      .sort((a, b) => gitPathOrder(a.sortName, b.sortName))
    const parts = []
    for (const { entry, name } of sorted) {
      const sha = entry.type === 'tree' ? hashes.get(entry.path) : entry.sha
      if (!sha || (verifyDirectories && sha !== entry.sha)) return null
      const mode = entry.type === 'tree' ? '40000' : entry.mode
      parts.push(Buffer.from(`${mode} ${name}\0`), Buffer.from(sha, 'hex'))
    }
    const tree = Buffer.concat(parts)
    hashes.set(
      directory,
      createHash('sha1')
        .update(`tree ${tree.length}\0`)
        .update(tree)
        .digest('hex')
    )
  }
  return hashes.get('') ?? null
}

/** @param {unknown} reply @param {string} expectedSha @param {number} size */
function decodeBlob(reply, expectedSha, size) {
  const result = blobReply.safeParse(reply)
  const failure = () =>
    new OError('Invalid GitHub snapshot blob', { status: 502 })
  if (
    !result.success ||
    result.data.sha !== expectedSha ||
    result.data.size !== size ||
    result.data.content.length > size * 2 + 4096
  )
    throw failure()
  const encoded = result.data.content
    .replaceAll('\r\n', '\n')
    .replaceAll('\n', '')
  const bytes = Buffer.from(encoded, 'base64')
  if (
    bytes.length !== size ||
    bytes.toString('base64') !== encoded ||
    gitBlobSha(bytes) !== expectedSha
  )
    throw failure()
  return bytes
}

function requireEnabled() {
  if (Settings.githubSync?.projectDelegationEnabled !== true)
    throw new OError('Delegated GitHub snapshots are unavailable', {
      status: 404,
    })
}

/** @param {InstallationClient} client @param {AuthorizedInstallation} scope */
async function openRepositoryReader(client, scope) {
  requireEnabled()
  const { installationId, repoId, repoFullName, defaultBranchName } = scope
  const route = repositoryRoute(repoFullName)
  if (
    !route ||
    !defaultBranchName ||
    defaultBranchName.length > 1024 ||
    defaultBranchName === '.' ||
    defaultBranchName === '..'
  )
    throw new OError('Invalid GitHub repository observation', { status: 409 })

  const verified = await client.verifyRepositoryInstallation({
    repoId,
    repoFullName,
    defaultBranchName,
  })
  if (
    verified.installationId !== installationId ||
    verified.repoId !== repoId ||
    verified.repoFullName !== repoFullName ||
    verified.defaultBranchName !== defaultBranchName
  )
    throw new OError('GitHub snapshot installation changed', { status: 409 })

  const grant = await client.mintToken({
    repositoryId: verified.repoId,
    installationId: verified.installationId,
    contents: 'read',
  })
  if (
    grant.contents !== 'read' ||
    grant.repositoryId !== repoId ||
    !(grant.expiresAt > Date.now())
  )
    throw new OError('GitHub snapshot grant changed', { status: 409 })

  const origin = `https://api.github.com/repos/${route.path}/`
  const deadline = AbortSignal.timeout(readTimeoutMs)

  /** @param {string} operation @param {number} size */
  async function get(operation, size) {
    requireEnabled()
    const url = origin + operation
    try {
      const reply = await fetchJsonWithResponse(
        url,
        withProviderHttpsAgent('github', url, {
          method: 'GET',
          redirect: 'error',
          size,
          signal: AbortSignal.any([
            deadline,
            AbortSignal.timeout(requestTimeoutMs),
          ]),
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${grant.getAccessToken()}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'Overleaf-CEP-GitHub-Sync',
          },
        })
      )
      if (reply.response.status === 200) return reply.json
    } catch {
      // Provider failures can carry the response or authorization details.
    }
    throw new OError('GitHub snapshot request failed', { status: 502 })
  }

  return get
}

/** @param {Awaited<ReturnType<typeof openRepositoryReader>>} get @param {string} defaultBranchName */
async function readBranch(get, defaultBranchName) {
  const branch = branchReply.safeParse(
    await get(
      `branches/${encodeURIComponent(defaultBranchName)}`,
      maxMetadataBytes
    )
  )
  if (!branch.success || branch.data.name !== defaultBranchName)
    throw new OError('GitHub snapshot branch changed', { status: 409 })
  return branch.data.commit.sha
}

/** @typedef {(scope: AuthorizedInstallation) => Promise<string>} ReadBranchHead */

/** @param {InstallationClient} client @returns {ReadBranchHead} */
export function createGitHubAppBranchReader(client) {
  return async scope =>
    readBranch(
      await openRepositoryReader(client, scope),
      scope.defaultBranchName
    )
}

/**
 * Accept only the installation scope returned by local project authorization.
 * Freeze the observed default head to an immutable SHA for all content reads.
 * @param {InstallationClient} client
 * @returns {(scope: AuthorizedInstallation, baseCommit: string) => Promise<{snapshot: VerifiedSnapshot, treeHeads: SnapshotTreeHeads, readBlob: ReadSnapshotBlob, readHead: () => Promise<string>}>}
 */
export function createGitHubAppSnapshotReader(client) {
  const readHead = createGitHubAppBranchReader(client)
  return async (scope, baseCommit) => {
    requireEnabled()
    if (!sha.safeParse(baseCommit).success)
      throw new OError('Invalid GitHub snapshot checkout', { status: 409 })
    const get = await openRepositoryReader(client, scope)
    const remoteCommit = await readBranch(get, scope.defaultBranchName)

    if (remoteCommit !== baseCommit) {
      const comparison = compareReply.safeParse(
        await get(
          `compare/${baseCommit}...${remoteCommit}?per_page=1`,
          maxCompareBytes
        )
      )
      if (
        !comparison.success ||
        comparison.data.base_commit.sha !== baseCommit ||
        comparison.data.merge_base_commit.sha !== baseCommit
      )
        throw new OError('GitHub snapshot is not a fast-forward', {
          status: 409,
        })
    }

    /** @param {string} commitSha */
    async function readTree(commitSha) {
      const commit = commitReply.safeParse(
        await get(`git/commits/${commitSha}`, maxMetadataBytes)
      )
      if (!commit.success || commit.data.sha !== commitSha)
        throw new OError('Invalid GitHub snapshot commit', { status: 502 })
      const treeSha = commit.data.tree.sha
      return {
        treeSha,
        entries: parseSnapshotTree(
          await get(`git/trees/${treeSha}?recursive=1`, maxTreeBytes),
          treeSha
        ),
      }
    }

    const readBase = readTree(baseCommit)
    const [base, remote] = await Promise.all([
      readBase,
      remoteCommit === baseCommit ? readBase : readTree(remoteCommit),
    ])

    /** @type {ReadSnapshotBlob} */
    async function readBlob(entry, maxBytes) {
      const requested = remote.entries.get(entry.path)
      if (
        !requested ||
        requested.type !== 'blob' ||
        !blobModes.has(requested.mode) ||
        requested.sha !== entry.sha ||
        requested.type !== entry.type ||
        requested.mode !== entry.mode ||
        typeof requested.size !== 'number' ||
        !Number.isSafeInteger(maxBytes) ||
        maxBytes <= 0 ||
        requested.size > Math.min(maxBytes, maxSnapshotBlobBytes)
      )
        throw new OError(
          'GitHub snapshot blob is outside the selected tree or size limit',
          { status: 409 }
        )
      const { size, sha } = requested
      return decodeBlob(
        await get(`git/blobs/${sha}`, size * 2 + 4096),
        sha,
        size
      )
    }

    return {
      snapshot: {
        baseCommit,
        remoteCommit,
        fastForward: true,
        base: snapshotEntries(base.entries),
        remote: snapshotEntries(remote.entries),
      },
      treeHeads: { base: base.treeSha, remote: remote.treeSha },
      readBlob,
      readHead: () => readHead(scope),
    }
  }
}
