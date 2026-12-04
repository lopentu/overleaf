import { parseTokenResponse } from './GitHubOAuthGrant.mjs'
import {
  createPersonalAppendApi,
  personalGraphqlRequestTimeoutMs,
} from './GitHubPersonalAppend.mjs'
import {
  repositoryMetadata,
  repositoryNodeId,
  repositoryRoute,
} from './GitHubAppInstallationClient.mjs'
import { randomUUID } from 'node:crypto'
import { withProviderHttpsAgent } from '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs'
import logger from '@overleaf/logger'
import OError from '@overleaf/o-error'
import Settings from '@overleaf/settings'

import {
  fetchJson,
  fetchJsonWithResponse,
  fetchNothing,
  fetchStream,
  fetchStringWithResponse,
  RequestFailedError,
} from '@overleaf/fetch-utils'

import {
  InvalidTokenError,
  NotFoundError,
  GitConflictError,
  RateLimitError,
  ProviderRequestError,
  PermissionDeniedError,
  AlreadyExistsError,
} from './GitSyncErrors.mjs'

const GITHUB_URL = 'https://github.com'
const GITHUB_API_BASE = 'https://api.github.com'
const GITHUB_GRAPHQL = 'https://api.github.com/graphql'
const MAX_PER_PAGE = 100 // GitHub REST API limit

const REQUEST_TIMEOUT_MS = 60 * 1000
const REQUEST_LONG_TIMEOUT_MS = 600 * 1000
const EXACT_REPOSITORY_READ_TIMEOUT_MS = 10 * 1000
const MAX_PERSONAL_APPEND_TREE_BYTES = 4 * 1024 * 1024

const configuredConcurrency = Number(process.env.GITHUB_API_MAX_CONCURRENCY)
const maxConcurrency =
  Number.isSafeInteger(configuredConcurrency) && configuredConcurrency > 0
    ? configuredConcurrency
    : 5

function buildHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Overleaf-CEP-GitHub-Sync',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

// Error handling
function isRateLimitError(response) {
  const remaining = response.headers.get('x-ratelimit-remaining')
  const retryAfter = response.headers.get('retry-after')

  return remaining === '0' || retryAfter != null
}

function isRepositoryAlreadyExistsError(err) {
  if (err.response?.status !== 422) {
    return false
  }

  let body = err.body

  if (typeof body === 'string') {
    try {
      body = JSON.parse(body)
    } catch {
      return false
    }
  }

  const errors = body?.errors

  if (!Array.isArray(errors)) {
    return false
  }

  return errors.some(
    error =>
      error?.resource === 'Repository' &&
      error?.field === 'name' &&
      typeof error?.message === 'string' &&
      error.message.toLowerCase().includes('already exists')
  )
}

/**
 * @param {unknown} err
 * @param {string} operation
 * @returns {never}
 */
function normalizeGitHubError(err, operation) {
  logger.error({ operation }, 'GitHub API request failed')

  if (err instanceof Error && err.name === 'AbortError') {
    throw new ProviderRequestError('GitHub request timed out', { status: 504 })
  }

  if (!(err instanceof RequestFailedError)) {
    throw new ProviderRequestError('Something wrong with GitHub request', {
      status: 500,
    })
  }

  // A fetch error can contain raw provider response text. Classify it here
  // and pass only an operation-independent message and status to callers.
  const status = err.response?.status || 500

  if (status === 401) {
    throw new InvalidTokenError('Invalid token', { status })
  }

  if (status === 404) {
    throw new NotFoundError('Not found', { status })
  }

  if (status === 409) {
    throw new GitConflictError('GitHub reported a conflict', { status })
  }

  if (status === 403 || status === 429) {
    if (isRateLimitError(err.response))
      throw new RateLimitError('Rate limit exceeded', { status: 429 })
    throw new PermissionDeniedError('Permission denied', { status: 403 })
  }

  if (status === 422) {
    if (isRepositoryAlreadyExistsError(err)) {
      throw new AlreadyExistsError('Repository already exists', { status })
    }
  }

  throw new ProviderRequestError('GitHub request failed', { status })
}

