// @ts-check
import logger from '@overleaf/logger'
import Settings from '@overleaf/settings'
import { Readable } from 'node:stream'
import fetch from 'node-fetch'
import LinkedFilesErrors from './LinkedFilesErrors.mjs'
import LinkedFilesHandler from './LinkedFilesHandler.mjs'
import { callbackify } from '@overleaf/promise-utils'
import { FileTooLargeError } from '../Errors/Errors.js'
import { withProviderHttpsAgent } from '../Integrations/ProviderHttpsAgent.mjs'

const { FeatureNotAvailableError, InvalidUrlError, UrlFetchFailedError } =
  LinkedFilesErrors
const DRIVE_DOWNLOAD = 'https://drive.google.com/uc'
const ID = /^[A-Za-z0-9_-]{1,256}$/
const REQUEST_TIMEOUT_MS = 30_000

/** @typedef {{provider: string, url: string, importedAt?: Date | string}} UrlLinkedFileData */

/** @param {string} raw */
function sharedDriveUrl(raw) {
  let target
  try {
    if (typeof raw !== 'string' || raw.length > 1024 || raw !== raw.trim()) {
      throw new Error()
    }
    target = new URL(raw)
  } catch {
    throw new InvalidUrlError('invalid shared Drive download URL')
  }
  const params = target.searchParams
  const id = params.get('id')
  const key = params.get('resourcekey')
  if (
    target.origin !== 'https://drive.google.com' ||
    target.pathname !== '/uc' ||
    target.username ||
    target.password ||
    target.hash ||
    [...params.keys()].some(
      name => !['export', 'id', 'resourcekey'].includes(name)
    ) ||
    params.getAll('export').length !== 1 ||
    params.get('export') !== 'download' ||
    params.getAll('id').length !== 1 ||
    id === null ||
    !ID.test(id) ||
    params.getAll('resourcekey').length > 1 ||
    (key !== null && !ID.test(key))
  ) {
    throw new InvalidUrlError('invalid shared Drive download URL')
  }
  // Rebuild only the documented query fields. The resource key is retained
  // in linked-file metadata for Refresh but never written to request logs.
  const canonical = new URL(DRIVE_DOWNLOAD)
  canonical.searchParams.set('export', 'download')
  canonical.searchParams.set('id', id)
  if (key !== null) canonical.searchParams.set('resourcekey', key)
  return canonical
}

/**
 * @param {string} projectId
 * @param {UrlLinkedFileData} linkedFileData
 * @param {string} name
 * @param {string} parentFolderId
 * @param {string} userId
 * @param {unknown} _historySource
 */
async function createLinkedFile(
  projectId,
  linkedFileData,
  name,
  parentFolderId,
  userId,
  _historySource
) {
  if (
    Settings.enableManagedDriveLinkedFiles !== true ||
    typeof Settings.providerHttpsProxy !== 'string' ||
    Settings.providerHttpsProxy === '' ||
    !Number.isSafeInteger(Settings.maxUploadSize) ||
    Settings.maxUploadSize <= 0
  ) {
    throw new FeatureNotAvailableError(
      'managed shared Drive files are disabled'
    )
  }
  const url = sharedDriveUrl(linkedFileData.url)
  const data = {
    provider: 'url',
    url: url.href,
    ...(linkedFileData.importedAt === undefined
      ? {}
      : { importedAt: linkedFileData.importedAt }),
  }
  logger.info({ projectId, userId }, 'create shared Drive linked file')
  /** @type {Readable | undefined} */
  let stream
  try {
    // Use the managed CONNECT agent and one deadline over the entire download.
    // Use node-fetch here so generic fetch diagnostic logging cannot retain a
    // capability-bearing URL or provider response body on timeout/error.
    const options = withProviderHttpsAgent('drive', url, {
      method: 'GET',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      follow: 3,
    })
    const response = await fetch(url, options)
    if (response.body instanceof Readable) stream = response.body
    if (!response.ok) {
      if (response.status === 413) throw new FileTooLargeError('file too large')
      const status = response.status
      throw new UrlFetchFailedError('url fetch failed', { status })
    }
    const type = response.headers
      .get('content-type')
      ?.split(';')[0]
      .trim()
      .toLowerCase()
    if (
      !stream ||
      !type ||
      type === 'text/html' ||
      type === 'application/xhtml+xml'
    ) {
      throw new UrlFetchFailedError('url fetch failed')
    }
    // The existing import stream enforces the configured project upload limit.
    const file = await LinkedFilesHandler.promises.importFromStream(
      projectId,
      stream,
      data,
      name,
      parentFolderId,
      userId
    )
    return file._id
  } catch (error) {
    if (error instanceof FileTooLargeError)
      throw new FileTooLargeError('file too large')
    if (error instanceof UrlFetchFailedError) throw error
    // Do not retain raw provider exceptions: these can carry the shared URL.
    throw new UrlFetchFailedError('url fetch failed')
  } finally {
    stream?.destroy()
  }
}

// Refresh follows the same provider policy, using the stored direct URL.
const refreshLinkedFile = createLinkedFile

export default {
  createLinkedFile: callbackify(createLinkedFile),
  refreshLinkedFile: callbackify(refreshLinkedFile),
  promises: { createLinkedFile, refreshLinkedFile },
}
