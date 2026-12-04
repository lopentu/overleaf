// @ts-check
import Path from 'path'
import fs from 'fs'
import { pipeline } from 'node:stream/promises'
import crypto from 'crypto'
import { performance } from 'node:perf_hooks'
import pLimit from 'p-limit'
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import OError from '@overleaf/o-error'
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import ProjectUploadManager from '../../../../app/src/Features/Uploads/ProjectUploadManager.mjs'
import UserGetter from '../../../../app/src/Features/User/UserGetter.mjs'
import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import api from './GitHubApiClient.mjs'
import SyncStateManager from './SyncStateManager.mjs'
import HistoryManager from './HistoryManager.mjs'
import TokenManager from './TokenManager.mjs'
import {
  GitHubExportIncompleteError,
  GitNotLinkedError,
  InvalidTokenError,
  NotFoundError,
  PermissionDeniedError,
  requireNoPendingPull,
  requireNoPersonalMerge,
} from './GitSyncErrors.mjs'

const syncLockManager = LockManager.withTimeout(300)

/** @param {string} userId */
async function getGitConnState(userId) {
  try {
    const token = await TokenManager.getUserToken(userId)
    await api.getUser(token)
    return true
  } catch (err) {
    if (err instanceof InvalidTokenError) {
      logger.debug({ err, userId }, 'token invalid, treating as not connected')
      return false
    }
    throw OError.tag(err, 'failed to validate token', { userId })
  }
}

/**
 * @param {string} userId
 * @param {string} projectId
 */
async function getProjectState(userId, projectId) {
  const projection = {
    _id: 0,
    mergeStatus: 1,
    repoFullName: 1,
    unmergedBranchName: 1,
  }
  const projectState = await SyncStateManager.getProjectState(
    projectId,
    projection
  )
  if (!projectState) {
    /** @type {{ mergeStatus: 'need-export', ownerEmail?: string }} */
    const state = { mergeStatus: 'need-export' }
    try {
      const { owner_ref } = await ProjectGetter.promises.getProject(projectId, {
        owner_ref: 1,
      })
      if (owner_ref.toString() !== userId) {
        state.ownerEmail = await UserGetter.promises.getUserEmail(owner_ref)
      }
    } catch (err) {
      state.ownerEmail = 'nobody@nowhere'
      logger.error({ err }, 'failed get user email')
    }
    return state
  }
  let canPush
  try {
    const token = await TokenManager.getUserToken(userId)
    canPush = await api.getPushPermission(token, projectState.repoFullName)
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof PermissionDeniedError)
      canPush = false
    else throw err
  }
  if (!canPush) {
    /** @type {{ mergeStatus: 'need-permission', ownerEmail?: string }} */
    const state = { mergeStatus: 'need-permission' }
    // send owner's email to collaborator
    // send nothing to the owner
    try {
      const { owner_ref } = await ProjectGetter.promises.getProject(projectId, {
        owner_ref: 1,
      })
      if (owner_ref.toString() !== userId) {
        state.ownerEmail = await UserGetter.promises.getUserEmail(owner_ref)
      }
    } catch (err) {
      logger.error({ err, userId }, 'failed get user email')
      state.ownerEmail = 'nobody@nowhere'
    }
    return { ...projectState, ...state }
  }
  return projectState
}

/**
 * @param {string} userId
 * @param {string} projectId
 */
async function unlinkRepo(userId, projectId) {
  if (Settings.githubSync?.projectDelegationEnabled === true) {
    return syncLockManager.promises.runWithLease(
      'gitSync',
      projectId.toLowerCase(),
      /** @param {import('../../../../app/src/infrastructure/LockManager.mjs').OwnedLease} lease */ lease =>
        unlinkOwnedRepo(userId, projectId, lease)
    )
  }
  return unlinkOwnedRepo(userId, projectId)
}

