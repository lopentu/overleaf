// @ts-check

/** @typedef {{ email?: string, loginCount?: number }} PasswordLinkUser */
/** @typedef {{ activationLink: string | null, passwordResetLink: string | null }} PasswordLinks */
/**
 * @typedef {{
 *   use: 'password',
 *   'data.user_id': string,
 *   'data.email': string,
 *   expiresAt: { $gt: Date },
 *   usedAt: { $exists: false },
 *   peekCount: { $not: { $gte: number } },
 * }} LivePasswordTokenFilter
 */

/**
 * Retrieve an existing token for the current primary email. The admin tool does
 * not issue tokens or set passwords; users still complete the normal reset flow.
 * @param {{
 *   userId: string,
 *   siteUrl: string,
 *   maxPeeks: number,
 *   now: Date,
 *   getUser: () => Promise<PasswordLinkUser | null | undefined>,
 *   findToken: (filter: LivePasswordTokenFilter, options: { sort: { createdAt: -1 } }) => Promise<{ token?: string } | null | undefined>,
 * }} options
 * @returns {Promise<PasswordLinks>}
 */
export async function getExistingPasswordLinks({
  userId,
  siteUrl,
  maxPeeks,
  now,
  getUser,
  findToken,
}) {
  const empty = { activationLink: null, passwordResetLink: null }
  const user = await getUser()
  if (!user?.email) return empty

  const returningUser = (user.loginCount ?? 0) > 0
  // The normal reset form first peeks at the token and requires a remaining
  // peek for submission. New-account activation only peeks during submission.
  const requiredPeeks = returningUser ? 2 : 1
  if (maxPeeks < requiredPeeks) return empty

  const tokenDoc = await findToken(
    {
      use: 'password',
      'data.user_id': userId,
      'data.email': user.email,
      expiresAt: { $gt: now },
      usedAt: { $exists: false },
      peekCount: { $not: { $gte: maxPeeks - requiredPeeks + 1 } },
    },
    { sort: { createdAt: -1 } }
  )
  if (!tokenDoc?.token) return empty

  const base = siteUrl.replace(/\/+$/, '')
  if (returningUser) {
    // /user/activate redirects returning users to login, so use the ordinary
    // password-reset form instead, without the new-account auto-login behavior.
    const query = new URLSearchParams({
      passwordResetToken: tokenDoc.token,
      email: user.email,
    })
    return {
      activationLink: null,
      passwordResetLink: `${base}/user/password/set?${query}`,
    }
  }
  const query = new URLSearchParams({ token: tokenDoc.token, user_id: userId })
  return {
    activationLink: `${base}/user/activate?${query}`,
    passwordResetLink: null,
  }
}
