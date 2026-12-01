// @ts-check
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import OError from '@overleaf/o-error'
import Settings from '@overleaf/settings'
import { fetchJsonWithResponse } from '@overleaf/fetch-utils'
import { z } from 'zod'

import { withProviderHttpsAgent } from '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs'
import {
  repositoryNodeId,
  repositoryRoute,
} from './GitHubAppInstallationClient.mjs'
import api from './GitHubApiClient.mjs'
import GitHubProjectDelegation from './GitHubProjectDelegation.mjs'

const requestTimeoutMs = 10_000
const dispatchBudgetMs = requestTimeoutMs + 250
const objectId = z.string().regex(/^[0-9a-f]{24}$/)
const objectHash = z.string().regex(/^(?!0+$)(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const graphqlUrl = 'https://api.github.com/graphql'
const updateRefMutation = `mutation UpdateDelegatedRef($input: UpdateRefsInput!) {
  updateRefs(input: $input) { clientMutationId }
}`
const readRefQuery = `query ReadDelegatedRef($repositoryId: ID!, $ref: String!) {
  node(id: $repositoryId) {
    id
    ... on Repository {
      nameWithOwner
      defaultBranchRef { name prefix }
      ref(qualifiedName: $ref) { name prefix target { oid } }
    }
  }
}`
const requestSchema = z.strictObject({
  projectId: objectId,
  editorId: objectId,
  linkId: objectId,
  expectedRevision: z.uuid(),
  expectedHead: objectHash,
  intendedHead: objectHash,
})
const checkpointRequestSchema = requestSchema.extend({
  repoFullName: z.string().min(1).max(140),
  expectedVersion: z.number().int().nonnegative(),
  intendedVersion: z.number().int().nonnegative(),
})
const branchIdentity = z.object({
  name: z.string(),
  prefix: z.literal('refs/heads/'),
})
const refResponse = z.object({
  errors: z.array(z.unknown()).length(0).optional(),
  data: z.object({
    node: z.object({
      id: repositoryNodeId,
      nameWithOwner: z.string(),
      defaultBranchRef: branchIdentity,
      ref: branchIdentity.extend({ target: z.object({ oid: objectHash }) }),
    }),
  }),
})

/** @typedef {{ name: string, beforeOid: string, afterOid: string, force: false }} AtomicRefUpdate */
/** @typedef {{ operationName: 'UpdateDelegatedRef', query: string, variables: { input: { repositoryId: string, clientMutationId: string, refUpdates: [AtomicRefUpdate] } } } | { operationName: 'ReadDelegatedRef', query: string, variables: { repositoryId: string, ref: string } }} RefGraphqlBody */
/** @typedef {Pick<import('./GitHubAppInstallationClient.mjs').GitHubAppInstallationClient, 'verifyRepositoryInstallation' | 'mintToken'>} InstallationClient */
/** @typedef {z.infer<typeof requestSchema>} RefUpdate */
/** @typedef {z.infer<typeof checkpointRequestSchema>} CheckpointedRefUpdate */
/** @typedef {Readonly<(RefUpdate | CheckpointedRefUpdate) & {attemptId: string, repoId: number, ref: string}>} PendingRefUpdate */
/** @typedef {{attemptId: string, outcome: 'confirmed' | 'not-dispatched' | 'uncertain'}} RefUpdateResult */
/** @typedef {import('./GitHubAppInstallationClient.mjs').VerifiedRepositoryInstallation} RepositoryInstallation */
/** @typedef {import('./GitHubProjectDelegation.mjs').AuthorizedInstallation} AuthorizedInstallation */
/** @typedef {import('./GitHubProjectDelegation.mjs').BoundMutationAuthority} BoundMutationAuthority */
/** @typedef {(operation: (scope: AuthorizedInstallation, leases: BoundMutationAuthority) => Promise<void>) => Promise<void>} RunWithAuthority */

/** @param {RepositoryInstallation} a @param {RepositoryInstallation} b */
function sameInstallation(a, b) {
  return (
    a.installationId === b.installationId &&
    a.repoId === b.repoId &&
    a.repoFullName === b.repoFullName &&
    a.defaultBranchName === b.defaultBranchName
  )
}

function requireAvailable() {
  if (Settings.githubSync?.projectDelegationEnabled !== true)
    throw new OError('Delegated GitHub ref updates are unavailable', {
      status: 404,
    })
}

/**
 * Atomically fast-forward the approved default branch from the expected head.
 * The ledger must atomically reject pending updates for the same repository
 * ID and ref across projects and acknowledge this intent durably before dispatch.
 * An uncertain result or a crash keeps it pending until the ref is reconciled.
 * @param {InstallationClient} client
 * @param {RefUpdate} input
 * @param {(intent: PendingRefUpdate) => Promise<void>} recordPending
 * @returns {Promise<RefUpdateResult>}
 */
export async function updateDelegatedRef(client, input, recordPending) {
  requireAvailable()
  const parsed = requestSchema.safeParse(input)
  if (!parsed.success || parsed.data.expectedHead === parsed.data.intendedHead)
    throw new OError('Invalid delegated GitHub ref update', { status: 400 })
  const { projectId, editorId, linkId, expectedRevision } = parsed.data
  return dispatchDelegatedRef(client, parsed.data, recordPending, operation =>
    GitHubProjectDelegation.runAuthorizedMutation(
      { projectId, editorId, linkId, expectedRevision },
      operation
    )
  )
}

/**
 * The outgoing merge already owns both leases through runAuthorizedMutation.
 * The caller must await this dispatch, then settle the local checkpoint before
 * releasing its pending ledger intent.
 * @param {InstallationClient} client
 * @param {AuthorizedInstallation} scope
 * @param {BoundMutationAuthority} leases
 * @param {CheckpointedRefUpdate} input
 * @param {(intent: PendingRefUpdate) => Promise<void>} recordPending
 * @returns {Promise<RefUpdateResult>}
 */
export async function updateDelegatedRefUnderLease(
  client,
  scope,
  leases,
  input,
  recordPending
) {
  requireAvailable()
  const parsed = checkpointRequestSchema.safeParse(input)
  if (
    !parsed.success ||
    parsed.data.expectedHead === parsed.data.intendedHead ||
    parsed.data.intendedVersion <= parsed.data.expectedVersion
  )
    throw new OError('Invalid delegated GitHub ref update', { status: 400 })
  return dispatchDelegatedRef(client, parsed.data, recordPending, operation =>
    operation(scope, leases)
  )
}

/**
 * @param {InstallationClient} client
 * @param {RefUpdate | CheckpointedRefUpdate} request
 * @param {(intent: PendingRefUpdate) => Promise<void>} recordPending
 * @param {RunWithAuthority} runWithAuthority
 * @returns {Promise<RefUpdateResult>}
 */
async function dispatchDelegatedRef(
  client,
  request,
  recordPending,
  runWithAuthority
) {
  const { expectedRevision, expectedHead, intendedHead } = request
  const checkpointed = 'repoFullName' in request
  const attemptId = randomUUID()
  let recording = false
  let dispatched = false
  try {
    await runWithAuthority(async (scope, leases) => {
      if (
        scope.revision !== expectedRevision ||
        leases.binding.projectId !== request.projectId ||
        leases.binding.editorId !== request.editorId ||
        leases.binding.linkId !== request.linkId ||
        leases.binding.expectedRevision !== expectedRevision ||
        (checkpointed && request.repoFullName !== scope.repoFullName)
      )
        throw new OError('GitHub project link changed', { status: 409 })
      const verified = await client.verifyRepositoryInstallation(
        {
          repoId: scope.repoId,
          repoFullName: scope.repoFullName,
          defaultBranchName: scope.defaultBranchName,
        },
        { includeNodeId: true }
      )
      const nodeId = repositoryNodeId.safeParse(verified.repositoryNodeId)
      if (!nodeId.success)
        throw new OError('GitHub repository node ID is unavailable', {
          status: 502,
        })
      const route = repositoryRoute(verified.repoFullName)
      const branch = verified.defaultBranchName
      if (
        !route ||
        branch === '.' ||
        branch === '..' ||
        !sameInstallation(scope, verified)
      )
        throw new OError('GitHub installation or branch changed', {
          status: 409,
        })
      const grant = await client.mintToken({
        installationId: verified.installationId,
        repositoryId: verified.repoId,
        contents: 'write',
      })
      if (grant.repositoryId !== verified.repoId || grant.contents !== 'write')
        throw new OError('GitHub installation grant changed', { status: 409 })
      const ref = `refs/heads/${branch}`
      const token = grant.getAccessToken()
      const checkHead = async () => {
        const head = await api.getBranchHead(token, route.path, branch, {
          delegatedPreview: true,
        })
        if (head !== expectedHead)
          throw new OError('GitHub branch head changed', { status: 409 })
      }
      await checkHead()

      recording = true
      await recordPending(
        Object.freeze({ ...request, attemptId, repoId: verified.repoId, ref })
      )
      if (checkpointed) await checkHead()
      /** @param {RefGraphqlBody} body */
      async function requestGraphql(body) {
        const current = await leases.reauthorize()
        if (
          current.revision !== expectedRevision ||
          !sameInstallation(current, verified)
        )
          throw new OError('GitHub project link changed', { status: 409 })
        const [projectDeadline, ownerDeadline] = await Promise.all([
          leases.project.assertHeldFor(dispatchBudgetMs),
          leases.owner.assertHeldFor(dispatchBudgetMs),
        ])
        const options = withProviderHttpsAgent('github', graphqlUrl, {
          method: 'POST',
          redirect: 'error',
          size: 64 * 1024,
          signal: AbortSignal.timeout(requestTimeoutMs),
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${grant.getAccessToken()}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'Overleaf-CEP-GitHub-Sync',
          },
          json: body,
        })
        requireAvailable()
        if (
          !(
            Math.min(projectDeadline, ownerDeadline) - performance.now() >=
            dispatchBudgetMs
          ) ||
          !(grant.expiresAt - Date.now() >= dispatchBudgetMs)
        ) {
          throw new OError('GitHub ref update lost its dispatch window', {
            status: 409,
          })
        }
        if (body.operationName === 'UpdateDelegatedRef') dispatched = true
        return fetchJsonWithResponse(graphqlUrl, options)
      }

      try {
        await requestGraphql({
          operationName: 'UpdateDelegatedRef',
          query: updateRefMutation,
          variables: {
            input: {
              repositoryId: nodeId.data,
              clientMutationId: attemptId,
              refUpdates: [
                {
                  name: ref,
                  beforeOid: expectedHead,
                  afterOid: intendedHead,
                  force: false,
                },
              ],
            },
          },
        })
      } catch (error) {
        if (!dispatched) throw error
        // A transport failure may hide a completed update. Read the ref once.
      }

      // The mutation returns only its correlation ID, even when successful.
      // Transport and GraphQL errors can both leave the outcome ambiguous.
      const reply = await requestGraphql({
        operationName: 'ReadDelegatedRef',
        query: readRefQuery,
        variables: { repositoryId: nodeId.data, ref },
      })
      const observed = refResponse.safeParse(reply.json)
      if (
        reply.response.status !== 200 ||
        !observed.success ||
        observed.data.data.node.id !== nodeId.data ||
        repositoryRoute(observed.data.data.node.nameWithOwner)?.path !==
          route.path ||
        observed.data.data.node.defaultBranchRef.name !== branch ||
        observed.data.data.node.ref.name !== branch ||
        observed.data.data.node.ref.target.oid !== intendedHead
      ) {
        throw new OError('GitHub ref update could not be confirmed', {
          status: 502,
        })
      }
    })
    return { outcome: 'confirmed', attemptId }
  } catch (error) {
    if (!recording) throw error
    return { outcome: dispatched ? 'uncertain' : 'not-dispatched', attemptId }
  }
}