/** @param {string} userId @param {string} projectId @param {import('../../../../app/src/infrastructure/LockManager.mjs').OwnedLease} [lease] */
async function unlinkOwnedRepo(userId, projectId, lease) {
  const { owner_ref } = await ProjectGetter.promises.getProject(projectId, {
    owner_ref: 1,
  })
  if (owner_ref.toString() !== userId) {
    let ownerEmail
    try {
      ownerEmail = await UserGetter.promises.getUserEmail(owner_ref)
    } catch (err) {
      logger.error({ err, userId }, 'failed get user email')
      ownerEmail = 'nobody@nowhere'
    }
    return ownerEmail
  }
  const link = await SyncStateManager.getProjectState(projectId)
  if (link?.repoId && link.defaultBranchName) {
    const ledger = await SyncStateManager.getRefUpdateLedger(
      link.repoId,
      `refs/heads/${link.defaultBranchName}`
    )
    if (
      ledger?.pending?.projectId === projectId.toLowerCase() &&
      ledger.pending.linkId === link._id.toString()
    )
      throw new OError(
        'An interrupted GitHub push needs owner recovery before unlinking',
        { status: 409 }
      )
  }
  if (lease) {
    const budget = 3_250
    const deadline = await lease.assertHeldFor(budget)
    if (!(deadline - performance.now() >= budget))
      throw new OError(
        'GitHub link changed while unlinking. Refresh and retry.',
        { status: 409 }
      )
  }
  await SyncStateManager.removeProjectState(projectId)
  return null
}

/** @param {string} userId */
async function listUserRepos(userId) {
  const token = await TokenManager.getUserToken(userId)
  return await api.listUserRepos(token)
}

/** @param {string} userId */
async function getUserAndOrgs(userId) {
  const token = await TokenManager.getUserToken(userId)
  return await api.getUserAndOrgs(token)
}

/**
 * @param {string} userId
 * @param {string} projectId
 * @param {{token: string, scope: import('./GitHubProjectDelegation.mjs').AuthorizedInstallation}} [delegated]
 */
async function getMergeOverview(userId, projectId, delegated) {
  const projectSyncState = await SyncStateManager.getProjectState(projectId)
  if (!projectSyncState) throw new GitNotLinkedError(projectId)
  requireNoPendingPull(projectSyncState)
  requireNoPersonalMerge(projectSyncState)
  const {
    repoFullName,
    defaultBranchName,
    lastSyncCommit,
    lastSyncVersion,
    mergeStatus,
  } = projectSyncState

  if (
    delegated &&
    (projectSyncState.delegationRevision !== delegated.scope.revision ||
      projectSyncState.repoId !== delegated.scope.repoId ||
      repoFullName !== delegated.scope.repoFullName ||
      defaultBranchName !== delegated.scope.defaultBranchName)
  ) {
    throw new PermissionDeniedError('GitHub repository link changed', {
      status: 409,
    })
  }
  if (mergeStatus === 'conflict') return null

  const token = delegated?.token ?? (await TokenManager.getUserToken(userId))
  // Reading the latest history version flushes and processes pending edits.
  const isProjectUpdated = delegated
    ? null
    : (await HistoryManager.latestVersion(projectId.toString())) !==
      lastSyncVersion
  try {
    const commitsAndStatus = await api.listNewCommitsWithStatus(
      token,
      repoFullName,
      defaultBranchName,
      lastSyncCommit,
      { delegatedPreview: !!delegated }
    )
    if (commitsAndStatus.diverged && !delegated) {
      await recordPersonalDivergence(projectId, projectSyncState)
    }
    return { ...commitsAndStatus, isProjectUpdated }
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err
    if (delegated) {
      // A compare 404 is ambiguous. The same read grant must still be able to
      // resolve the exact linked branch before treating the history as diverged.
      await api.getBranchHead(token, repoFullName, defaultBranchName, {
        delegatedPreview: true,
      })
      return { commits: [], diverged: true, isProjectUpdated }
    }

    let canPush
    try {
      canPush = await api.getPushPermission(token, repoFullName)
    } catch (error) {
      logger.error({ error }, 'failed to check push permission')
      canPush = false
    }
    if (!canPush) throw err
    await recordPersonalDivergence(projectId, projectSyncState)
    return { commits: [], diverged: true, isProjectUpdated }
  }
}

