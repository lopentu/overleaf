// @ts-check
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import OError from '@overleaf/o-error'
import Settings from '@overleaf/settings'
import { fetchJsonWithResponse } from '@overleaf/fetch-utils'
import { z } from 'zod'

import { withProviderHttpsAgent } from '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs'
import { repositoryRoute } from './GitHubAppInstallationClient.mjs'
import api from './GitHubApiClient.mjs'
import { requireDelegatedPaths } from './GitHubExportPlan.mjs'

const requestTimeoutMs = 10_000
const dispatchBudgetMs = requestTimeoutMs + 250
const maxBlobBytes = 50 * 1024 * 1024
const sha = z.string().regex(/^[0-9a-f]{40}$/)
const filePath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    path =>
      path
        .split('/')
        .every(
          component => component && component !== '.' && component !== '..'
        ) &&
      Array.from(path).every(
        char =>
          char.charCodeAt(0) >= 32 &&
          char.charCodeAt(0) !== 127 &&
          char !== '\\'
      )
  )
const planMetadata = z.strictObject({
  parentCommit: sha,
  expectedParentTree: sha.optional(),
  expectedResultTree: sha.optional(),
  message: z.string().min(1).max(16_384),
  upsertPaths: z.array(filePath).max(2000),
  deletePaths: z.array(filePath).max(2000),
})
const objectReply = z.object({ sha })
const commitReply = objectReply.extend({ tree: objectReply })
const singleParentReply = commitReply.extend({
  parents: z.tuple([objectReply]),
})

/** @typedef {Pick<import('./GitHubAppInstallationClient.mjs').GitHubAppInstallationClient, 'verifyRepositoryInstallation' | 'mintToken'>} InstallationClient */
/** @typedef {import('./GitHubAppInstallationClient.mjs').VerifiedRepositoryInstallation} Installation */
/** @typedef {import('./GitHubProjectDelegation.mjs').AuthorizedInstallation} AuthorizedInstallation */
/** @typedef {import('./GitHubProjectDelegation.mjs').MutationAuthority} MutationAuthority */
/** @typedef {z.infer<typeof planMetadata> & { readBlob: (path: string) => Promise<string> }} CommitPlan */
/** @typedef {'blobs' | 'trees' | 'commits'} ImmutableEndpoint */

/**
 * The outcome describes one request. Earlier, confirmed immutable objects may
 * exist, even when this request was never dispatched.
 */
export class DelegatedGitObjectWriteError extends OError {
  /**
   * @param {ImmutableEndpoint} operation
   * @param {'not-dispatched' | 'uncertain'} outcome
   */
  constructor(operation, outcome) {
    super('Delegated GitHub object write did not complete', {
      status: outcome === 'not-dispatched' ? 409 : 502,
    })
    this.operation = operation
    this.outcome = outcome
  }
}

function requireAvailable() {
  if (Settings.githubSync?.projectDelegationEnabled !== true)
    throw new OError('Delegated GitHub object writes are unavailable', {
      status: 404,
    })
}

/** @param {Installation} a @param {Installation} b */
function sameInstallation(a, b) {
  return (
    a.installationId === b.installationId &&
    a.repoId === b.repoId &&
    a.repoFullName === b.repoFullName &&
    a.defaultBranchName === b.defaultBranchName
  )
}

/** @param {string[]} paths */
function validateOutgoingPaths(paths) {
  requireDelegatedPaths(paths)
  const names = new Set(paths)
  if (
    names.size !== paths.length ||
    paths.some(path => {
      const components = path.split('/')
      return components
        .slice(0, -1)
        .some((_, index) => names.has(components.slice(0, index + 1).join('/')))
    })
  )
    throw new OError('Invalid GitHub commit plan paths', { status: 400 })
}

/**
 * Prepare only the immutable objects for an exact default-branch fast-forward.
 * Call and await this in one existing runAuthorizedMutation callback. It
 * acquires no lease and performs no retry or ref write.
 * @param {InstallationClient} client
 * @param {AuthorizedInstallation} scope
 * @param {MutationAuthority} leases
 * @param {CommitPlan} input
 * @returns {Promise<string | null>} the confirmed commit SHA, or null when unchanged
 */
