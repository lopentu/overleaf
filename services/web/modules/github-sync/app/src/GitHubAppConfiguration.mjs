// @ts-check
import { createPrivateKey } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import logger from '@overleaf/logger'

import { GitHubAppInstallationClient } from './GitHubAppInstallationClient.mjs'

const keyPath = '/run/secrets/overleaf-github-app-private-key'
const maxKeyBytes = 16 * 1024
const privateModes = new Set([0o400, 0o440, 0o600, 0o640])

async function loadSigner() {
  const file = await open(
    keyPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  )
  const bytes = Buffer.alloc(maxKeyBytes + 1)
  try {
    const stat = await file.stat()
    if (
      !stat.isFile() ||
      stat.uid !== 0 ||
      !privateModes.has(stat.mode & 0o7777) ||
      stat.size <= 0 ||
      stat.size > maxKeyBytes
    ) {
      throw new TypeError('Invalid GitHub App key file')
    }
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== stat.size)
      throw new TypeError('GitHub App key file changed')
    return createPrivateKey(bytes.subarray(0, bytesRead))
  } finally {
    bytes.fill(0)
    await file.close()
  }
}

/** @param {NodeJS.ProcessEnv} env */
export async function loadGitHubAppInstallationClient(env) {
  if (env.GITHUB_SYNC_PROJECT_DELEGATION_ENABLED !== 'true') return undefined
  try {
    const identifier = env.GITHUB_SYNC_DELEGATION_APP_ID ?? ''
    const appId = Number(identifier)
    if (!/^[1-9][0-9]*$/.test(identifier) || !Number.isSafeInteger(appId)) {
      throw new TypeError('Invalid GitHub App ID')
    }
    const privateKey = await loadSigner()
    return new GitHubAppInstallationClient({ appId, privateKey })
  } catch {
    // Fail closed for delegation and keep the personal integration available.
    logger.warn(
      'GitHub project delegation is unavailable because the App configuration is invalid'
    )
    return undefined
  }
}
