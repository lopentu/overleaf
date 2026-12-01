// @ts-check
import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GitHubAppInstallationClient } from '../../app/src/GitHubAppInstallationClient.mjs'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  prepareRequest: vi.fn(),
}))
vi.mock('@overleaf/fetch-utils', () => ({
  fetchJsonWithResponse: mocks.request,
}))
vi.mock(
  '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs',
  () => ({ withProviderHttpsAgent: mocks.prepareRequest })
)

const now = Date.parse('2026-12-01T08:00:00Z')
const appId = 101
const installationId = 202
const repositoryId = 303
const token = 'synthetic.opaque-installation_token'
const expiresAt = now + 60 * 60 * 1000
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
})

/** @param {'read' | 'write'} contents */
function response(contents = 'write') {
  return {
    token,
    expires_at: new Date(expiresAt).toISOString(),
    repository_selection: 'selected',
    repositories: [{ id: repositoryId, full_name: 'lab/synthetic-project' }],
    permissions: { contents, metadata: 'read' },
  }
}

function client() {
  return new GitHubAppInstallationClient({ appId, privateKey })
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  mocks.request.mockReset()
  mocks.prepareRequest.mockReset().mockImplementation((_, __, opts) => opts)
})

afterEach(() => vi.restoreAllMocks())

describe('GitHub App installation tokens', () => {
  it.each(/** @type {const} */ (['read', 'write']))(
    'requests only one repository and Contents %s over the provider transport',
    async contents => {
      mocks.request.mockResolvedValue({
        json: response(contents),
        response: { status: 201 },
      })
      const adapter = client()
      const grant = await adapter.mintToken({
        installationId,
        repositoryId,
        contents,
      })
      const url = 'https://api.github.com/app/installations/202/access_tokens'
      expect(mocks.prepareRequest).toHaveBeenCalledExactlyOnceWith(
        'github',
        url,
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      )
      expect(mocks.request).toHaveBeenCalledExactlyOnceWith(
        url,
        expect.objectContaining({
          method: 'POST',
          redirect: 'error',
          size: 64 * 1024,
          json: {
            repository_ids: [repositoryId],
            permissions: { contents },
          },
        })
      )
      const { Authorization } = mocks.request.mock.calls[0][1].headers
      expect(Authorization).toMatch(/^Bearer /)
      const [header, claims, signature] = Authorization.slice(7).split('.')
      expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
        alg: 'RS256',
        typ: 'JWT',
      })
      expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
        iss: String(appId),
        iat: now / 1000 - 60,
        exp: now / 1000 + 300,
      })
      expect(
        verify(
          'RSA-SHA256',
          Buffer.from(`${header}.${claims}`),
          publicKey,
          Buffer.from(signature, 'base64url')
        )
      ).toBe(true)
      expect(grant).toMatchObject({ contents, repositoryId, expiresAt })
      expect(grant.getAccessToken()).toBe(token)
      expect(inspect(adapter)).not.toMatch(/PrivateKeyObject|BEGIN/)
      expect(inspect(grant)).not.toContain(token)
      expect(JSON.stringify(grant)).not.toContain(token)
      vi.mocked(Date.now).mockReturnValue(expiresAt)
      expect(() => grant.getAccessToken()).toThrow(/expired/)
    }
  )

  it('rejects invalid identifiers and a non-private signing key without a request', async () => {
    expect(
      () => new GitHubAppInstallationClient({ appId, privateKey: publicKey })
    ).toThrow(/configuration/)
    expect(
      () => new GitHubAppInstallationClient({ appId: 0, privateKey })
    ).toThrow(/configuration/)
    await assert.rejects(
      client().mintToken({
        installationId: Number.MAX_SAFE_INTEGER + 1,
        repositoryId,
        contents: 'write',
      }),
      /scope/
    )
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it.each([
    { repositories: [] },
    { repositories: [{ id: repositoryId + 1 }] },
    { repositories: [{ id: repositoryId }, { id: repositoryId + 1 }] },
    { repository_selection: 'all' },
    { permissions: { contents: 'read' } },
    { permissions: { contents: 'write', workflows: 'write' } },
    { token: 'synthetic whitespace' },
    { expires_at: 'not a timestamp' },
    { expires_at: new Date(now).toISOString() },
    { expires_at: new Date(expiresAt + 10 * 60 * 1000).toISOString() },
  ])('refuses a malformed or broader provider grant (%j)', async override => {
    mocks.request.mockResolvedValue({
      json: { ...response(), ...override },
      response: { status: 201 },
    })
    await assert.rejects(
      client().mintToken({ installationId, repositoryId, contents: 'write' }),
      /Invalid GitHub installation token response/
    )
  })

  it('returns only a sanitized error if the provider request fails', async () => {
    mocks.request.mockRejectedValue(
      new Error('provider returned synthetic secret: ' + token)
    )
    const result = await client()
      .mintToken({ installationId, repositoryId, contents: 'write' })
      .catch(error => error)
    expect(result).toMatchObject({
      message: 'GitHub installation token request failed',
    })
    expect(inspect(result)).not.toContain(token)
  })
})

