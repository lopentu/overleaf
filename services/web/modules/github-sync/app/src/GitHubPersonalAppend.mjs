// @ts-check
import { z } from 'zod'
import {
  repositoryNodeId as nodeId,
  repositoryRoute,
} from './GitHubAppInstallationClient.mjs'
import { ProviderRequestError } from './GitSyncErrors.mjs'

export const personalGraphqlRequestTimeoutMs = 10_000

// Application limits for the first guarded append, pending provider qualification.
export const personalAppendLimits = Object.freeze({
  files: 32,
  fileBytes: 512 * 1024,
  totalFileBytes: 1024 * 1024,
  pathBytes: 512,
  messageBytes: 4096,
  requestBytes: 1536 * 1024,
})

const oid = z.string().regex(/^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const commitEvidence = z.object({
  oid,
  tree: z.object({ oid }),
  parents: z.object({
    totalCount: z.int().nonnegative(),
    nodes: z.array(z.object({ oid })).max(2),
  }),
})
const refEvidence = z.object({
  id: nodeId,
  name: z.string(),
  prefix: z.literal('refs/heads/'),
  repository: z.object({ id: nodeId }),
  target: commitEvidence,
})
const noErrors = z.tuple([]).optional()
const writePermission = z.enum(['WRITE', 'MAINTAIN', 'ADMIN'])
const readPermission = z.enum([
  'READ',
  'TRIAGE',
  'MODERATE',
  'TRIAGE_PLUS',
  ...writePermission.options,
])
const readReply = z.object({
  errors: noErrors,
  data: z.object({
    node: z.object({
      id: nodeId,
      nameWithOwner: z.string(),
      isArchived: z.literal(false),
      isDisabled: z.literal(false),
      viewerPermission: readPermission,
      defaultBranchRef: z.object({ id: nodeId }),
      ref: refEvidence,
    }),
  }),
})
const appendReply = z.object({
  errors: noErrors,
  data: z.object({
    createCommitOnBranch: z.object({
      clientMutationId: z.string(),
      commit: commitEvidence,
      ref: refEvidence,
    }),
  }),
})

const evidenceFragments = `
  fragment PersonalAppendCommitEvidence on Commit {
    oid
    tree { oid }
    parents(first: 2) { totalCount nodes { oid } }
  }
  fragment PersonalAppendRefEvidence on Ref {
    id name prefix repository { id }
    target { ...PersonalAppendCommitEvidence }
  }
`
const readQuery = `query ReadPersonalAppendRef($repositoryId: ID!, $ref: String!) {
  node(id: $repositoryId) {
    ... on Repository {
      id nameWithOwner isArchived isDisabled viewerPermission
      defaultBranchRef { id }
      ref(qualifiedName: $ref) { ...PersonalAppendRefEvidence }
    }
  }
} ${evidenceFragments}`
const appendQuery = `mutation AppendPersonalCommit($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    clientMutationId
    commit { ...PersonalAppendCommitEvidence }
    ref { ...PersonalAppendRefEvidence }
  }
} ${evidenceFragments}`

/** @typedef {{ repoId: number, repositoryNodeId: string, repoFullName: string, defaultBranchName: string }} PersonalAppendRepository */
/** @typedef {PersonalAppendRepository & { refId: string, headOid: string, headTreeOid: string }} PersonalAppendTarget */
/** @typedef {PersonalAppendRepository & { refId: string, expectedHeadOid: string, expectedTreeOid: string, confirmedCommitOid?: string }} PersonalAppendObservation */
/** @typedef {{ expectedHeadOid: string, expectedTreeOid: string, clientMutationId: string, message: { headline: string, body?: string }, additions: readonly { path: string, bytes: Buffer }[], deletions: readonly { path: string }[] }} PersonalAppendPlan */
/** @typedef {(token: string, operationName: string, query: string, variables: Record<string, unknown>) => Promise<unknown>} PersonalGraphql */

/** @param {boolean} validPlan */
function appendNotDispatched(validPlan) {
  return new ProviderRequestError(
    validPlan
      ? 'GitHub personal append target could not be verified'
      : 'Invalid GitHub personal append plan',
    { status: validPlan ? 502 : 400, providerMutation: 'not-dispatched' }
  )
}

function appendUncertain() {
  // A provider error, timeout or changed ref is not proof of non-mutation.
  return new ProviderRequestError(
    'GitHub personal append outcome could not be verified',
    { status: 502, providerMutation: 'uncertain' }
  )
}

/** @param {string} path */
function isAppendPath(path) {
  return (
    typeof path === 'string' &&
    Buffer.byteLength(path) <= personalAppendLimits.pathBytes &&
    path.isWellFormed() &&
    !path.includes('\\') &&
    ![...path].some(character => {
      const code = character.charCodeAt(0)
      return code < 32 || code === 127
    }) &&
    path.split('/').every(part => part && !/^\.{1,2}$|^\.git$/i.test(part))
  )
}

/** @param {PersonalAppendTarget} target @param {PersonalAppendPlan} plan */
function buildAppendVariables(target, plan) {
  const {
    additions,
    deletions,
    expectedHeadOid,
    expectedTreeOid,
    clientMutationId,
    message,
  } = plan
  if (
    !oid.safeParse(expectedHeadOid).success ||
    !oid.safeParse(expectedTreeOid).success ||
    expectedTreeOid.length !== expectedHeadOid.length ||
    target.headOid !== expectedHeadOid ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(clientMutationId) ||
    !message.headline ||
    /[\r\n]/.test(message.headline) ||
    Buffer.byteLength(message.headline) +
      Buffer.byteLength(message.body ?? '') >
      personalAppendLimits.messageBytes ||
    !message.headline.isWellFormed() ||
    (message.body !== undefined && !message.body.isWellFormed()) ||
    additions.length + deletions.length === 0 ||
    additions.length + deletions.length > personalAppendLimits.files
  )
    throw appendNotDispatched(false)

  const paths = new Set()
  for (const { path } of [...additions, ...deletions]) {
    if (!isAppendPath(path) || paths.has(path)) throw appendNotDispatched(false)
    paths.add(path)
  }

  let totalBytes = 0
  for (const { bytes } of additions) {
    if (
      !Buffer.isBuffer(bytes) ||
      bytes.length > personalAppendLimits.fileBytes
    )
      throw appendNotDispatched(false)
    totalBytes += bytes.length
  }
  if (totalBytes > personalAppendLimits.totalFileBytes)
    throw appendNotDispatched(false)

  const variables = {
    input: {
      branch: { id: target.refId },
      expectedHeadOid,
      clientMutationId,
      message: { headline: message.headline, body: message.body },
      fileChanges: {
        additions: additions.map(({ path, bytes }) => ({
          path,
          contents: bytes.toString('base64'),
        })),
        deletions: deletions.map(({ path }) => ({ path })),
      },
    },
  }
  const request = {
    operationName: 'AppendPersonalCommit',
    query: appendQuery,
    variables,
  }
  if (
    Buffer.byteLength(JSON.stringify(request)) >
    personalAppendLimits.requestBytes
  )
    throw appendNotDispatched(false)
  return variables
}

/** @param {z.infer<typeof commitEvidence>} commit @param {string} head @param {string} parent @param {string} tree */
function matchesCommit(commit, head, parent, tree) {
  return (
    commit.oid === head &&
    commit.tree.oid === tree &&
    head !== parent &&
    head.length === parent.length &&
    commit.parents.totalCount === 1 &&
    commit.parents.nodes.length === 1 &&
    commit.parents.nodes[0].oid === parent
  )
}

/** @param {z.infer<typeof refEvidence>} ref @param {PersonalAppendRepository} repository */
function matchesRepositoryRef(ref, repository) {
  return (
    ref.name === repository.defaultBranchName &&
    ref.repository.id === repository.repositoryNodeId
  )
}

/** @param {PersonalGraphql} graphql */
export function createPersonalAppendApi(graphql) {
  /**
   * @param {string} token
   * @param {PersonalAppendRepository} repository
   * @param {'write' | 'read'} [access]
   */
  async function readRef(token, repository, access = 'write') {
    const route = repositoryRoute(repository.repoFullName)
    if (
      !token ||
      !route ||
      !Number.isSafeInteger(repository.repoId) ||
      repository.repoId <= 0 ||
      !repository.defaultBranchName ||
      Buffer.byteLength(repository.defaultBranchName) >
        personalAppendLimits.pathBytes ||
      !nodeId.safeParse(repository.repositoryNodeId).success
    )
      throw appendNotDispatched(true)
    const reply = await graphql(token, 'ReadPersonalAppendRef', readQuery, {
      repositoryId: repository.repositoryNodeId,
      ref: `refs/heads/${repository.defaultBranchName}`,
    })
    const parsed = readReply.safeParse(reply)
    if (!parsed.success) throw appendNotDispatched(true)
    const { node } = parsed.data.data
    if (
      (access === 'write' &&
        !writePermission.safeParse(node.viewerPermission).success) ||
      node.id !== repository.repositoryNodeId ||
      repositoryRoute(node.nameWithOwner)?.path !== route.path ||
      node.defaultBranchRef.id !== node.ref.id ||
      node.ref.target.tree.oid.length !== node.ref.target.oid.length ||
      !matchesRepositoryRef(node.ref, repository)
    )
      throw appendNotDispatched(true)
    return node.ref
  }

  /**
   * Observe an exact, already-present result without dispatch or replay.
   * A matching tree and parent alone do not establish who created the commit.
   * @param {string} token
   * @param {PersonalAppendObservation} observation
   * @returns {Promise<string | null>}
   */
  async function observePersonalAppendCommit(token, observation) {
    const bound = { ...observation }
    const { refId, expectedHeadOid, expectedTreeOid, confirmedCommitOid } =
      bound
    if (
      !nodeId.safeParse(refId).success ||
      !oid.safeParse(expectedHeadOid).success ||
      !oid.safeParse(expectedTreeOid).success ||
      expectedTreeOid.length !== expectedHeadOid.length ||
      (confirmedCommitOid !== undefined &&
        (!oid.safeParse(confirmedCommitOid).success ||
          confirmedCommitOid.length !== expectedHeadOid.length ||
          confirmedCommitOid === expectedHeadOid))
    )
      return null

    const observed = await readRef(token, bound, 'read').catch(() => null)
    if (
      !observed ||
      observed.id !== refId ||
      !matchesCommit(
        observed.target,
        confirmedCommitOid ?? observed.target.oid,
        expectedHeadOid,
        expectedTreeOid
      )
    )
      return null
    return observed.target.oid
  }

  /** @param {string} token @param {PersonalAppendRepository} repository @returns {Promise<PersonalAppendTarget>} */
  async function getPersonalAppendTarget(token, repository) {
    const verified = { ...repository }
    const ref = await readRef(token, verified).catch(() => {
      throw appendNotDispatched(true)
    })
    return {
      ...verified,
      refId: ref.id,
      headOid: ref.target.oid,
      headTreeOid: ref.target.tree.oid,
    }
  }

  /**
   * @param {string} token
   * @param {PersonalAppendTarget} target
   * @param {PersonalAppendPlan} plan
   * @param {() => Promise<number>} beforeDispatch Returns the owned deadline on the performance clock.
   */
  async function appendPersonalCommit(token, target, plan, beforeDispatch) {
    if (typeof beforeDispatch !== 'function') throw appendNotDispatched(false)
    const verified = { ...target }
    if (!nodeId.safeParse(verified.refId).success)
      throw appendNotDispatched(true)
    const variables = buildAppendVariables(verified, plan)
    const { clientMutationId, expectedHeadOid } = variables.input
    // GitHub's mutation takes a head OID. The expected tree is local evidence.
    const { expectedTreeOid } = plan
    const before = await getPersonalAppendTarget(token, verified)
    if (
      before.refId !== verified.refId ||
      before.headOid !== expectedHeadOid ||
      before.headTreeOid !== verified.headTreeOid
    )
      throw appendNotDispatched(true)

    const deadline = await beforeDispatch()
    if (
      !Number.isFinite(deadline) ||
      !(deadline - performance.now() >= personalGraphqlRequestTimeoutMs)
    )
      throw new ProviderRequestError(
        'GitHub personal append authority expired before dispatch',
        { status: 409, providerMutation: 'not-dispatched' }
      )
    const reply = await graphql(
      token,
      'AppendPersonalCommit',
      appendQuery,
      variables
    ).catch(() => {
      throw appendUncertain()
    })
    const parsed = appendReply.safeParse(reply)
    if (!parsed.success) throw appendUncertain()
    const { createCommitOnBranch: result } = parsed.data.data
    const commitOid = result.commit.oid
    if (
      result.clientMutationId !== clientMutationId ||
      result.ref.id !== verified.refId ||
      !matchesRepositoryRef(result.ref, verified) ||
      !matchesCommit(
        result.commit,
        commitOid,
        expectedHeadOid,
        expectedTreeOid
      ) ||
      !matchesCommit(
        result.ref.target,
        commitOid,
        expectedHeadOid,
        expectedTreeOid
      )
    )
      throw appendUncertain()
    const observed = await readRef(token, verified).catch(() => {
      throw appendUncertain()
    })
    if (
      observed.id !== verified.refId ||
      !matchesCommit(
        observed.target,
        commitOid,
        expectedHeadOid,
        expectedTreeOid
      )
    )
      throw appendUncertain()
    return { commitOid }
  }

  return {
    getPersonalAppendTarget,
    appendPersonalCommit,
    observePersonalAppendCommit,
  }
}