export async function writeDelegatedFastForwardCommit(
  client,
  scope,
  leases,
  input
) {
  requireAvailable()
  const { readBlob, ...metadata } = input
  const parsed = planMetadata.safeParse(metadata)
  if (!parsed.success || typeof readBlob !== 'function')
    throw new OError('Invalid GitHub commit plan', { status: 400 })
  const {
    parentCommit,
    message,
    upsertPaths,
    deletePaths,
    expectedParentTree,
    expectedResultTree,
  } = parsed.data
  const paths = [...upsertPaths, ...deletePaths]
  validateOutgoingPaths(paths)
  if (!paths.length) return null

  const verified = await client.verifyRepositoryInstallation({
    repoId: scope.repoId,
    repoFullName: scope.repoFullName,
    defaultBranchName: scope.defaultBranchName,
  })
  const route = repositoryRoute(verified.repoFullName)
  const branch = verified.defaultBranchName
  if (
    !route ||
    branch === '.' ||
    branch === '..' ||
    !sameInstallation(scope, verified)
  )
    throw new OError('GitHub installation or branch changed', { status: 409 })
  const grant = await client.mintToken({
    repositoryId: verified.repoId,
    installationId: verified.installationId,
    contents: 'write',
  })
  if (grant.contents !== 'write' || grant.repositoryId !== verified.repoId)
    throw new OError('GitHub installation grant changed', { status: 409 })
  const baseUrl = `https://api.github.com/repos/${route.path}/git/`

  const headers = () => ({
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${grant.getAccessToken()}`,
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Overleaf-CEP-GitHub-Sync',
  })
  const head = await api.getBranchHead(
    grant.getAccessToken(),
    route.path,
    branch,
    {
      delegatedPreview: true,
    }
  )
  if (head !== parentCommit)
    throw new OError('GitHub branch head changed', { status: 409 })

  const baseUrlForCommit = baseUrl + `commits/${parentCommit}`
  const base = await readBaseTree(baseUrlForCommit, parentCommit, headers())
  if (expectedParentTree !== undefined && base !== expectedParentTree)
    throw new OError('GitHub parent tree changed', { status: 409 })

  /**
   * @param {ImmutableEndpoint} operation
   * @param {unknown} payload
   * @param {(json: unknown) => string | undefined} confirm
   */
  async function post(operation, payload, confirm) {
    const url = baseUrl + operation
    let options
    try {
      // Serialize potentially large uploads before the final lease proof.
      const body = Buffer.from(JSON.stringify(payload))
      const current = await leases.reauthorize()
      if (
        current.revision !== scope.revision ||
        !sameInstallation(current, verified)
      )
        throw new Error('GitHub project link changed')
      const [projectDeadline, ownerDeadline] = await Promise.all([
        leases.project.assertHeldFor(dispatchBudgetMs),
        leases.owner.assertHeldFor(dispatchBudgetMs),
      ])
      options = withProviderHttpsAgent('github', url, {
        method: 'POST',
        redirect: 'error',
        headers: headers(),
        size: 1024 * 1024,
        body,
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
      requireAvailable()
      if (
        !(
          Math.min(projectDeadline, ownerDeadline) - performance.now() >=
          dispatchBudgetMs
        ) ||
        !(grant.expiresAt - Date.now() >= dispatchBudgetMs)
      )
        throw new Error('GitHub object write lost its dispatch window')
    } catch {
      throw new DelegatedGitObjectWriteError(operation, 'not-dispatched')
    }

    try {
      const { response, json } = await fetchJsonWithResponse(url, options)
      const confirmed = confirm(json)
      if (response.status === 201 && confirmed) return confirmed
    } catch {
      // The remote may have created the object. Never retry or expose its reply.
    }
    throw new DelegatedGitObjectWriteError(operation, 'uncertain')
  }

  const tree = deletePaths.map(path => treeEntry(path, null))
  for (const path of upsertPaths) {
    const { content, expectedSha } = await readGitBlob(readBlob, path)
    const blob = await post('blobs', { content, encoding: 'base64' }, json => {
      const result = objectReply.safeParse(json)
      if (result.success && result.data.sha === expectedSha)
        return result.data.sha
    })
    tree.push(treeEntry(path, blob))
  }
  const treeSha = await post('trees', { base_tree: base, tree }, json => {
    const result = objectReply.safeParse(json)
    if (
      result.success &&
      (expectedResultTree === undefined ||
        result.data.sha === expectedResultTree)
    )
      return result.data.sha
  })
  return post(
    'commits',
    { tree: treeSha, parents: [parentCommit], message },
    json => {
      const result = singleParentReply.safeParse(json)
      if (
        result.success &&
        result.data.tree.sha === treeSha &&
        result.data.parents[0].sha === parentCommit
      )
        return result.data.sha
    }
  )
}

/** @param {string} url @param {string} parent @param {Record<string, string>} headers */
async function readBaseTree(url, parent, headers) {
  try {
    const { response, json } = await fetchJsonWithResponse(
      url,
      withProviderHttpsAgent('github', url, {
        method: 'GET',
        redirect: 'error',
        headers,
        size: 1024 * 1024,
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
    )
    const result = commitReply.safeParse(json)
    if (response.status === 200 && result.success && result.data.sha === parent)
      return result.data.tree.sha
  } catch {
    // Provider responses and transport errors can include private material.
  }
  throw new OError('GitHub parent tree could not be verified', { status: 502 })
}

/** @param {CommitPlan['readBlob']} readBlob @param {string} path */
async function readGitBlob(readBlob, path) {
  try {
    const content = await readBlob(path)
    if (
      typeof content === 'string' &&
      content.length <= Math.ceil(maxBlobBytes / 3) * 4
    ) {
      const bytes = Buffer.from(content, 'base64')
      if (
        bytes.length <= maxBlobBytes &&
        bytes.toString('base64') === content
      ) {
        const expectedSha = createHash('sha1')
          .update(`blob ${bytes.length}\0`)
          .update(bytes)
          .digest('hex')
        return { content, expectedSha }
      }
    }
  } catch {
    // No GitHub operation has been sent for this blob.
  }
  throw new DelegatedGitObjectWriteError('blobs', 'not-dispatched')
}

/** @param {string} path @param {string | null} objectSha */
function treeEntry(path, objectSha) {
  return { path, sha: objectSha, mode: '100644', type: 'blob' }
}
