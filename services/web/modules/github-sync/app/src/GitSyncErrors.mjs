import OError from '@overleaf/o-error'

class GitNotLinkedError extends OError {
  constructor(projectId) {
    super('git server is not linked to project', { projectId })
  }
}

class GitHubExportIncompleteError extends OError {
  /**
   * @param {string} projectId
   * @param {string} repoFullName
   * @param {unknown} cause
   */
  constructor(projectId, repoFullName, cause) {
    super(
      `Export to GitHub could not be completed. Check the new repository ${repoFullName} on GitHub before retrying.`,
      { projectId, repoFullName },
      cause
    )
    this.repoFullName = repoFullName
  }
}

class GitHubPullPendingError extends OError {
  constructor() {
    super('Delegated GitHub pull needs review before retrying', { status: 409 })
  }
}

class GitHubPersonalMergePendingError extends OError {
  constructor() {
    super('A personal GitHub sync is running or needs review before retrying', {
      status: 409,
    })
  }
}

/** @param {{personalMergeId?: string | null} | null | undefined} state @param {string} [ownedId] */
function requireNoPersonalMerge(state, ownedId) {
  if (
    state &&
    Object.hasOwn(state, 'personalMergeId') &&
    (!ownedId || state.personalMergeId !== ownedId)
  )
    throw new GitHubPersonalMergePendingError()
}

/** @param {object | null | undefined} state */
function requireNoPendingPull(state) {
  if (state && Object.hasOwn(state, 'pendingPull'))
    throw new GitHubPullPendingError()
}

class AlreadyExistsError extends OError {}
class GitConflictError extends OError {}
class InvalidTokenError extends OError {}
class NotFoundError extends OError {}
class PermissionDeniedError extends OError {}
class RateLimitError extends OError {}
class ProviderRequestError extends OError {}

export {
  AlreadyExistsError,
  GitHubExportIncompleteError,
  GitHubPullPendingError,
  GitHubPersonalMergePendingError,
  GitNotLinkedError,
  GitConflictError,
  InvalidTokenError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  ProviderRequestError,
  requireNoPendingPull,
  requireNoPersonalMerge,
}
