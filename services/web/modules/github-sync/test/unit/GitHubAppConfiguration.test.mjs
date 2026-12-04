// @ts-check
import { generateKeyPairSync } from 'node:crypto'
import { constants } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ open: vi.fn(), warn: vi.fn() }))
vi.mock('node:fs/promises', () => ({ open: mocks.open }))
vi.mock('@overleaf/logger', () => ({ default: { warn: mocks.warn } }))

const { loadGitHubAppInstallationClient } =
  await import('../../app/src/GitHubAppConfiguration.mjs')
const { GitHubAppInstallationClient } =
  await import('../../app/src/GitHubAppInstallationClient.mjs')
const fixturePem = Buffer.from(
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey
)
const enabled = {
  GITHUB_SYNC_PROJECT_DELEGATION_ENABLED: 'true',
  GITHUB_SYNC_DELEGATION_APP_ID: '12345',
}

function fixture({
  uid = 0,
  mode = 0o640,
  regular = true,
  pem = fixturePem,
} = {}) {
  const file = {
    stat: vi.fn().mockResolvedValue({
      uid,
      mode,
      size: pem.length,
      isFile: () => regular,
    }),
    read: vi.fn().mockImplementation((/** @type {Buffer} */ target) => {
      pem.copy(target)
      return Promise.resolve({ bytesRead: pem.length })
    }),
    close: vi.fn().mockResolvedValue(undefined),
  }
  mocks.open.mockResolvedValue(file)
  return file
}

describe('GitHub App startup configuration', () => {
  beforeEach(() => {
    mocks.open.mockReset()
    mocks.warn.mockReset()
  })

  it('opens no file unless delegation is explicitly enabled', async () => {
    expect(await loadGitHubAppInstallationClient({})).toBeUndefined()
    expect(
      await loadGitHubAppInstallationClient({
        ...enabled,
        GITHUB_SYNC_PROJECT_DELEGATION_ENABLED: 'false',
      })
    ).toBeUndefined()
    expect(mocks.open).not.toHaveBeenCalled()
    expect(mocks.warn).not.toHaveBeenCalled()
  })

  it('loads a protected root-owned mount and removes the read buffer', async () => {
    const file = fixture()
    const client = await loadGitHubAppInstallationClient(enabled)
    expect(client).toBeInstanceOf(GitHubAppInstallationClient)
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith(
      '/run/secrets/overleaf-github-app-private-key',
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    )
    expect(file.close).toHaveBeenCalledTimes(1)
    expect(
      file.read.mock.calls[0][0].every(
        (/** @type {number} */ value) => value === 0
      )
    ).toBe(true)
    expect(mocks.warn).not.toHaveBeenCalled()
  })

  for (const options of [{ uid: 33 }, { mode: 0o644 }, { regular: false }]) {
    it(`rejects unsafe key metadata ${JSON.stringify(options)} before reading`, async () => {
      const file = fixture(options)
      expect(await loadGitHubAppInstallationClient(enabled)).toBeUndefined()
      expect(file.read).not.toHaveBeenCalled()
      expect(file.close).toHaveBeenCalledTimes(1)
    })
  }

  it('disables the optional feature for invalid IDs and key files with a fixed warning', async () => {
    expect(
      await loadGitHubAppInstallationClient({
        ...enabled,
        GITHUB_SYNC_DELEGATION_APP_ID: '12345example-synthetic-private-path',
      })
    ).toBeUndefined()
    expect(mocks.open).not.toHaveBeenCalled()
    mocks.open.mockRejectedValueOnce(new Error('synthetic filesystem value'))
    expect(await loadGitHubAppInstallationClient(enabled)).toBeUndefined()
    const file = fixture({ pem: Buffer.from('synthetic invalid key') })
    expect(await loadGitHubAppInstallationClient(enabled)).toBeUndefined()
    expect(file.close).toHaveBeenCalledTimes(1)
    expect(mocks.warn.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [
        'GitHub project delegation is unavailable because the App configuration is invalid',
      ])
    )
  })
})
