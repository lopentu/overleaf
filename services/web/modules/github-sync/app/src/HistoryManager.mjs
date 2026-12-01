import Settings from '@overleaf/settings'
import OError from '@overleaf/o-error'
import { fetchJson, fetchStream } from '@overleaf/fetch-utils'
import HistoryManager from '../../../../app/src/Features/History/HistoryManager.mjs'

const urlBase = `${Settings.apis.project_history.url}/project`

async function latestVersion(projectId) {
  const url = `${urlBase}/${projectId}/version`
  try {
    await HistoryManager.promises.flushProject(projectId)
    const json = await fetchJson(url)
    return json.version
  } catch (err) {
    throw OError.tag(
      err,
      'Failed to get the latest project version from history',
      { projectId }
    )
  }
}

async function getProjectSnapshot(projectId, version) {
  const url = `${urlBase}/${projectId}/version/${version}`
  try {
    const snapshot = await fetchJson(url)
    return snapshot.files || {}
  } catch (err) {
    throw OError.tag(err, 'Failed to get the project snapshot from history', {
      projectId,
    })
  }
}

/** @param {string} projectId @param {number} version */
async function getCheckpointSnapshot(projectId, version) {
  const url = `${urlBase}/${projectId}/version/${version}`
  const invalid = () =>
    new OError('GitHub history checkpoint could not be verified', {
      status: 409,
    })
  try {
    const snapshot = await fetchJson(url, {
      size: 16 * 1024 * 1024,
      signal: AbortSignal.timeout(10_000),
    })
    if (
      snapshot?.projectId !== projectId ||
      !snapshot.files ||
      typeof snapshot.files !== 'object' ||
      Array.isArray(snapshot.files)
    )
      throw invalid()
    return snapshot.files
  } catch {
    throw invalid()
  }
}

async function getPathsAtVersion(projectId, version) {
  const url = `${urlBase}/${projectId}/paths/version/${version}`
  try {
    const json = await fetchJson(url)
    return json
  } catch (err) {
    throw OError.tag(err, 'Failed to fetch file paths from history', {
      projectId,
      version,
    })
  }
}

/** @param {string} projectId @param {number} from @param {number} to */
async function getCheckpointFileTreeDiff(projectId, from, to) {
  const reply = await fetchJson(
    `${urlBase}/${projectId}/filetree/diff?from=${from}&to=${to}`,
    {
      size: 4 * 1024 * 1024,
      signal: AbortSignal.timeout(10_000),
    }
  )
  if (!Array.isArray(reply?.diff))
    throw new OError('GitHub History tree diff was not verified', {
      status: 409,
    })
  return reply.diff
}

/** @param {string} projectId @param {number} version @param {string} path @param {number} limit */
async function getCheckpointFileBytes(projectId, version, path, limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 512 * 1024)
    throw new OError('GitHub History blob limit is invalid', { status: 409 })
  const stream = await fetchStream(
    `${urlBase}/${projectId}/version/${version}/${encodeURIComponent(path)}`,
    { signal: AbortSignal.timeout(10_000) }
  )
  const chunks = []
  let size = 0
  try {
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk))
        throw new OError('GitHub History blob encoding changed', {
          status: 409,
        })
      size += chunk.length
      if (size > limit)
        throw new OError('GitHub History blob exceeds the limit', {
          status: 409,
        })
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, size)
  } finally {
    stream.destroy()
  }
}

// response field 'diff' is an array of objects:
// {
//   pathname: string,
//   operation: 'added' | 'removed' | 'edited'| 'renamed' | undefined,
//   ...
// }
async function getProjectFileTreeDiff(projectId, fromV, toV) {
  const url = `${urlBase}/${projectId}/filetree/diff?from=${fromV}&to=${toV}`
  try {
    const json = await fetchJson(url)
    return json.diff || []
  } catch (err) {
    throw OError.tag(err, 'Failed to fetch filetree diff from history', {
      projectId,
      fromV,
      toV,
    })
  }
}

// return file from history as a base64 encoded string
async function getProjectFileBuffer(projectId, version, filePath) {
  const url = `${urlBase}/${projectId}/version/${version}/${encodeURIComponent(filePath)}`
  try {
    const stream = await fetchStream(url)
    return await _streamToBase64(stream)
  } catch (err) {
    throw OError.tag(err, 'Failed to fetch file from history', {
      projectId,
      version,
      filePath,
    })
  }
}

async function _streamToBase64(stream) {
  const parts = []
  let leftover = null

  for await (const chunk of stream) {
    const data = leftover ? Buffer.concat([leftover, chunk]) : chunk

    const remainder = data.length % 3
    const completeLength = data.length - remainder

    if (completeLength > 0) {
      parts.push(data.subarray(0, completeLength).toString('base64'))
    }

    leftover = remainder ? data.subarray(completeLength) : null
  }

  if (leftover) {
    parts.push(leftover.toString('base64'))
  }

  return parts.join('')
}

export default {
  latestVersion,
  getPathsAtVersion,
  getProjectSnapshot,
  getCheckpointSnapshot,
  getCheckpointFileTreeDiff,
  getCheckpointFileBytes,
  getProjectFileBuffer,
  getProjectFileTreeDiff,
}
