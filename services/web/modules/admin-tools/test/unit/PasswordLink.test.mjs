// @ts-check

import assert from 'node:assert/strict'
import { it } from 'vitest'
import { getExistingPasswordLinks } from '../../app/src/PasswordLink.mjs'

const userId = '0123456789abcdef01234567'
const email = 'owner+tag@example.test'
const token = 'a'.repeat(64)
const siteUrl = 'https://overleaf.example.test/'
const now = new Date('2026-11-27T00:00:00Z')

/** @param {number} loginCount */
function options(loginCount) {
  return {
    userId,
    siteUrl,
    maxPeeks: 4,
    now,
    getUser: async () => ({ email, loginCount }),
    findToken: async () => ({ token }),
  }
}

it('keeps the activation URL for a user who has never logged in', async () => {
  const links = await getExistingPasswordLinks(options(0))
  assert.equal(links.passwordResetLink, null)
  assert.ok(links.activationLink)
  const url = new URL(links.activationLink)
  assert.equal(url.pathname, '/user/activate')
  assert.equal(url.searchParams.get('token'), token)
  assert.equal(url.searchParams.get('user_id'), userId)
})

it('returns the ordinary password reset URL for a returning user', async () => {
  const links = await getExistingPasswordLinks(options(1))
  assert.equal(links.activationLink, null)
  assert.ok(links.passwordResetLink)
  const url = new URL(links.passwordResetLink)
  assert.equal(url.origin, 'https://overleaf.example.test')
  assert.equal(url.pathname, '/user/password/set')
  assert.equal(url.searchParams.get('passwordResetToken'), token)
  assert.equal(url.searchParams.get('email'), email)
})

it('looks up only the newest live unused token for the exact primary email', async () => {
  let checked = false
  await getExistingPasswordLinks({
    ...options(2),
    findToken: async (query, options) => {
      checked = true
      assert.deepEqual(query, {
        use: 'password',
        'data.user_id': userId,
        'data.email': email,
        expiresAt: { $gt: now },
        usedAt: { $exists: false },
        peekCount: { $not: { $gte: 4 } },
      })
      assert.deepEqual(options, { sort: { createdAt: -1 } })
      return { token }
    },
  })
  assert.equal(checked, true)
})

it('returns no link for a missing user or missing live token', async () => {
  assert.deepEqual(
    await getExistingPasswordLinks({
      ...options(1),
      getUser: async () => null,
      findToken: async () =>
        assert.fail('must not look up tokens for an absent user'),
    }),
    { activationLink: null, passwordResetLink: null }
  )
  assert.deepEqual(
    await getExistingPasswordLinks({
      ...options(1),
      findToken: async () => null,
    }),
    { activationLink: null, passwordResetLink: null }
  )
})