// wrappers
function fetchGitHubJson(url, options, operation) {
  return fetchJson(url, withProviderHttpsAgent('github', url, options)).catch(
    err => {
      return normalizeGitHubError(err, operation)
    }
  )
}

function fetchGitHubJsonWithResponse(url, options, operation) {
  return fetchJsonWithResponse(
    url,
    withProviderHttpsAgent('github', url, options)
  ).catch(err => {
    return normalizeGitHubError(err, operation)
  })
}

function fetchGitHubNothing(url, options, operation) {
  return fetchNothing(
    url,
    withProviderHttpsAgent('github', url, options)
  ).catch(err => {
    return normalizeGitHubError(err, operation)
  })
}

function fetchGitHubStream(url, options, operation) {
  return fetchStream(url, withProviderHttpsAgent('github', url, options)).catch(
    err => {
      return normalizeGitHubError(err, operation)
    }
  )
}

// ---------------------- exports ------------------------------- //

// OAuth
function getOAuth2Url() {
  const oAuthUrl = new URL(`${GITHUB_URL}/login/oauth/authorize`)
  oAuthUrl.searchParams.append('client_id', Settings.githubSync.clientID)
  oAuthUrl.searchParams.append('redirect_uri', Settings.githubSync.callbackURL)
  oAuthUrl.searchParams.append('scope', 'read:org repo workflow offline_access')
  return oAuthUrl
}

/** @param {unknown} error */
function isRejectedRefreshToken(error) {
  if (
    !(error instanceof RequestFailedError) ||
    typeof error.body !== 'string'
  ) {
    return false
  }
  try {
    return JSON.parse(error.body)?.error === 'bad_refresh_token'
  } catch {
    return false
  }
}

/**
 * @param {{code: string, redirect_uri: string} | {grant_type: 'refresh_token', refresh_token: string}} fields
 */
async function requestOAuthToken(fields) {
  const url = `${GITHUB_URL}/login/oauth/access_token`
  const options = {
    method: 'POST',
    headers: { ...buildHeaders(), Accept: 'application/json' },
    json: {
      client_id: Settings.githubSync.clientID,
      client_secret: Settings.githubSync.clientSecret,
      ...fields,
    },
    // Keep refresh below the default lock acquire deadline for other requests.
    signal: AbortSignal.timeout(
      'grant_type' in fields ? 8_000 : REQUEST_TIMEOUT_MS
    ),
  }
  try {
    return await fetchJson(url, withProviderHttpsAgent('github', url, options))
  } catch (error) {
    if (isRejectedRefreshToken(error)) {
      return { error: 'bad_refresh_token' }
    }
    // This endpoint receives authorization codes and refresh tokens in the
    // request body and can echo credentials in error responses.
    throw new ProviderRequestError('GitHub OAuth request failed', {
      status: 502,
    })
  }
}

/** @param {string} code */
async function exchangeCodeForToken(code) {
  const response = await requestOAuthToken({
    code,
    redirect_uri: Settings.githubSync.callbackURL,
  })
  return parseTokenResponse(response)
}

/** @param {string} refreshToken */
async function refreshAccessToken(refreshToken) {
  const response = await requestOAuthToken({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  })
  if (response?.error === 'bad_refresh_token') {
    throw new InvalidTokenError('GitHub authorization must be renewed', {
      status: 401,
    })
  }
  const result = parseTokenResponse(response)
  if (!result || typeof result === 'string') {
    throw new ProviderRequestError(
      'GitHub returned an incomplete refresh grant',
      {
        status: 502,
      }
    )
  }
  return result
}

