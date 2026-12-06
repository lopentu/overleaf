// @ts-check
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { beforeEach, describe, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
  settings: {
    siteUrl: 'https://overleaf.example.invalid',
    apis: { linkedUrlProxy: { url: 'https://legacy.example.invalid' } },
    enableManagedDriveLinkedFiles: false,
    maxUploadSize: 50 * 1024 * 1024,
    providerHttpsProxy: 'http://127.0.0.1:3128',
  },
  fetch: vi.fn(),
  legacyFetch: vi.fn(),
  importFromStream: vi.fn(),
  info: vi.fn(),
}))

vi.mock('@overleaf/settings', () => ({ default: fixture.settings }))
vi.mock('@overleaf/logger', () => ({ default: { info: fixture.info } }))
vi.mock('@overleaf/fetch-utils', () => ({
  fetchStream: fixture.legacyFetch,
  RequestFailedError: class extends Error {},
}))
vi.mock('node-fetch', () => ({ default: fixture.fetch }))
vi.mock(
  '../../../../app/src/Features/LinkedFiles/LinkedFilesHandler.mjs',
  () => ({
    default: { promises: { importFromStream: fixture.importFromStream } },
  })
)

import UrlAgent from '../../../../app/src/Features/LinkedFiles/UrlAgent.mjs'
import LinkedFilesErrors from '../../../../app/src/Features/LinkedFiles/LinkedFilesErrors.mjs'
import { FileTooLargeError } from '../../../../app/src/Features/Errors/Errors.js'
import { withProviderHttpsAgent } from '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs'

const shared =
  'https://drive.google.com/uc?export=download&id=synthetic_fixture&resourcekey=synthetic_key'
/** @param {string} [url] */
const data = (url = shared) => ({ provider: 'url', url })
/** @param {string} [url] */
const create = (url = shared) =>
  UrlAgent.promises.createLinkedFile(
    'project',
    data(url),
    'figure.png',
    'folder',
    'editor',
    undefined
  )
const refresh = () =>
  UrlAgent.promises.refreshLinkedFile(
    'project',
    data(),
    'figure.png',
    'folder',
    'editor',
    undefined
  )

/** @param {string} content @param {string} type */
function response(content, type = 'image/png') {
  const body = Readable.from([Buffer.from(content)])
  return {
    ok: true,
    status: 200,
    headers: {
      get: (/** @type {string} */ name) =>
        name === 'content-type' ? type : null,
    },
    body,
  }
}

/** @param {string} _project @param {Readable} stream */
async function importBytes(_project, stream) {
  /** @type {Buffer[]} */
  const chunks = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return { _id: Buffer.concat(chunks).toString() }
}

beforeEach(() => {
  vi.resetAllMocks()
  fixture.settings.enableManagedDriveLinkedFiles = false
  fixture.settings.providerHttpsProxy = 'http://127.0.0.1:3128'
  fixture.settings.maxUploadSize = 50 * 1024 * 1024
  fixture.legacyFetch.mockImplementation(async () => response('legacy').body)
  fixture.importFromStream.mockImplementation(importBytes)
})

