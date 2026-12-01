// @ts-check

const { URL } = require('node:url')

// Reset/activation, admin tokens and provider OAuth callbacks are logged
// without their query or diagnostic fields. Keep unrelated request logging unchanged.
const RECOVERY_PATH =
  /^\/(?:user\/(?:activate|password\/(?:set|reset))|admin\/(?:register|user\/(?:create|[^/]+\/(?:info|send-activation))))\/?$/i

const PROVIDER_OAUTH_CALLBACK_PATH =
  /^\/user\/(?:github-sync\/oauth2|zotero\/oauth)\/callback\/?$/i

/** @param {unknown} value @returns {string | null} */
function requestPath(value) {
  if (typeof value !== 'string') return null
  try {
    const { pathname } = new URL(value, 'http://log-privacy.invalid')
    return decodeURIComponent(pathname)
  } catch {
    return null
  }
}

/** @param {unknown} value @returns {string | null} */
function recoveryPath(value) {
  const path = requestPath(value)
  return path !== null &&
    (RECOVERY_PATH.test(path) || PROVIDER_OAUTH_CALLBACK_PATH.test(path))
    ? path
    : null
}

/** @param {unknown} value @returns {string | null} */
function providerOAuthCallbackPath(value) {
  const path = requestPath(value)
  return path !== null && PROVIDER_OAUTH_CALLBACK_PATH.test(path) ? path : null
}

/** @template T @param {T} value @returns {T | string} */
function redactRecoveryUrl(value) {
  return recoveryPath(value) || value
}

module.exports = { recoveryPath, redactRecoveryUrl, providerOAuthCallbackPath }