function revokeToken(token) {
  const { clientID, clientSecret } = Settings.githubSync
  return fetchGitHubNothing(
    `${GITHUB_API_BASE}/applications/${clientID}/token`,
    {
      method: 'DELETE',
      headers: buildHeaders(),
      basicAuth: {
        user: clientID,
        password: clientSecret,
      },
      json: { access_token: token },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    'revokeToken'
  )
}

// user, orgs, permissions
function getUser(token) {
  return fetchGitHubJson(
    `${GITHUB_API_BASE}/user`,
    {
      headers: buildHeaders(token),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    'getUser'
  ).then(({ id, login, name }) => ({ id, login, name }))
}

/*
async function getUserAndOrgsREST(token) {
  const user = await fetchGitHubJson(`${GITHUB_API_BASE}/user`, {
    headers: buildHeaders(token),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  }, 'getUserAndOrgs:user')

  const page = 1
  const params = new URLSearchParams({
    page: page.toString(),
    per_page: MAX_PER_PAGE.toString(),
  })
  const orgs = await fetchGitHubJson(`${GITHUB_API_BASE}/user/orgs?${params}`, {
    headers: buildHeaders(token),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  }, 'getUserAndOrgs:orgs')

  return {
    user: user.login,
    orgs: orgs.map(o => o.login)
  }
}
*/

async function getUserAndOrgs(token) {
  const query = `
    query {
      viewer {
        login
        organizations(first: 100) {
          nodes {
            login
            viewerCanCreateRepositories
          }
        }
      }
    }
  `
  const json = await fetchGitHubJson(
    GITHUB_GRAPHQL,
    {
      method: 'POST',
      headers: buildHeaders(token),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      json: { query },
    },
    'getUserAndOrgs'
  )

  const viewer = json.data.viewer

  return {
    user: viewer.login,
    orgs: viewer.organizations.nodes.map(o => o.login),
  }
}

function getPushPermission(token, repoFullName) {
  return fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${repoFullName}`,
    {
      headers: buildHeaders(token),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    'getPushPrmission'
  ).then(repo => repo.permissions?.push === true)
}

/**
 * Read the repository identity through the user's existing personal grant.
 * The post-download check also proves the linked branch still points to the
 * commit used for the immutable archive request.
 * @param {string} token
 * @param {string} repoFullName
 * @param {string} defaultBranchName
 * @param {string} [expectedHead]
 * @returns {Promise<{id: number, canPush: boolean, nodeId?: string} | null>}
 */
async function readRepositoryIdentity(
  token,
  repoFullName,
  defaultBranchName,
  expectedHead
) {
  if (
    typeof repoFullName !== 'string' ||
    typeof defaultBranchName !== 'string' ||
    !defaultBranchName
  )
    return null
  const route = repositoryRoute(repoFullName)
  if (!route) return null
  if (expectedHead !== undefined) {
    if (!isGitObjectId(expectedHead)) return null
    const head = await getBranchHead(token, route.path, defaultBranchName, {
      delegatedPreview: true,
    })
    if (head !== expectedHead) return null
  }
  const payload = await fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${route.path}`,
    {
      headers: buildHeaders(token),
      redirect: 'error',
      size: 64 * 1024,
      signal: AbortSignal.timeout(EXACT_REPOSITORY_READ_TIMEOUT_MS),
    },
    'readRepositoryIdentity'
  )
  const metadata = repositoryMetadata.safeParse(payload)
  if (
    !metadata.success ||
    repositoryRoute(metadata.data.full_name)?.path !== route.path ||
    metadata.data.default_branch !== defaultBranchName
  )
    return null
  const node = repositoryNodeId.safeParse(payload.node_id)
  return {
    id: metadata.data.id,
    canPush: payload.permissions?.push === true,
    ...(node.success ? { nodeId: node.data } : {}),
  }
}

/**
 * @param {string} token
 * @param {string} repoFullName
 * @param {string} defaultBranchName
 * @param {string} [expectedHead]
 */
async function getRepositoryImportId(
  token,
  repoFullName,
  defaultBranchName,
  expectedHead
) {
  const identity = await readRepositoryIdentity(
    token,
    repoFullName,
    defaultBranchName,
    expectedHead
  )
  return identity?.id ?? null
}

/** @typedef {{repoId: number, repositoryNodeId: string, repoFullName: string, defaultBranchName: string}} PersonalRefTarget */

/** @returns {Promise<PersonalRefTarget | null>} */
async function getPersonalRefTarget(token, repoFullName, defaultBranchName) {
  const identity = await readRepositoryIdentity(
    token,
    repoFullName,
    defaultBranchName
  )
  return identity?.nodeId
    ? {
        repoId: identity.id,
        repositoryNodeId: identity.nodeId,
        repoFullName,
        defaultBranchName,
      }
    : null
}

function personalRefGraphql(token, operationName, query, variables) {
  return fetchGitHubJson(
    GITHUB_GRAPHQL,
    {
      method: 'POST',
      headers: buildHeaders(token),
      redirect: 'error',
      size: 64 * 1024,
      signal: AbortSignal.timeout(personalGraphqlRequestTimeoutMs),
      json: { operationName, query, variables },
    },
    operationName
  )
}

const personalAppendApi = createPersonalAppendApi(personalRefGraphql)

/**
 * Read bounded metadata for the pinned tree. The caller verifies its contents
 * against the tree OID before using them to prepare an append.
 * @param {string} token
 * @param {import('./GitHubPersonalAppend.mjs').PersonalAppendTarget} target
 * @returns {Promise<unknown>}
 */
async function readPersonalAppendTree(token, target) {
  const route = repositoryRoute(target.repoFullName)
  const { headOid, headTreeOid } = target
  if (
    !token ||
    !route ||
    !Number.isSafeInteger(target.repoId) ||
    target.repoId <= 0 ||
    !repositoryNodeId.safeParse(target.repositoryNodeId).success ||
    !repositoryNodeId.safeParse(target.refId).success ||
    !isGitObjectId(headOid) ||
    !isGitObjectId(headTreeOid) ||
    headOid.length !== headTreeOid.length ||
    /^0+$/.test(headOid) ||
    /^0+$/.test(headTreeOid)
  )
    throw new ProviderRequestError(
      'GitHub personal append tree target could not be verified',
      {
        status: 502,
      }
    )
  return fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${route.path}/git/trees/${headTreeOid}?recursive=1`,
    {
      method: 'GET',
      headers: buildHeaders(token),
      redirect: 'error',
      size: MAX_PERSONAL_APPEND_TREE_BYTES,
      signal: AbortSignal.timeout(EXACT_REPOSITORY_READ_TIMEOUT_MS),
    },
    'readPersonalAppendTree'
  )
}

function refNotVerified() {
  return new ProviderRequestError('GitHub ref outcome could not be verified', {
    status: 502,
  })
}

function dispatchPersonalRefMutation(token, operationName, query, variables) {
  return personalRefGraphql(token, operationName, query, variables).catch(
    error => {
      // A transport status does not prove that GraphQL rejected this mutation.
      if (
        error instanceof GitConflictError ||
        (error instanceof ProviderRequestError &&
          OError.getFullInfo(error)?.status === 422)
      )
        throw refNotVerified()
      throw error
    }
  )
}

/** @param {string} token @param {PersonalRefTarget} repository @param {string} branch */
async function getPersonalRefHead(token, repository, branch) {
  const query = `query ReadPersonalRef($repositoryId: ID!, $ref: String!) {
    node(id: $repositoryId) {
      id
      ... on Repository {
        nameWithOwner
        defaultBranchRef { name prefix }
        ref(qualifiedName: $ref) { name prefix target { oid } }
      }
    }
  }`
  const reply = await personalRefGraphql(token, 'ReadPersonalRef', query, {
    repositoryId: repository.repositoryNodeId,
    ref: `refs/heads/${branch}`,
  })
  const node = reply?.data?.node
  const observed = node?.ref?.target?.oid
  if (
    reply?.errors?.length ||
    node?.id !== repository.repositoryNodeId ||
    repositoryRoute(node.nameWithOwner)?.path !==
      repositoryRoute(repository.repoFullName)?.path ||
    node.defaultBranchRef?.prefix !== 'refs/heads/' ||
    node.defaultBranchRef?.name !== repository.defaultBranchName ||
    node.ref?.prefix !== 'refs/heads/' ||
    node.ref?.name !== branch ||
    !isGitObjectId(observed)
  )
    throw refNotVerified()
  return observed
}

/** @param {string} token @param {PersonalRefTarget} repository @param {string} branch */
async function readAfterPersonalRefMutation(token, repository, branch) {
  // A failed read after dispatch cannot authorize the regular conflict fallback.
  return getPersonalRefHead(token, repository, branch).catch(() => {
    throw refNotVerified()
  })
}

/** @param {string} token @param {PersonalRefTarget} repository @param {string} branch @param {string | null} expectedHead @param {string} intendedHead */
async function updatePersonalRef(
  token,
  repository,
  branch,
  expectedHead,
  intendedHead
) {
  const query = `mutation UpdatePersonalRef($input: UpdateRefsInput!) {
    updateRefs(input: $input) { clientMutationId }
  }`
  const clientMutationId = randomUUID()
  const reply = await dispatchPersonalRefMutation(
    token,
    'UpdatePersonalRef',
    query,
    {
      input: {
        repositoryId: repository.repositoryNodeId,
        clientMutationId,
        refUpdates: [
          {
            name: `refs/heads/${branch}`,
            beforeOid: expectedHead ?? '0'.repeat(intendedHead.length),
            afterOid: intendedHead,
            force: false,
          },
        ],
      },
    }
  )
  if (
    reply?.errors?.length ||
    reply?.data?.updateRefs?.clientMutationId !== clientMutationId ||
    (await readAfterPersonalRefMutation(token, repository, branch)) !==
      intendedHead
  )
    throw refNotVerified()
}

/** @param {string} token @param {PersonalRefTarget} repository @param {string} branch @param {string} head */
async function mergePersonalRef(token, repository, branch, head) {
  const query = `mutation MergePersonalRef($input: MergeBranchInput!) {
    mergeBranch(input: $input) { clientMutationId mergeCommit { oid } }
  }`
  const clientMutationId = randomUUID()
  const reply = await dispatchPersonalRefMutation(
    token,
    'MergePersonalRef',
    query,
    {
      input: {
        repositoryId: repository.repositoryNodeId,
        clientMutationId,
        base: branch,
        head,
      },
    }
  )
  if (
    reply?.errors?.length === 1 &&
    reply.errors[0]?.type === 'UNPROCESSABLE' &&
    reply.errors[0]?.message === 'Merge conflict' &&
    reply?.data?.mergeBranch == null
  )
    throw new GitConflictError('GitHub reported a conflict', { status: 409 })
  const outcome = reply?.data?.mergeBranch
  if (reply?.errors?.length || outcome?.clientMutationId !== clientMutationId)
    throw refNotVerified()

  const observed = await readAfterPersonalRefMutation(token, repository, branch)
  if (outcome.mergeCommit === null) {
    const included = await isCommitIncluded(
      token,
      repository.repoFullName,
      head,
      observed
    ).catch(() => false)
    if (included) return observed
  } else if (outcome.mergeCommit?.oid === observed) return observed
  throw refNotVerified()
}

/**
 * Prove current personal write permission for the exact project binding.
 * @param {string} token
 * @param {{repoId: number, repoFullName: string, defaultBranchName: string}} link
 */
async function hasRepositoryWritePermission(
  token,
  { repoId, repoFullName, defaultBranchName }
) {
  const identity = await readRepositoryIdentity(
    token,
    repoFullName,
    defaultBranchName
  )
  return identity?.canPush === true && identity.id === repoId
}

/**
 * Bind the explicitly selected current repository, never reconstruct history.
 * @param {string} token
 * @param {string} repoFullName
 * @param {string} defaultBranchName
 * @param {string} lastSyncCommit
 * @returns {Promise<number | null>}
 */
async function verifyLegacyRepositoryBinding(
  token,
  repoFullName,
  defaultBranchName,
  lastSyncCommit
) {
  if (!isGitObjectId(lastSyncCommit)) return null
  const before = await readRepositoryIdentity(
    token,
    repoFullName,
    defaultBranchName
  )
  if (!before?.canPush) return null
  const after = await readRepositoryIdentity(
    token,
    repoFullName,
    defaultBranchName,
    lastSyncCommit
  )
  return after?.canPush && before.id === after.id ? after.id : null
}

// repos
/**
 * @param {string} token
 * @param {{name: string, description?: string, isPublic?: boolean, org?: string}} options
 */
function createRepo(token, { name, description, isPublic, org }) {
  const url = org
    ? `${GITHUB_API_BASE}/orgs/${org}/repos`
    : `${GITHUB_API_BASE}/user/repos`
  return fetchGitHubJson(
    url,
    {
      method: 'POST',
      headers: buildHeaders(token),
      json: {
        name,
        description,
        private: isPublic !== true,
        auto_init: true,
      },
      signal: AbortSignal.timeout(REQUEST_LONG_TIMEOUT_MS),
    },
    'createRepo'
  )
}

async function _listUserReposPage(token, page) {
  const params = new URLSearchParams({
    page: page.toString(),
    per_page: MAX_PER_PAGE.toString(),
  })

  const { json, response } = await fetchGitHubJsonWithResponse(
    `${GITHUB_API_BASE}/user/repos?${params}`,
    {
      headers: buildHeaders(token),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    '_listUserReposPage'
  )

  const link = response.headers.get('link') || ''
  const hasNext = link.includes('rel="next"')

  return {
    repos: json.map(r => ({
      name: r.name,
      fullName: r.full_name,
      defaultBranchName: r.default_branch,
    })),
    hasNext,
  }
}

async function listUserRepos(token) {
  let all = []
  let page = 1

  while (true) {
    const { repos, hasNext } = await _listUserReposPage(token, page)
    all = all.concat(repos)
    if (!hasNext) break
    page++
  }

  return all
}

// Git (blobs / trees / commits)
function uploadBlob(token, repoFullName, buffer) {
  return fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${repoFullName}/git/blobs`,
    {
      method: 'POST',
      headers: buildHeaders(token),
      json: {
        content: buffer,
        encoding: 'base64',
      },
      signal: AbortSignal.timeout(REQUEST_LONG_TIMEOUT_MS),
    },
    'uploadBlob'
  ).then(r => r.sha)
}