describe('managed shared Drive linked files (synthetic responses only)', () => {
  it('remains disabled without the explicit managed setting', async () => {
    await assert.rejects(create(), LinkedFilesErrors.FeatureNotAvailableError)
    assert.equal(fixture.fetch.mock.calls.length, 0)
    assert.equal(fixture.legacyFetch.mock.calls.length, 0)
    assert.equal(fixture.importFromStream.mock.calls.length, 0)
  })

  it('uses the normal import and refresh with one bounded managed request each', async () => {
    fixture.settings.enableManagedDriveLinkedFiles = true
    fixture.fetch
      .mockResolvedValueOnce(response('first'))
      .mockResolvedValueOnce(response('second'))
    assert.equal(await create(), 'first')
    assert.equal(await refresh(), 'second')
    assert.equal(fixture.legacyFetch.mock.calls.length, 0)
    assert.equal(fixture.fetch.mock.calls.length, 2)
    const download = new URL(
      'https://drive.usercontent.google.com/download?id=synthetic_fixture'
    )
    assert.throws(
      () =>
        withProviderHttpsAgent('drive', download, {
          signal: AbortSignal.timeout(1000),
        }),
      /destination refused/
    )
    for (const [url, options] of fixture.fetch.mock.calls) {
      assert.equal(String(url), shared)
      assert.equal(options.method, 'GET')
      assert.ok(options.signal instanceof AbortSignal)
      assert.equal(typeof options.agent, 'function')
      assert.ok(options.follow <= 3)
      const initialAgent = options.agent(new URL(shared))
      assert.ok(initialAgent)
      assert.equal(options.agent(download), initialAgent)
      assert.throws(
        () => options.agent(new URL('https://example.invalid/other.png')),
        /destination refused/
      )
    }
    assert.notEqual(
      fixture.fetch.mock.calls[0][1].signal,
      fixture.fetch.mock.calls[1][1].signal
    )
    assert.deepEqual(
      fixture.importFromStream.mock.calls.map(call => call[2]),
      [data(), data()]
    )
    assert.ok(
      !JSON.stringify(fixture.info.mock.calls).includes('synthetic_key')
    )
  })

  it('normalizes a direct link with no resource key', async () => {
    fixture.settings.enableManagedDriveLinkedFiles = true
    fixture.fetch.mockResolvedValueOnce(response('first'))
    assert.equal(
      await create(
        'https://drive.google.com/uc?id=synthetic_fixture&export=download'
      ),
      'first'
    )
    assert.equal(
      String(fixture.fetch.mock.calls[0][0]),
      'https://drive.google.com/uc?export=download&id=synthetic_fixture'
    )
  })

  it('refuses when the managed transport is not configured', async () => {
    fixture.settings.enableManagedDriveLinkedFiles = true
    fixture.settings.providerHttpsProxy = ''
    await assert.rejects(create(), LinkedFilesErrors.FeatureNotAvailableError)
    assert.equal(fixture.fetch.mock.calls.length, 0)
    assert.equal(fixture.legacyFetch.mock.calls.length, 0)
  })

  it('also refuses a missing proxy at the transport boundary', () => {
    fixture.settings.providerHttpsProxy = ''
    assert.throws(
      () =>
        withProviderHttpsAgent('drive', shared, {
          signal: AbortSignal.timeout(1000),
        }),
      /proxy required/
    )
  })

  it('refuses a missing or invalid configured upload bound before fetching', async () => {
    fixture.settings.enableManagedDriveLinkedFiles = true
    fixture.settings.maxUploadSize = 0
    fixture.fetch.mockResolvedValueOnce(response('synthetic'))
    await assert.rejects(create(), LinkedFilesErrors.FeatureNotAvailableError)
    assert.equal(fixture.fetch.mock.calls.length, 0)
  })

  it('maps remote size refusal without reading the diagnostic body', async () => {
    fixture.settings.enableManagedDriveLinkedFiles = true
    const refused = { ...response('synthetic'), ok: false, status: 413 }
    fixture.fetch.mockResolvedValueOnce(refused)
    await assert.rejects(create(), FileTooLargeError)
    assert.equal(refused.body.destroyed, true)
    assert.equal(fixture.importFromStream.mock.calls.length, 0)
  })

  it('refuses ordinary URLs outside the documented Drive download form', async () => {
    fixture.settings.enableManagedDriveLinkedFiles = true
    for (const url of [
      'https://example.invalid/document.png',
      'https://drive.google.com/file/d/synthetic_fixture/view',
      'https://drive.usercontent.google.com/download?id=synthetic_fixture',
      'https://drive.google.com/uc?export=download',
      'https://drive.google.com/uc?export=preview&id=synthetic_fixture',
    ]) {
      await assert.rejects(create(url), LinkedFilesErrors.InvalidUrlError)
    }
    assert.equal(fixture.fetch.mock.calls.length, 0)
    assert.equal(fixture.legacyFetch.mock.calls.length, 0)
  })

  it('does not import an HTML landing page and closes its stream', async () => {
    fixture.settings.enableManagedDriveLinkedFiles = true
    const html = response('synthetic landing page', 'text/html; charset=utf-8')
    fixture.fetch.mockResolvedValueOnce(html)
    await assert.rejects(create(), LinkedFilesErrors.UrlFetchFailedError)
    assert.equal(html.body.destroyed, true)
    assert.equal(fixture.importFromStream.mock.calls.length, 0)
  })

  it('preserves the linked-file size error without exposing provider details', async () => {
    fixture.settings.enableManagedDriveLinkedFiles = true
    fixture.fetch.mockResolvedValueOnce(response('synthetic'))
    fixture.importFromStream.mockRejectedValueOnce(
      new FileTooLargeError('synthetic')
    )
    await assert.rejects(create(), FileTooLargeError)
  })

  it('keeps failed provider URLs and raw errors out of the linked-file error', async () => {
    fixture.settings.enableManagedDriveLinkedFiles = true
    fixture.fetch.mockRejectedValueOnce(new Error(shared))
    await assert.rejects(create(), error => {
      assert.ok(error instanceof LinkedFilesErrors.UrlFetchFailedError)
      assert.equal(error.message, 'url fetch failed')
      assert.equal(error.cause, undefined)
      assert.ok(!JSON.stringify(error).includes('synthetic_key'))
      return true
    })
  })
})
