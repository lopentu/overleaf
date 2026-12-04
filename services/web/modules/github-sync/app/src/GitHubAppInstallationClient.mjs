// @ts-check
import { KeyObject, sign } from 'node:crypto'
import { z } from 'zod'
import { fetchJsonWithResponse } from '@overleaf/fetch-utils'

import { withProviderHttpsAgent } from '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs'
import { ProviderRequestError } from './GitSyncErrors.mjs'

const githubApi = 'https://api.github.com'
const jwtHeader = Buffer.from('{"alg":"RS256","typ":"JWT"}').toString(
  'base64url'
)
const id = z.number().int().positive()
export const repositoryNodeId = z.string().regex(/^[!-~]{1,256}$/)
const contents = z.enum(['read', 'write'])
const repositoryLink = z.strictObject({
  repoId: id,
  repoFullName: z.string(),
  defaultBranchName: z.string().min(1),
})
const repositoryInstallation = z.object({
  id,
  app_id: id,
  account: z.object({ id, login: z.string() }),
  target_id: id,
  target_type: z.enum(['User', 'Organization']),
  repository_selection: z.literal('selected'),
  permissions: z.strictObject({
    contents: z.literal('write'),
    metadata: z.literal('read'),
  }),
  suspended_at: z.null(),
  suspended_by: z.null(),
})
export const repositoryMetadata = z.object({
  id,
  full_name: z.string(),
  default_branch: z.string(),
  archived: z.literal(false),
  disabled: z.literal(false),
})
const scopeSchema = z.strictObject({
  installationId: id,
  repositoryId: id,
  contents,
})
const responseSchema = z.object({
  // Treat both legacy and stateless installation tokens as opaque bearer values.
  token: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[A-Za-z0-9._~+/-]+=*$/),
  expires_at: z.iso.datetime(),
  repository_selection: z.literal('selected'),
  repositories: z.tuple([z.object({ id })]),
  permissions: z.strictObject({
    contents,
    metadata: z.literal('read').optional(),
  }),
})
const maxLifetimeMs = 60 * 60 * 1000
const clockSkewMs = 30 * 1000

/** @param {string} fullName */
export function repositoryRoute(fullName) {
  const match =
    /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9_.-]{1,100})$/i.exec(
      fullName
    )
  if (!match) return null
  const owner = match[1].toLowerCase()
  const repo = match[2].toLowerCase()
  if (repo === '.' || repo === '..' || repo.endsWith('.git')) return null
  return { owner, path: `${owner}/${repo}` }
}

/** @typedef {{ appId: number, privateKey: KeyObject }} GitHubAppConfiguration */
/** @typedef {z.infer<typeof scopeSchema>} GitHubInstallationScope */
/** @typedef {z.infer<typeof repositoryLink> & { installationId: number, repositoryNodeId?: string }} VerifiedRepositoryInstallation */
/**
 * @typedef {Readonly<{
 *   repositoryId: number,
 *   contents: GitHubInstallationScope['contents'],
 *   expiresAt: number,
 *   getAccessToken: () => string,
 * }>} GitHubInstallationGrant
 */

/**
 * Verify repository installations and mint scoped tokens independently of users' OAuth credentials.
 * The deployment caller supplies a private KeyObject from its protected store.
 */
export class GitHubAppInstallationClient {
  #appId
  #privateKey

  /** @param {GitHubAppConfiguration} configuration */
  constructor({ appId, privateKey }) {
    if (
      !id.safeParse(appId).success ||
      !(privateKey instanceof KeyObject) ||
      privateKey.type !== 'private' ||
      privateKey.asymmetricKeyType !== 'rsa' ||
      (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
    ) {
      throw new TypeError('Invalid GitHub App configuration')
    }
    this.#appId = appId
    this.#privateKey = privateKey
  }

  #jwt() {
    const now = Math.floor(Date.now() / 1000)
    const claims = Buffer.from(
      JSON.stringify({
        iss: String(this.#appId),
        iat: now - 60,
        exp: now + 300,
      })
    ).toString('base64url')
    const message = `${jwtHeader}.${claims}`
    const signature = sign('RSA-SHA256', Buffer.from(message), this.#privateKey)
    return `${message}.${signature.toString('base64url')}`
  }

  /**
   * @param {string} url
   * @param {string} failure
   * @param {{ token?: string, json?: { repository_ids: number[], permissions: { contents: GitHubInstallationScope['contents'] } } }} [options]
   */
  async #request(url, failure, { token, json } = {}) {
    try {
      return await fetchJsonWithResponse(
        url,
        withProviderHttpsAgent('github', url, {
          method: json ? 'POST' : 'GET',
          redirect: 'error',
          size: 64 * 1024,
          signal: AbortSignal.timeout(10_000),
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token ?? this.#jwt()}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'Overleaf-CEP-GitHub-Sync',
          },
          json,
        })
      )
    } catch {
      // The underlying request error can contain a provider response body.
      throw new ProviderRequestError(failure, { status: 502 })
    }
  }