function getBlobStream(token, repoFullName, ref, path) {
  const encodedPath = encodeURIComponent(path).replace(/%2F/g, '/')

  return fetchGitHubStream(
    `${GITHUB_API_BASE}/repos/${repoFullName}/contents/${encodedPath}?ref=${ref}`,
    {
      headers: {
        ...buildHeaders(token),
        Accept: 'application/vnd.github.raw',
      },
      signal: AbortSignal.timeout(REQUEST_LONG_TIMEOUT_MS),
    },
    'getBlobStream'
  )
}

function createTree(token, repoFullName, entries, base_tree) {
  return fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${repoFullName}/git/trees`,
    {
      method: 'POST',
      headers: buildHeaders(token),
      json: {
        tree: entries.map(e => ({
          path: e.path,
          sha: e.sha,
          mode: '100644',
          type: 'blob',
        })),
        ...(base_tree && { base_tree }),
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    'createTree'
  ).then(r => r.sha)
}

/**
 * @param {string} token
 * @param {string} repoFullName
 * @param {{tree: string, message: string, parents?: string[]}} commit
 */
function createCommit(token, repoFullName, { tree, message, parents = [] }) {
  return fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${repoFullName}/git/commits`,
    {
      method: 'POST',
      headers: buildHeaders(token),
      json: {
        tree,
        message,
        parents,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    'createCommit'
  ).then(r => r.sha)
}

function getCommitTree(token, repoFullName, commit) {
  return fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${repoFullName}/git/commits/${commit}`,
    {
      headers: buildHeaders(token),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    'getCommitTree'
  ).then(r => r.tree.sha)
}

function listBlobsAtCommit(token, repoFullName, commit) {
  // can use commit sha here instead of tree sha
  return fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${repoFullName}/git/trees/${commit}?recursive=1`,
    {
      headers: buildHeaders(token),
      signal: AbortSignal.timeout(REQUEST_LONG_TIMEOUT_MS),
    },
    'listBlobsAtCommit'
  ).then(r => {
    if (r.truncated || !Array.isArray(r.tree)) {
      throw new ProviderRequestError(
        'GitHub returned an incomplete file tree',
        {
          status: 502,
        }
      )
    }
    return r.tree
      .filter(entry => entry.type === 'blob')
      .map(({ sha, path }) => ({ sha, path }))
  })
}

