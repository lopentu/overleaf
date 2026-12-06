// @ts-check
import crypto from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

/** @typedef {{ to: string, subject: string, html: string, from?: string }} MailOptions */
/** @typedef {{ promises: { sendEmail: (options: MailOptions, type: string) => Promise<void> } }} EmailSender */

const modulePath = '../../../../app/src/Features/Email/EmailSender.mjs'

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.resetModules()
})

describe('email transport credential logging', () => {
  for (const transport of ['smtp', 'managed-smtp', 'ses', 'disabled']) {
    const sensitiveContent =
      transport === 'disabled'
        ? 'disabled message content'
        : `${transport} credentials`
    it(`keeps ${sensitiveContent} out of console and logger output`, async () => {
      const sentinel = `synthetic-${crypto.randomUUID()}`
      /** @type {unknown[][]} */
      const records = []
      /** @param {...unknown} args */
      const capture = (...args) => {
        records.push(args)
      }
      /** @type {Array<'log' | 'info' | 'warn' | 'error' | 'debug' | 'dir' | 'trace' | 'table'>} */
      const methods = [
        'log',
        'info',
        'warn',
        'error',
        'debug',
        'dir',
        'trace',
        'table',
      ]
      for (const method of methods)
        vi.spyOn(console, method).mockImplementation(capture)

      const sendMail = vi.fn(async (/** @type {MailOptions} */ options) => {
        expect(options.to).toBe('recipient@example.invalid')
        if (transport === 'managed-smtp') {
          expect(options.from).toBe('sender@example.invalid')
        }
      })
      const createTransport = vi.fn((/** @type {unknown} */ _options) => ({
        sendMail,
      }))
      const SESv2Client = vi.fn(class {})
      vi.doMock('nodemailer', () => ({ default: { createTransport } }))
      vi.doMock('@aws-sdk/client-sesv2', () => ({
        SESv2Client,
        SendEmailCommand: class {},
      }))
      vi.doMock('@overleaf/settings', () => ({
        default: {
          email: {
            driver: transport === 'managed-smtp' ? 'smtp' : transport,
            fromAddress: 'sender@example.invalid',
            parameters:
              transport === 'disabled'
                ? undefined
                : transport === 'managed-smtp'
                  ? {
                      host: 'smtp.gmail.com',
                      port: '465',
                      secure: true,
                      managedSmtpProxy: 'http://192.168.224.5:3128',
                      auth: { user: 'sender@example.invalid', pass: sentinel },
                    }
                  : transport === 'smtp'
                    ? {
                        host: 'smtp.example.invalid',
                        auth: { user: 'fixture', pass: sentinel },
                      }
                    : {
                        region: 'test-region',
                        AWSAccessKeyID: 'fixture-access',
                        AWSSecretKey: sentinel,
                      },
          },
        },
      }))
      vi.doMock('@overleaf/logger', () => ({
        default: Object.fromEntries(
          ['debug', 'info', 'log', 'warn', 'err', 'error', 'fatal'].map(
            level => [level, vi.fn(capture)]
          )
        ),
      }))
      vi.doMock('@overleaf/metrics', () => ({ default: { inc: vi.fn() } }))
      vi.doMock('../../../../app/src/infrastructure/RateLimiter.mjs', () => ({
        RateLimiter: class {
          consume = vi.fn().mockResolvedValue(undefined)
        },
      }))

      /** @type {EmailSender} */
      const sender = (await import(modulePath)).default
      await sender.promises.sendEmail(
        {
          to: 'recipient@example.invalid',
          subject: 'Synthetic credential regression',
          html: `<a href="https://example.invalid/reset?token=${sentinel}">Reset</a>`,
        },
        'fixture'
      )
      expect(createTransport).toHaveBeenCalledTimes(
        transport === 'disabled' ? 0 : 1
      )
      expect(sendMail).toHaveBeenCalledTimes(transport === 'disabled' ? 0 : 1)
      expect(SESv2Client).toHaveBeenCalledTimes(transport === 'ses' ? 1 : 0)
      if (transport === 'managed-smtp') {
        expect(createTransport).toHaveBeenCalledWith(
          expect.objectContaining({
            proxy: 'http://192.168.224.5:3128',
            host: 'smtp.gmail.com',
            port: 465,
            secure: true,
            ignoreTLS: false,
            logger: false,
            tls: { rejectUnauthorized: true, servername: 'smtp.gmail.com' },
          })
        )
      } else if (transport === 'smtp') {
        expect(createTransport.mock.calls[0][0]).not.toHaveProperty('proxy')
      }
      // Assert a boolean so failures never echo even the synthetic sentinel.
      expect(JSON.stringify(records).includes(sentinel)).toBe(false)
    })
  }
})

it('admits only the configured managed relay with verified implicit TLS', async () => {
  const { managedSmtpOptions } =
    await import('../../../../app/src/Features/Email/ManagedSmtpOptions.mjs')
  const parameters = {
    managedSmtpProxy: 'http://192.168.224.5:3128',
    host: 'smtp.gmail.com',
    port: '465',
    secure: true,
    auth: { user: 'sender@example.invalid', pass: 'synthetic' },
  }
  expect(
    managedSmtpOptions('smtp', { ...parameters, managedSmtpProxy: undefined })
  ).toBeUndefined()
  for (const change of [
    { managedSmtpProxy: 'http://other.example.invalid:3128' },
    { port: '587' },
    { secure: false },
    { tls: { rejectUnauthorized: false } },
    { logger: true },
    { auth: undefined },
  ]) {
    expect(() =>
      managedSmtpOptions('smtp', { ...parameters, ...change })
    ).toThrow('Invalid managed SMTP configuration')
  }
})

it('records deferred queue failures without logging private message options or error content', async () => {
  const sentinel = `synthetic-${crypto.randomUUID()}`
  const warn = vi.fn()
  const createScheduledJob = vi.fn().mockRejectedValue(new Error(sentinel))
  vi.doMock('@overleaf/logger', () => ({ default: { warn } }))
  vi.doMock('@overleaf/settings', () => ({ default: { email: {} } }))
  vi.doMock('../../../../app/src/Features/Email/EmailBuilder.mjs', () => ({
    default: { buildEmail: vi.fn() },
  }))
  vi.doMock('../../../../app/src/Features/Email/EmailSender.mjs', () => ({
    default: { promises: { sendEmail: vi.fn() } },
  }))
  vi.doMock('../../../../app/src/infrastructure/Queues.mjs', () => ({
    default: { createScheduledJob },
  }))
  const handlerModulePath =
    '../../../../app/src/Features/Email/EmailHandler.mjs'
  /** @type {{ sendDeferredEmail: (type: string, options: Record<string, unknown>, delay: number) => void }} */
  const handler = (await import(handlerModulePath)).default
  handler.sendDeferredEmail('team_invite', { token: sentinel }, 10)
  await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce())
  expect(createScheduledJob).toHaveBeenCalledOnce()
  const contents = JSON.stringify(
    warn.mock.calls,
    (/** @type {string} */ key, /** @type {unknown} */ value) =>
      value instanceof Error
        ? { name: value.name, message: value.message, stack: value.stack }
        : value
  )
  expect(contents.includes(sentinel)).toBe(false)
})
