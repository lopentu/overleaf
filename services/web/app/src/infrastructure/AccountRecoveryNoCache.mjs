// @ts-check

import noCache from 'nocache'
import accountRecoveryPrivacy from '@overleaf/logger/account-recovery-privacy.js'

const noCacheMiddleware = noCache()

/**
 * Recovery links can render one-time credentials for unauthenticated users.
 * Set the normal Web no-cache headers before any sensitive response or redirect.
 * @param {import('node:http').IncomingMessage & { originalUrl?: string }} req
 * @param {import('node:http').ServerResponse} res
 * @param {() => void} next
 */
export default function accountRecoveryNoCache(req, res, next) {
  if (accountRecoveryPrivacy.recoveryPath(req.originalUrl || req.url)) {
    return noCacheMiddleware(req, res, next)
  }
  next()
}
