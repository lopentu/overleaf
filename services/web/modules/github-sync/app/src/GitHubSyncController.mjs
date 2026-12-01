import { expressify } from '@overleaf/promise-utils'
import logger from '@overleaf/logger'
import OError from '@overleaf/o-error'
import Settings from '@overleaf/settings'
import HttpErrorHandler from '../../../../app/src/Features/Errors/HttpErrorHandler.mjs'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import Csrf from '../../../../app/src/infrastructure/Csrf.mjs'
import GitHubSyncHandler from './GitHubSyncHandler.mjs'
import TokenManager from './TokenManager.mjs'
import api from './GitHubApiClient.mjs'
import { doGitMerge } from './GitMerge.mjs'
import {
  InvalidTokenError,
  AlreadyExistsError,
  GitHubExportIncompleteError,
  GitHubPersonalMergePendingError,
  GitHubPullPendingError,
} from './GitSyncErrors.mjs'

const recoveryProblems = {
  'attempt-changed':
    'The recovery attempt changed. Refresh the recovery status and select the current attempt.',
  'verification-missing':
    'The pull stopped before full verification. The project owner must review the interrupted changes.',
  'checkpoint-changed':
    'The saved sync checkpoint changed. Refresh sync status before retrying.',
  'proof-mismatch':
    'The current project or GitHub checkpoint differs from the recorded attempt. Review both sides before retrying.',
  'checkpoint-unconfirmed':
    'Recovery could not confirm the checkpoint. Refresh recovery status before taking another action.',
  'mixed-changes':
    'Both the project and GitHub changed. Review both sides before syncing.',
  'manual-conflict': 'Resolve this conflict in the personal GitHub workflow.',
  'pull-pending':
    'An interrupted pull needs project-owner recovery before another sync can run.',
  'ref-pending':
    'An interrupted push needs project-owner recovery before another sync can run.',
  'personal-sync-pending':
    'A personal GitHub sync is running or interrupted. Review its status before another sync.',
  'empty-diff': 'The saved project version has no file changes to publish.',
}

function problemResponse(res, code) {
  const known = Object.hasOwn(recoveryProblems, code)
    ? code
    : 'checkpoint-changed'
  return res.status(409).json({ code: known, message: recoveryProblems[known] })
}

async function delegationContext(mode, revision) {
  if (Settings.githubSync?.projectDelegationEnabled !== true) {
    if ((mode === undefined || mode === 'personal') && revision === undefined)
      return null
    throw new OError('GitHub project delegation is unavailable', {
      status: 404,
    })
  }
  const { default: service } = await import('./GitHubDelegatedSync.mjs')
  return { service, selection: service.parseSelection(mode, revision) }
}

function delegationErrorResponse(err, res, projectId, action) {
  const info = OError.getFullInfo(err)
  const status = info?.status || 500
  logger.warn(
    { projectId, status, action },
    'GitHub project delegation request failed'
  )
  if (status === 409) {
    const code =
      err instanceof GitHubPullPendingError
        ? 'pull-pending'
        : err instanceof GitHubPersonalMergePendingError
          ? 'personal-sync-pending'
          : info.githubDelegationProblem
    if (
      action === 'sync' ||
      action === 'recover' ||
      (action === 'preview' && Object.hasOwn(recoveryProblems, code))
    )
      return problemResponse(res, code)
  }
  return res
    .status(status)
    .json({ message: 'GitHub project delegation request failed' })
}

async function getConnectionStatus(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)

  try {
    const isConnected = await GitHubSyncHandler.getGitConnState(userId)
    res.json(isConnected)
  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info }, 'failed to check user connection')
    return res.status(errStatus).json({ message: err.message })
  }
}

async function getProjectState(req, res) {
  const { project_id: projectId } = req.params
  const userId = SessionManager.getLoggedInUserId(req.session)

  try {
    const context = await delegationContext(
      req.query?.mode,
      req.query?.revision
    )
    const pss = context
      ? await context.service.state(projectId, userId, context.selection)
      : await GitHubSyncHandler.getProjectState(userId, projectId)
    return res.json(pss)
  } catch (err) {
    if (
      Settings.githubSync?.projectDelegationEnabled === true ||
      req.query?.mode === 'delegated'
    )
      return delegationErrorResponse(err, res, projectId, 'state')
    const info = OError.getFullInfo(err)
    const errStatus = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info }, 'failed get project sync state')
    return res.status(errStatus).json({ message: err.message })
  }
}