/** @param {unknown} value */
function isGitObjectId(value) {
  return (
    typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
  )
}

async function listNewCommitsWithStatus(
  token,
  fullName,
  branchName,
  fromCommit,
  { delegatedPreview = false } = {}
) {
  if (delegatedPreview && !isGitObjectId(fromCommit)) {
    throw new ProviderRequestError('Invalid GitHub preview baseline', {
      status: 409,
    })
  }
  const url = `${GITHUB_API_BASE}/repos/${fullName}/compare/${fromCommit}...${encodeURIComponent(branchName)}`
  const data = await fetchGitHubJson(
    url,
    {
      headers: buildHeaders(token),
      ...(delegatedPreview && { redirect: 'error' }),
      signal: AbortSignal.timeout(
        delegatedPreview
          ? EXACT_REPOSITORY_READ_TIMEOUT_MS
          : REQUEST_LONG_TIMEOUT_MS
      ),
    },
    'listNewCommitsWithStatus'
  )

  const commits = (data.commits || []).map(c => ({
    message: c.commit?.message || '',
    author: {
      name: c.commit?.author?.name || '',
      email: c.commit?.author?.email || '',
      date: c.commit?.author?.date || '',
    },
    sha: c.sha,
  }))
  const diverged = data.status === 'diverged' || data.status === 'behind'
  return { commits, diverged }
}

