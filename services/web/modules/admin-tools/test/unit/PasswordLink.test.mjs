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
        peekCount: { $not: { $gte: 3 } },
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

it('selects the newest token with enough peeks for the returning-user form and submit', async () => {
  const onePeek = 'b'.repeat(64)
  const twoPeeks = 'c'.repeat(64)
  const older = 'd'.repeat(64)
  const exhausted = 'e'.repeat(64)
  const rows = [
    { token: older, peekCount: 0, createdAt: 1 },
    { token: exhausted, peekCount: 4, createdAt: 4 },
    { token: twoPeeks, peekCount: 2, createdAt: 2 },
    { token: onePeek, peekCount: 3, createdAt: 3 },
  ]
  /** @type {Parameters<typeof getExistingPasswordLinks>[0]['findToken']} */
  const findToken = async (query, options) => {
    assert.deepEqual(options.sort, { createdAt: -1 })
    return (
      rows
        .filter(row => row.peekCount < query.peekCount.$not.$gte)
        .sort((a, b) => b.createdAt - a.createdAt)[0] ?? null
    )
  }
  const returning = await getExistingPasswordLinks({
    ...options(1),
    findToken,
  })
  assert.ok(returning.passwordResetLink)
  assert.equal(
    new URL(returning.passwordResetLink).searchParams.get('passwordResetToken'),
    twoPeeks
  )

  const activation = await getExistingPasswordLinks({
    ...options(0),
    findToken,
  })
  assert.ok(activation.activationLink)
  assert.equal(
    new URL(activation.activationLink).searchParams.get('token'),
    onePeek
  )

  // No older eligible token: do not hand a returning user a link that fails
  // immediately after the form consumes its last available peek.
  rows.splice(0, rows.length, ...rows.filter(row => row.peekCount >= 3))
  assert.deepEqual(
    await getExistingPasswordLinks({ ...options(1), findToken }),
    { activationLink: null, passwordResetLink: null }
  )
})