async function getUserAndOrgs(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const userAndOrgs = await GitHubSyncHandler.getUserAndOrgs(userId)
  res.json(userAndOrgs)
}
async function listUserRepos(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)

  try {
    const repos = await GitHubSyncHandler.listUserRepos(userId)
    res.json({ repos })
  } catch (err) {
    if (err instanceof InvalidTokenError) {
      return res.json(null)
    }
    const info = OError.getFullInfo(err)
    const errStatus = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ userId, info }, 'Failed to get repositories list')
    return res.status(errStatus).json({ message: err.message })
  }
}

async function getMergeOverview(req, res) {
  const { project_id: projectId } = req.params
  const userId = SessionManager.getLoggedInUserId(req.session)
  try {
    const context = await delegationContext(
      req.query?.mode,
      req.query?.revision
    )
    const commitsAndStatus =
      context?.selection.mode === 'delegated'
        ? await context.service.readCredentialRunner(
            projectId,
            userId,
            context.selection
          )((token, scope) =>
            GitHubSyncHandler.getMergeOverview(userId, projectId, {
              token,
              scope,
            })
          )
        : await GitHubSyncHandler.getMergeOverview(userId, projectId)
    res.json(commitsAndStatus)
  } catch (err) {
    if (req.query?.mode === 'delegated')
      return delegationErrorResponse(err, res, projectId, 'preview')
    const info = OError.getFullInfo(err)
    const errStatus = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info, projectId }, 'Error listing commits since last sync')
    return res.status(errStatus).json({ message: err.message })
  }
}

// Import a GitHub repository as a new project
async function importRepo(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const { name, fullName, defaultBranchName } = req.body

  try {
    const projectId = await GitHubSyncHandler.importRepo(
      userId,
      name,
      fullName,
      defaultBranchName
    )
    res.json({ projectId })
  } catch (error) {
    logger.error(
      { error, userId },
      'Failed to import git repository from server'
    )
    res.status(error.status || 500).json({ message: error.message })
  }
}

// Redirect user to Git server OAuth2 authorization URL
async function oauth2(req, res) {
  const oauth2Url = api.getOAuth2Url()
  oauth2Url.searchParams.append('state', req.csrfToken())
  res.redirect(oauth2Url.toString())
}

// callback
async function oauth2Callback(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const { code, state } = req.query

  try {
    await Csrf.promises.validateToken(state, req.session)
  } catch {
    HttpErrorHandler.forbidden(req, res, 'Invalid CSRF token')
    return
  }

  let token
  try {
    token = await api.exchangeCodeForToken(code)
  } catch {
    logger.error({ userId }, 'Failed to obtain access token from Git server')
  }
  if (!token) {
    HttpErrorHandler.badRequest(
      req,
      res,
      'Failed to obtain access token from Git server'
    )
    return
  }

  try {
    await TokenManager.saveUserToken(userId, token)
  } catch (error) {
    const originalStatus = OError.getFullInfo(error)?.status
    const status =
      Number.isInteger(originalStatus) &&
      originalStatus >= 400 &&
      originalStatus <= 599
        ? originalStatus
        : 500
    const failure = new OError('GitHub credential storage failed', { status })
    logger.error({ userId, status }, 'Error saving user token')
    HttpErrorHandler.handleErrorByStatusCode(req, res, failure, status)
    return
  }

  // Save success message in session to display on redirect
  req.session.projectSyncSuccessMessage = req.i18n.translate(
    'github_successfully_linked_description'
  )
  res.redirect('/user/settings?oauth-complete=github#project-sync')
}

// Unlink user's Git server account
async function unlink(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  try {
    await TokenManager.removeUserToken(userId)
  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info, userId }, 'Error removing user credentials')
    return res.status(errStatus).json({ message: err.message })
  }
  res.sendStatus(200)
}

// Export project to Git server
// Expected req.body:
//   name (string): repository name
//   description (string, optional): repository description
//   isPublic (boolean, optional): if true, the repository is public
//   org (string, optional): if provided, repository will be created under this organization

async function exportProject(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const { project_id: projectId } = req.params

  try {
    await GitHubSyncHandler.exportProject(userId, projectId, req.body)
  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info, projectId }, 'Error exporting project')
    if (err instanceof GitHubExportIncompleteError) {
      return res.status(errStatus).json({
        key: 'github_export_incomplete',
        repoFullName: err.repoFullName,
        message: err.message,
      })
    }
    let key = 'github_validation_check'
    if (err instanceof AlreadyExistsError) key = 'github_validation_name_exists'
    else if (errStatus === 401 || errStatus === 403)
      key = 'github_validation_check_auth'
    return res.status(errStatus).json({ key, message: err.message })
  }
  res.sendStatus(200)
}