const link = {
  repoId: repositoryId,
  repoFullName: 'Lab-Group/Synthetic.Project',
  defaultBranchName: 'main',
}
const installation = {
  id: installationId,
  app_id: appId,
  account: { login: 'Lab-Group', id: 17 },
  target_id: 17,
  target_type: 'Organization',
  repository_selection: 'selected',
  permissions: { contents: 'write', metadata: 'read' },
  suspended_at: null,
  suspended_by: null,
}
const repository = {
  id: repositoryId,
  full_name: 'LAB-GROUP/synthetic.project',
  default_branch: 'main',
  archived: false,
  disabled: false,
}
const repositoryUrl = 'https://api.github.com/repos/lab-group/synthetic.project'

/** @param {unknown} json @param {number} status */
function reply(json, status = 200) {
  return { json, response: { status } }
}

function acceptInstallation() {
  mocks.request
    .mockResolvedValueOnce(reply(installation))
    .mockResolvedValueOnce(reply(response('read'), 201))
}

describe('verifying the installation for an existing repository link', () => {
  it('asks GitHub for the repository installation using the App JWT and checks the immutable repo with a read-only token', async () => {
    acceptInstallation()
    mocks.request.mockResolvedValueOnce(reply(repository))

    const binding = await client().verifyRepositoryInstallation(link)

    expect(binding).toEqual({ ...link, installationId })
    expect(mocks.request).toHaveBeenCalledTimes(3)
    expect(mocks.request).toHaveBeenNthCalledWith(
      1,
      `${repositoryUrl}/installation`,
      expect.objectContaining({
        method: 'GET',
        redirect: 'error',
        signal: expect.any(AbortSignal),
      })
    )
    expect(mocks.request).toHaveBeenNthCalledWith(
      2,
      `https://api.github.com/app/installations/${installationId}/access_tokens`,
      expect.objectContaining({
        method: 'POST',
        json: {
          repository_ids: [repositoryId],
          permissions: { contents: 'read' },
        },
      })
    )
    expect(mocks.request).toHaveBeenNthCalledWith(
      3,
      repositoryUrl,
      expect.objectContaining({
        method: 'GET',
        redirect: 'error',
        headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
      })
    )
    expect(
      mocks.prepareRequest.mock.calls.map(([provider, url]) => [provider, url])
    ).toEqual([
      ['github', `${repositoryUrl}/installation`],
      [
        'github',
        `https://api.github.com/app/installations/${installationId}/access_tokens`,
      ],
      ['github', repositoryUrl],
    ])
    const jwt = mocks.request.mock.calls[0][1].headers.Authorization.slice(
      'Bearer '.length
    )
    const [header, claims, signature] = jwt.split('.')
    expect(
      verify(
        'RSA-SHA256',
        Buffer.from(`${header}.${claims}`),
        publicKey,
        Buffer.from(signature, 'base64url')
      )
    ).toBe(true)
  })

  it('binds the atomic write node ID only from the verified scoped REST repository', async () => {
    const repositoryNodeId = 'R_kgDOSyntheticOnly'
    acceptInstallation()
    mocks.request.mockResolvedValueOnce(
      reply({ ...repository, node_id: repositoryNodeId })
    )
    expect(
      await client().verifyRepositoryInstallation(link, { includeNodeId: true })
    ).toEqual({
      ...link,
      installationId,
      repositoryNodeId,
    })

    acceptInstallation()
    mocks.request.mockResolvedValueOnce(
      reply({ ...repository, node_id: 'invalid whitespace' })
    )
    await assert.rejects(
      client().verifyRepositoryInstallation(link, { includeNodeId: true }),
      /node ID/
    )

    acceptInstallation()
    mocks.request.mockResolvedValueOnce(
      reply({ ...repository, id: repositoryId + 1, node_id: repositoryNodeId })
    )
    await assert.rejects(
      client().verifyRepositoryInstallation(link, { includeNodeId: true }),
      /approved link/
    )
  })

  it.each([
    'https://github.com/Lab-Group/Synthetic.Project',
    'lab/repo/other',
    'lab/../repo',
    'lab/.',
    'lab/..',
    'lab/repo.git',
    'lab/repo?edit',
    'lab/repo#branch',
    'lab/repo%2Fother',
    'lab/repo\\other',
    'lab/repo\n',
    'bad owner/repo',
    '-lab/repo',
  ])(
    'rejects an invalid repository route %j before sending credentials',
    async repoFullName => {
      await assert.rejects(
        client().verifyRepositoryInstallation({ ...link, repoFullName }),
        /Invalid GitHub repository link/
      )
      expect(mocks.request).not.toHaveBeenCalled()
    }
  )

  it('refuses a legacy link without a pinned numeric repository ID', async () => {
    await assert.rejects(
      client().verifyRepositoryInstallation({ ...link, repoId: undefined }),
      /Invalid GitHub repository link/
    )
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it.each([
    { app_id: appId + 1 },
    { id: 0 },
    { account: { login: 'another-owner', id: 17 } },
    { target_id: 18 },
    { target_type: 'Enterprise' },
    { repository_selection: 'all' },
    { suspended_at: new Date(now).toISOString() },
    { suspended_at: undefined },
    { suspended_by: { login: 'test' } },
    { permissions: { contents: 'read', metadata: 'read' } },
    {
      permissions: { contents: 'write', metadata: 'read', workflows: 'write' },
    },
  ])(
    'refuses an inactive or wrongly scoped installation (%j)',
    async override => {
      mocks.request.mockResolvedValueOnce(
        reply({ ...installation, ...override })
      )
      await assert.rejects(
        client().verifyRepositoryInstallation(link),
        /GitHub repository installation is not eligible/
      )
      expect(mocks.request).toHaveBeenCalledTimes(1)
    }
  )

  it('refuses a renamed repository redirect without following a new name or minting a token', async () => {
    mocks.request.mockResolvedValueOnce(reply(installation, 301))
    await assert.rejects(
      client().verifyRepositoryInstallation(link),
      /GitHub repository installation is not eligible/
    )
    expect(mocks.request).toHaveBeenCalledTimes(1)
    expect(mocks.request.mock.calls[0][1].redirect).toBe('error')
  })

  it.each([
    { id: repositoryId + 1 },
    { full_name: 'Lab-Group/repo-renamed' },
    { full_name: 'other-owner/synthetic.project' },
    { default_branch: 'trunk' },
    { archived: true },
    { disabled: true },
  ])('refuses changed repository metadata (%j)', async override => {
    acceptInstallation()
    mocks.request.mockResolvedValueOnce(reply({ ...repository, ...override }))
    await assert.rejects(
      client().verifyRepositoryInstallation(link),
      /GitHub repository does not match the approved link/
    )
  })

  it('sanitizes provider denial and does not try another installation', async () => {
    mocks.request.mockRejectedValueOnce(
      Object.assign(new Error(`synthetic denied: ${token}`), {
        response: { status: 404 },
      })
    )
    await assert.rejects(client().verifyRepositoryInstallation(link), error => {
      assert.match(
        String(error),
        /GitHub repository installation lookup failed/
      )
      assert.doesNotMatch(inspect(error), /synthetic denied/)
      return true
    })
    expect(mocks.request).toHaveBeenCalledTimes(1)
  })
})
