// @ts-check

import assert from 'node:assert/strict'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { it } from 'vitest'
import accountRecoveryNoCache from '../../../../app/src/infrastructure/AccountRecoveryNoCache.mjs'

/** @param {string} url */
function runMiddleware(url) {
  const req = Object.assign(new IncomingMessage(new Socket()), {
    url,
    originalUrl: url,
  })
  const res = new ServerResponse(req)
  let proceeded = false
  accountRecoveryNoCache(req, res, () => {
    proceeded = true
  })
  assert.equal(proceeded, true)
  return res
}

it('sets non-storage headers before anonymous recovery redirects and forms', () => {
  for (const url of [
    '/user/password/set?passwordResetToken=synthetic',
    '/user/password/set?email=owner%40example.test',
    '/user/activate?token=synthetic&user_id=synthetic',
    '/user/password/reset',
    '/admin/user/synthetic/info',
    '/user/github-sync/oauth2/callback/?code=synthetic',
    '/USER/ZOTERO/OAUTH/CALLBACK?oauth_verifier=synthetic',
  ]) {
    const res = runMiddleware(url)
    assert.equal(
      res.getHeader('Cache-Control'),
      'no-store, no-cache, must-revalidate, proxy-revalidate'
    )
    assert.equal(res.getHeader('Surrogate-Control'), 'no-store')
    assert.equal(res.getHeader('Pragma'), 'no-cache')
    assert.equal(res.getHeader('Expires'), '0')
  }
})

it('leaves unrelated cache policy to the existing Web middleware', () => {
  for (const url of [
    '/project',
    '/learn/article',
    '/user/settings',
    '/user/github-sync/oauth2/callback/other?code=public',
    '/user/zotero/oauth/start?oauth_verifier=public',
    '/public/app.js',
  ]) {
    const res = runMiddleware(url)
    assert.equal(res.hasHeader('Cache-Control'), false)
    assert.equal(res.hasHeader('Surrogate-Control'), false)
  }
})