  /**
   * Supply the current approved link from project state. An installation lookup
   * is name-based, so also prove the stored numeric identity and default branch.
   * @param {{ repoId?: number | null, repoFullName: string, defaultBranchName?: string | null }} approvedLink
   * @param {{ includeNodeId?: boolean }} [options]
   * @returns {Promise<VerifiedRepositoryInstallation>}
   */
  async verifyRepositoryInstallation(
    approvedLink,
    { includeNodeId = false } = {}
  ) {
    const link = repositoryLink.safeParse(approvedLink)
    const route = link.success ? repositoryRoute(link.data.repoFullName) : null
    if (!link.success || !route)
      throw new TypeError('Invalid GitHub repository link')

    const url = `${githubApi}/repos/${route.path}`
    const lookup = await this.#request(
      `${url}/installation`,
      'GitHub repository installation lookup failed'
    )
    const installation = repositoryInstallation.safeParse(lookup.json)
    if (
      lookup.response.status !== 200 ||
      !installation.success ||
      installation.data.app_id !== this.#appId ||
      installation.data.account.login.toLowerCase() !== route.owner ||
      installation.data.account.id !== installation.data.target_id
    ) {
      throw new ProviderRequestError(
        'GitHub repository installation is not eligible',
        { status: 502 }
      )
    }

    const installationId = installation.data.id
    const grant = await this.mintToken({
      installationId,
      repositoryId: link.data.repoId,
      contents: 'read',
    })
    const metadata = await this.#request(
      url,
      'GitHub repository metadata lookup failed',
      {
        token: grant.getAccessToken(),
      }
    )
    const repository = repositoryMetadata.safeParse(metadata.json)
    if (
      metadata.response.status !== 200 ||
      !repository.success ||
      repository.data.id !== link.data.repoId ||
      repositoryRoute(repository.data.full_name)?.path !== route.path ||
      repository.data.default_branch !== link.data.defaultBranchName
    ) {
      throw new ProviderRequestError(
        'GitHub repository does not match the approved link',
        { status: 502 }
      )
    }
    const binding = { ...link.data, installationId }
    if (!includeNodeId) return binding

    // Read the opaque GraphQL ID from the same response as the verified REST ID.
    const node = repositoryNodeId.safeParse(metadata.json?.node_id)
    if (!node.success)
      throw new ProviderRequestError(
        'GitHub repository node ID is unavailable',
        {
          status: 502,
        }
      )
    return { ...binding, repositoryNodeId: node.data }
  }

  /**
   * Scope must come from the locally authorized project link, not request data.
   * @param {GitHubInstallationScope} requestedScope
   * @returns {Promise<GitHubInstallationGrant>}
   */
  async mintToken(requestedScope) {
    const scope = scopeSchema.safeParse(requestedScope)
    if (!scope.success) throw new TypeError('Invalid GitHub installation scope')

    const { installationId, repositoryId, contents } = scope.data
    const url = `${githubApi}/app/installations/${installationId}/access_tokens`
    const reply = await this.#request(
      url,
      'GitHub installation token request failed',
      {
        json: {
          repository_ids: [repositoryId],
          permissions: { contents },
        },
      }
    )

    const result = responseSchema.safeParse(reply.json)
    const now = Date.now()
    const expiresAt = result.success ? Date.parse(result.data.expires_at) : NaN
    if (
      reply.response.status !== 201 ||
      !result.success ||
      result.data.repositories[0].id !== repositoryId ||
      result.data.permissions.contents !== contents ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + maxLifetimeMs + clockSkewMs
    ) {
      throw new ProviderRequestError(
        'Invalid GitHub installation token response',
        { status: 502 }
      )
    }

    const token = result.data.token
    return Object.freeze({
      repositoryId,
      contents,
      expiresAt,
      getAccessToken() {
        if (Date.now() >= expiresAt) {
          throw new ProviderRequestError('GitHub installation token expired', {
            status: 401,
          })
        }
        return token
      },
    })
  }
}