async function gitMerge(req, res) {
  const { project_id: projectId } = req.params
  try {
    const userId = SessionManager.getLoggedInUserId(req.session)
    const commitMessage = req.body?.message || 'Updates from Overleaf'
    const claimConflictIsResolved = req.body?.claimConflictIsResolved
    const context = await delegationContext(req.body?.mode, req.body?.revision)

    if (context?.selection.mode === 'delegated') {
      return res.json(
        await context.service.syncClean(
          projectId,
          userId,
          context.selection,
          commitMessage,
          claimConflictIsResolved
        )
      )
    }
    const mergeResult = await doGitMerge(
      userId,
      projectId,
      commitMessage,
      claimConflictIsResolved
    )

    res.json(mergeResult)
  } catch (err) {
    if (req.body?.mode === 'delegated')
      return delegationErrorResponse(err, res, projectId, 'sync')
    const info = OError.getFullInfo(err)
    const errStatus = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info, projectId }, 'Error syncing project to GitHub')
    return res.status(errStatus).json({ message: err.message })
  }
}

async function delegationRecovery(req, res, read) {
  const { project_id: projectId } = req.params
  const ownerId = SessionManager.getLoggedInUserId(req.session)
  try {
    if (
      Settings.githubSync?.projectDelegationEnabled !== true ||
      Settings.githubSync?.projectDelegationWritesEnabled !== true
    )
      return res.sendStatus(404)
    const { default: service } = await import('./GitHubDelegatedSync.mjs')
    if (read) return res.json(await service.recoveryState(projectId, ownerId))
    const result = await service.recover(projectId, ownerId, req.body)
    if (result.outcome === 'unresolved')
      return problemResponse(res, result.reason)
    return res.json(result)
  } catch (error) {
    return delegationErrorResponse(error, res, projectId, 'recover')
  }
}

/** @param {'enable' | 'revoke' | 'bindLegacyRepository'} update */
async function updateDelegation(req, res, update) {
  const { project_id: projectId } = req.params
  const ownerId = SessionManager.getLoggedInUserId(req.session)
  try {
    if (Settings.githubSync?.projectDelegationEnabled !== true)
      return res.sendStatus(404)
    const { default: service } = await import('./GitHubDelegatedSync.mjs')
    const result = await service[update](projectId, ownerId, req.body)
    return res.json(
      update === 'bindLegacyRepository'
        ? { repoId: result }
        : { revision: result }
    )
  } catch (err) {
    return delegationErrorResponse(err, res, projectId, update)
  }
}

// Unlink user's Git server account
async function unlinkRepo(req, res) {
  const { project_id: projectId } = req.params
  const userId = SessionManager.getLoggedInUserId(req.session)
  try {
    const ownerEmail = await GitHubSyncHandler.unlinkRepo(userId, projectId)
    if (ownerEmail) return res.status(403).json({ ownerEmail })
  } catch (err) {
    const info = OError.getFullInfo(err)
    const errStatus = info?.status || 500
    logger.error(OError.getFullStack(err))
    logger.error({ info, projectId }, 'Error unlinking repo from project')
    return res.status(errStatus).json({ message: err.message })
  }
  res.sendStatus(200)
}
export default {
  getConnectionStatus: expressify(getConnectionStatus),
  getProjectState: expressify(getProjectState),
  oauth2: expressify(oauth2),
  unlink: expressify(unlink),
  getUserAndOrgs: expressify(getUserAndOrgs),
  oauth2Callback: expressify(oauth2Callback),
  listUserRepos: expressify(listUserRepos),
  importRepo: expressify(importRepo),
  exportProject: expressify(exportProject),
  getMergeOverview: expressify(getMergeOverview),
  gitMerge: expressify(gitMerge),
  getDelegationRecovery: expressify((req, res) =>
    delegationRecovery(req, res, true)
  ),
  recoverDelegation: expressify((req, res) =>
    delegationRecovery(req, res, false)
  ),
  bindLegacyRepository: expressify((req, res) =>
    updateDelegation(req, res, 'bindLegacyRepository')
  ),
  enableDelegation: expressify((req, res) =>
    updateDelegation(req, res, 'enable')
  ),
  revokeDelegation: expressify((req, res) =>
    updateDelegation(req, res, 'revoke')
  ),
  unlinkRepo: expressify(unlinkRepo),
}
