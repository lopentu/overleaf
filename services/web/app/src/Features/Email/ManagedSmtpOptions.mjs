// @ts-check

const MANAGED_PROXY = 'http://192.168.224.5:3128'
const SMTP_HOST = 'smtp.gmail.com'

/**
 * LOPE's optional SMTP-only outbound route. Direct and other transports are
 * unaffected when it is absent. A configured route never falls back to direct
 * SMTP, and only authenticated implicit TLS to the approved relay is admitted.
 *
 * @param {unknown} driver
 * @param {Record<string, unknown>} parameters
 * @returns {{host: string, port: number, secure: true, ignoreTLS: false, logger: false, tls: {rejectUnauthorized: true, servername: string}, proxy: string, auth: {user: string, pass: string}} | undefined}
 */
export function managedSmtpOptions(driver, parameters) {
  if (parameters.managedSmtpProxy === undefined) return undefined

  const auth = parameters.auth
  const tls = parameters.tls
  if (
    parameters.managedSmtpProxy !== MANAGED_PROXY ||
    (driver != null && driver !== 'smtp') ||
    parameters.AWSAccessKeyID ||
    parameters.sendgridApiKey ||
    parameters.MandrillApiKey ||
    parameters.host !== SMTP_HOST ||
    (parameters.port !== 465 && parameters.port !== '465') ||
    parameters.secure !== true ||
    (parameters.ignoreTLS != null && parameters.ignoreTLS !== false) ||
    (parameters.logger != null && parameters.logger !== false) ||
    (tls != null &&
      (typeof tls !== 'object' ||
        !('rejectUnauthorized' in tls) ||
        tls.rejectUnauthorized !== true)) ||
    auth == null ||
    typeof auth !== 'object' ||
    !('user' in auth) ||
    typeof auth.user !== 'string' ||
    auth.user.length === 0 ||
    !('pass' in auth) ||
    typeof auth.pass !== 'string' ||
    auth.pass.length === 0
  ) {
    // Do not include settings or credentials in startup diagnostics.
    throw new Error('Invalid managed SMTP configuration')
  }

  return {
    host: SMTP_HOST,
    port: 465,
    secure: true,
    ignoreTLS: false,
    logger: false,
    tls: { rejectUnauthorized: true, servername: SMTP_HOST },
    proxy: MANAGED_PROXY,
    auth: { user: auth.user, pass: auth.pass },
  }
}