/** @param {string} projectId @param {NonNullable<Awaited<ReturnType<typeof SyncStateManager.getProjectState>>>} baseline */
async function recordPersonalDivergence(projectId, baseline) {
  if (Settings.githubSync?.projectDelegationWritesEnabled !== true) {
    await SyncStateManager.updateProjectState(projectId, {
      mergeStatus: 'diverged',
    })
    return
  }
  if (baseline.mergeStatus === 'diverged') return
  await syncLockManager.promises.runWithLease(
    'gitSync',
    projectId.toLowerCase(),
    /** @param {import('../../../../app/src/infrastructure/LockManager.mjs').OwnedLease} lease */ async lease => {
      if (
        baseline.repoId &&
        baseline.defaultBranchName &&
        (
          await SyncStateManager.getRefUpdateLedger(
            baseline.repoId,
            `refs/heads/${baseline.defaultBranchName}`
          )
        )?.pending
      )
        throw new OError('GitHub ref requires settlement', { status: 409 })
      const budget = 3_250
      const deadline = await lease.assertHeldFor(budget)
      if (
        !(deadline - performance.now() >= budget) ||
        !(await SyncStateManager.markPersonalPreviewDiverged(
          projectId,
          baseline
        ))
      )
        throw new OError(
          'GitHub sync changed while preparing the preview. Refresh and retry.',
          { status: 409 }
        )
    }
  )
}

/**
 * @param {string} userId
 * @param {string} projectName
 * @param {string} repoFullName
 * @param {string} defaultBranchName
 */
async function importRepo(
  userId,
  projectName,
  repoFullName,
  defaultBranchName
) {
  const token = await TokenManager.getUserToken(userId)
  const [defaultBranchHead, initialRepoId] = await Promise.all([
    api.getBranchHead(token, repoFullName, defaultBranchName),
    api
      .getRepositoryImportId(token, repoFullName, defaultBranchName)
      .catch(() => null),
  ])
  const fsPath = Path.join(
    Settings.path.dumpFolder,
    `github_import_${crypto.randomUUID()}`
  )

  let project_id
  let repoId = null

  try {
    const stream = await api.getRepoZipball(
      token,
      repoFullName,
      defaultBranchHead
    )
    await pipeline(stream, fs.createWriteStream(fsPath))
    if (initialRepoId !== null) {
      const verifiedRepoId = await api
        .getRepositoryImportId(
          token,
          repoFullName,
          defaultBranchName,
          defaultBranchHead
        )
        .catch(() => null)
      if (verifiedRepoId === initialRepoId) repoId = verifiedRepoId
    }

    const { project } =
      await ProjectUploadManager.promises.createProjectFromZipArchiveWithName(
        userId,
        projectName,
        fsPath
      )

    project_id = project?._id
  } catch (err) {
    throw OError.tag(err, 'failed importing git repo', {
      userId,
      projectName,
      repoFullName,
      defaultBranchName,
      fsPath,
    })
  } finally {
    fs.promises.rm(fsPath, { force: true }).catch(() => {})
  }

  try {
    const projectVersion = await HistoryManager.latestVersion(
      project_id.toString()
    )
    await SyncStateManager.createProjectState(project_id, {
      repoFullName,
      ...(repoId !== null && { repoId }),
      mergeStatus: 'clean',
      lastSyncCommit: defaultBranchHead,
      defaultBranchName,
      lastSyncVersion: projectVersion,
    })
  } catch (err) {
    // don't throw up
    logger.error(
      { err, userId, projectId: project_id.toString(), repoFullName },
      'Failed to create state of imported repo'
    )
  }

  return project_id
}

/** @param {string} projectId */
async function ensureProjectIsNotLinked(projectId) {
  if (await SyncStateManager.getProjectState(projectId)) {
    throw new OError('Project is already linked to Git server', { projectId })
  }
}

/**
 * @param {string} userId
 * @param {string} projectId
 * @param {{ name: string, description?: string, isPublic?: boolean, org?: string }} repoOptions
 */
