// @ts-check

const { URL } = require('node:url')

// Reset/activation and admin token responses are deliberately logged without
// their query or diagnostic fields. Keep unrelated request logging unchanged.
const RECOVERY_PATH =
  /^\/(?:user\/(?:activate|password\/(?:set|reset))|admin\/(?:register|user\/(?:create|[^/]+\/(?:info|send-activation))))\/?$/i

/** @param {unknown} value @returns {string | null} */
function recoveryPath(value) {
  if (typeof value !== 'string') return null
  try {
    const { pathname } = new URL(value, 'http://log-privacy.invalid')
    const decoded = decodeURIComponent(pathname)
    return RECOVERY_PATH.test(decoded) ? decoded : null
  } catch {
    return null
  }
}

/** @template T @param {T} value @returns {T | string} */
function redactRecoveryUrl(value) {
  return recoveryPath(value) || value
}

module.exports = { recoveryPath, redactRecoveryUrl }