// branches
function getBranchHead(
  token,
  repoFullName,
  branchName,
  { delegatedPreview = false } = {}
) {
  return fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${repoFullName}/git/ref/heads/${encodeURIComponent(branchName)}`,
    {
      headers: buildHeaders(token),
      ...(delegatedPreview && { redirect: 'error' }),
      signal: AbortSignal.timeout(
        delegatedPreview ? EXACT_REPOSITORY_READ_TIMEOUT_MS : REQUEST_TIMEOUT_MS
      ),
    },
    'getBranchHead'
  ).then(ref => {
    if (delegatedPreview && !isGitObjectId(ref?.object?.sha)) {
      throw new ProviderRequestError('Invalid GitHub branch reference', {
        status: 502,
      })
    }
    return ref.object.sha
  })
}

function createBranch(token, repoFullName, branchName, sha) {
  return fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${repoFullName}/git/refs`,
    {
      method: 'POST',
      headers: buildHeaders(token),
      json: {
        ref: `refs/heads/${branchName}`,
        sha,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    'createBranch'
  )
}

function updateBranch(token, repoFullName, branchName, sha, force = false) {
  return fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${repoFullName}/git/refs/heads/${encodeURIComponent(branchName)}`,
    {
      method: 'PATCH',
      headers: buildHeaders(token),
      json: { sha, force },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    'updateBranch'
  )
}

function deleteBranch(token, repoFullName, branchName) {
  return fetchGitHubNothing(
    `${GITHUB_API_BASE}/repos/${repoFullName}/git/refs/heads/${encodeURIComponent(branchName)}`,
    {
      method: 'DELETE',
      headers: buildHeaders(token),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    'deleteBranch'
  )
}

// merge / compare
/**
 * @param {string} token
 * @param {string} repoFullName
 * @param {string} base
 * @param {string} head Commit SHA to merge
 */
async function mergeBranch(token, repoFullName, base, head) {
  const url = `${GITHUB_API_BASE}/repos/${repoFullName}/merges`
  const options = {
    method: 'POST',
    headers: buildHeaders(token),
    json: { base, head },
    signal: AbortSignal.timeout(REQUEST_LONG_TIMEOUT_MS),
  }
  const { body, response } = await fetchStringWithResponse(
    url,
    withProviderHttpsAgent('github', url, options)
  ).catch(err => normalizeGitHubError(err, 'mergeBranch'))

  if (response.status === 204) {
    const current = await getBranchHead(token, repoFullName, base)
    if (await isCommitIncluded(token, repoFullName, head, current))
      return current
    throw new GitConflictError(
      'GitHub moved the default branch during the merge'
    )
  }

  if (response.status === 201) {
    try {
      const sha = JSON.parse(body)?.sha
      if (typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha)) return sha
    } catch {
      // Keep malformed provider bodies out of user-facing errors and logs.
    }
  }
  throw new ProviderRequestError('GitHub did not return a merge commit', {
    status: 502,
  })
}

/**
 * Whether tip is a descendant of the required commit (or the same commit).
 * @param {string} token
 * @param {string} repoFullName
 * @param {string} required
 * @param {string} tip
 */
async function isCommitIncluded(token, repoFullName, required, tip) {
  if (required === tip) return true
  const result = await fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${repoFullName}/compare/${encodeURIComponent(required)}...${encodeURIComponent(tip)}`,
    {
      headers: buildHeaders(token),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    'isCommitIncluded'
  )
  return result.status === 'ahead' || result.status === 'identical'
}

function compareCommits(token, repoFullName, from, to) {
  return fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${repoFullName}/compare/${from}...${to}`,
    {
      headers: buildHeaders(token),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
    'compareCommits'
  ).then(r => {
    r.files || []
  })
}

// zip
function getRepoZipball(token, repoFullName, sha) {
  return fetchGitHubStream(
    `${GITHUB_API_BASE}/repos/${repoFullName}/zipball/${sha}`,
    {
      headers: buildHeaders(token),
      signal: AbortSignal.timeout(REQUEST_LONG_TIMEOUT_MS),
    },
    'getRepoZipball'
  )
}

export default {
  maxConcurrency,
  getOAuth2Url,
  exchangeCodeForToken,
  refreshAccessToken,
  revokeToken,
  getUser,
  getUserAndOrgs,
  getPushPermission,
  getRepositoryImportId,
  getPersonalRefTarget,
  ...personalAppendApi,
  readPersonalAppendTree,
  getPersonalRefHead,
  updatePersonalRef,
  mergePersonalRef,
  hasRepositoryWritePermission,
  verifyLegacyRepositoryBinding,
  createRepo,
  listUserRepos,
  uploadBlob,
  getBlobStream,
  createTree,
  createCommit,
  getCommitTree,
  listBlobsAtCommit,
  listNewCommitsWithStatus,
  getBranchHead,
  createBranch,
  updateBranch,
  deleteBranch,
  mergeBranch,
  isCommitIncluded,
  compareCommits,
  getRepoZipball,
}