async function exportProject(userId, projectId, repoOptions) {
  if (typeof repoOptions?.name !== 'string' || !repoOptions.name) {
    throw new OError('A GitHub repository name is required', { status: 400 })
  }
  return syncLockManager.promises.runWithLock(
    'gitSync',
    projectId,
    async () => {
      const project = await ProjectGetter.promises.getProject(projectId, {
        owner_ref: 1,
      })
      const ownerId = project?.owner_ref
      if (!ownerId || ownerId.toString() !== userId) {
        throw new PermissionDeniedError(
          'Only the project owner can export to GitHub',
          { status: 403 }
        )
      }
      await ensureProjectIsNotLinked(projectId)

      const token = await TokenManager.getUserToken(userId)
      await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)

      /** @type {unknown} */
      const currentVersion = await HistoryManager.latestVersion(projectId)
      if (
        typeof currentVersion !== 'number' ||
        !Number.isSafeInteger(currentVersion) ||
        currentVersion < 0
      ) {
        throw new OError('Invalid project history version', { projectId })
      }

      /** @type {{ paths?: unknown } | null | undefined} */
      const snapshot = await HistoryManager.getPathsAtVersion(
        projectId,
        currentVersion
      )
      const paths = snapshot?.paths
      if (
        !Array.isArray(paths) ||
        !paths.every(path => typeof path === 'string')
      ) {
        throw new OError('Invalid project snapshot', {
          projectId,
          currentVersion,
        })
      }

      const limit = pLimit(api.maxConcurrency)
      const claimId = await SyncStateManager.claimProjectExport(
        projectId,
        userId,
        repoOptions
      )
      let outcomeUnconfirmed = false
      try {
        // Another export may have finished while this request loaded history.
        await ensureProjectIsNotLinked(projectId)
        outcomeUnconfirmed = true
        const repository = await api
          .createRepo(token, repoOptions)
          .catch(error => {
            const { status } = /** @type {{status?: unknown}} */ (
              OError.getFullInfo(error)
            )
            outcomeUnconfirmed = !(
              typeof status === 'number' &&
              status >= 400 &&
              status < 500 &&
              status !== 408
            )
            throw error
          })
        const {
          id: repoId,
          full_name: repoFullName,
          default_branch: defaultBranchName,
        } = repository ?? {}
        if (typeof repoFullName !== 'string' || !repoFullName) {
          throw new OError(
            'GitHub repository creation could not be confirmed',
            {
              projectId,
              claimId,
            }
          )
        }
        outcomeUnconfirmed = false

        try {
          if (typeof defaultBranchName !== 'string' || !defaultBranchName) {
            throw new OError('GitHub did not report a default branch')
          }
          const seedCommit = await api.getBranchHead(
            token,
            repoFullName,
            defaultBranchName
          )
          // Hold the claim until every upload has settled, even when one fails.
          const uploads = await Promise.allSettled(
            paths.map(path =>
              limit(async () => {
                const buffer = await HistoryManager.getProjectFileBuffer(
                  projectId,
                  currentVersion,
                  path
                )
                const sha = await api.uploadBlob(token, repoFullName, buffer)
                return { path, sha }
              })
            )
          )
          const blobData = uploads.map(upload => {
            if (upload.status === 'rejected') throw upload.reason
            return upload.value
          })

          const tree = await api.createTree(token, repoFullName, blobData)
          const initialCommit = await api.createCommit(token, repoFullName, {
            tree,
            message: 'Initial Overleaf import',
            parents: [seedCommit],
          })
          await api.updateBranch(
            token,
            repoFullName,
            defaultBranchName,
            initialCommit
          )

          outcomeUnconfirmed = true
          const state = await SyncStateManager.createProjectState(projectId, {
            mergeStatus: 'clean',
            defaultBranchName,
            lastSyncCommit: initialCommit,
            lastSyncVersion: currentVersion,
            repoFullName,
            ...(typeof repoId === 'number' &&
              Number.isSafeInteger(repoId) &&
              repoId > 0 && { repoId }),
          })
          outcomeUnconfirmed = false
          return state
        } catch (error) {
          throw new GitHubExportIncompleteError(projectId, repoFullName, error)
        }
      } finally {
        if (outcomeUnconfirmed) {
          logger.warn(
            { projectId, claimId },
            'Retaining GitHub export claim after an unconfirmed write'
          )
        } else {
          await SyncStateManager.releaseProjectExport(projectId, claimId).catch(
            error => {
              logger.warn(
                { error, projectId, claimId },
                'Failed to release GitHub export claim'
              )
            }
          )
        }
      }
    }
  )
}

export default {
  exportProject,
  getProjectState,
  unlinkRepo,
  importRepo,
  getGitConnState,
  listUserRepos,
  getUserAndOrgs,
  getMergeOverview,
}
