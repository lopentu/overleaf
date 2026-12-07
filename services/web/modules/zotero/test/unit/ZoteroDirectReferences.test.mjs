// @ts-check
import assert from 'node:assert/strict'
import { beforeEach, describe, it, vi } from 'vitest'
import logger from '@overleaf/logger'

const ACTOR = '111111111111111111111111'
const SESSION = { actor: ACTOR }
const SECRET = 'synthetic-provider-authorization'
const KEY = 'ABC12345'
const BIBTEX = '@article{selected,\n  title = {A selected item}\n}\n'

async function setup() {
  /** @type {typeof import('@overleaf/fetch-utils')} */
  const actual = await vi.importActual('@overleaf/fetch-utils')
  /** @type {{Response: new (body: string | null, options?: {status?: number}) => ConstructorParameters<typeof actual.RequestFailedError>[2]}} */
  const { Response } = await vi.importActual('node-fetch')
  const fetchJson = vi.fn()
  const fetchStringWithResponse = vi.fn()
  const getCredentials = vi.fn().mockResolvedValue({
    apiKey: SECRET,
    zoteroUserId: '123',
  })
  const updateOne = vi.fn(() => {
    throw new Error('Direct references must not write credentials')
  })
  const noWrite = vi.fn(() => {
    throw new Error('Direct references are read only')
  })
  const loginGuard = () => {}
  const requireLogin = vi.fn(() => loginGuard)
  const sessionId = vi.fn(session => {
    assert.equal(session, SESSION)
    return ACTOR
  })

  vi.doMock('@overleaf/fetch-utils', () => ({
    ...actual,
    fetchJson,
    fetchStringWithResponse,
    fetchNothing: noWrite,
  }))
  vi.doMock('../../app/src/TokenManager.mjs', () => ({
    default: { getCredentials },
  }))
  vi.doMock('../../../../app/src/models/User.mjs', () => ({
    User: { updateOne },
  }))
  vi.doMock(
    '../../../../app/src/Features/Authentication/AuthenticationController.mjs',
    () => ({
      default: { requireLogin },
    })
  )
  vi.doMock(
    '../../../../app/src/Features/Authentication/SessionManager.mjs',
    () => ({
      default: { getLoggedInUserId: sessionId },
    })
  )
  vi.doMock('../../app/src/ZoteroController.mjs', () => ({
    default: {},
  }))

  const router = (await import('../../app/src/ZoteroRouter.mjs')).default
  /** @type {Map<string, ((...args: unknown[]) => unknown)[]>} */
  const routes = new Map()
  router.apply({
    /** @param {string} path @param {((...args: unknown[]) => unknown)[]} handlers */
    get(path, ...handlers) {
      routes.set(path, handlers)
    },
    delete() {},
  })

  return {
    fetchJson,
    fetchStringWithResponse,
    getCredentials,
    updateOne,
    noWrite,
    /** @param {number} status */
    failure(status) {
      return new actual.RequestFailedError(
        `https://api.zotero.org/users/123/items?secret=${SECRET}`,
        { method: 'GET' },
        new Response(SECRET, { status }),
        SECRET
      )
    },
    /** @param {string} route @param {Record<string, unknown>} query */
    async call(route, query) {
      const handlers = routes.get(route)
      assert.ok(handlers, `Missing route ${route}`)
      assert.equal(handlers[0], loginGuard)
      assert.equal(handlers.length, 2)
      let status = 200
      /** @type {unknown} */
      let body
      await handlers[1](
        { session: SESSION, query },
        {
          setHeader() {},
          /** @param {number} code */
          status(code) {
            status = code
            return this
          },
          /** @param {unknown} value */
          json(value) {
            body = value
          },
        }
      )
      return { status, body }
    },
  }
}

/** @type {Awaited<ReturnType<typeof setup>>} */
let fixture
beforeEach(async () => {
  fixture = await setup()
})

/** @param {string} key @param {string} [type] */
function record(key, type = 'journalArticle') {
  return {
    key,
    version: 12,
    data: {
      key,
      itemType: type,
      title: 'A selected item',
      creators: [
        { firstName: 'Synthetic', lastName: 'Author' },
        { name: 'Research Group' },
      ],
      date: '2026',
      extra: 'unrequested data',
      abstractNote: 'unrequested private details',
    },
  }
}

describe('Zotero direct reference routes', () => {
  it('searches the acting Zotero account and projects bounded citations only', async () => {
    fixture.fetchJson.mockResolvedValue([
      record(KEY),
      record('NOTE0001', 'note'),
      record('ATTACH01', 'attachment'),
      record('ANNOT001', 'annotation'),
      {
        ...record('DELETED1'),
        data: { ...record('DELETED1').data, deleted: 1 },
      },
      record(KEY),
    ])
    const reply = await fixture.call('/user/zotero/items', {
      query: '  Alpha & limit=100  ',
      user_id: 'different-user',
    })
    assert.deepEqual(reply, {
      status: 200,
      body: [
        {
          key: KEY,
          title: 'A selected item',
          creators: 'Synthetic Author, Research Group',
          date: '2026',
        },
      ],
    })
    assert.deepEqual(fixture.getCredentials.mock.calls, [[ACTOR]])
    const [url, options] = fixture.fetchJson.mock.calls[0]
    const target = new URL(url)
    assert.equal(target.origin, 'https://api.zotero.org')
    assert.equal(target.pathname, '/users/123/items')
    assert.equal(target.searchParams.get('q'), 'Alpha & limit=100')
    assert.equal(target.searchParams.get('limit'), '30')
    assert.equal(target.searchParams.get('includeTrashed'), '0')
    assert.equal(options.headers['Zotero-API-Key'], SECRET)
    assert.equal(options.redirect, 'error')
    assert.ok(options.size > 0 && options.signal instanceof AbortSignal)
    assert.equal(fixture.updateOne.mock.calls.length, 0)
    assert.equal(fixture.noWrite.mock.calls.length, 0)
  })

  it('searches the selected group and exports only the selected group item using the same actor', async () => {
    fixture.fetchJson.mockResolvedValue([record(KEY)])
    fixture.fetchStringWithResponse.mockResolvedValue({ body: BIBTEX })
    assert.equal(
      (
        await fixture.call('/user/zotero/items', {
          query: 'Title',
          group_id: '42',
        })
      ).status,
      200
    )
    assert.deepEqual(
      await fixture.call('/user/zotero/item', {
        key: KEY,
        group_id: '42',
        format: 'biblatex',
      }),
      { status: 200, body: { bibtex: BIBTEX } }
    )
    const search = new URL(fixture.fetchJson.mock.calls[0][0])
    const [url, options] = fixture.fetchStringWithResponse.mock.calls[0]
    const item = new URL(url)
    assert.equal(search.pathname, '/groups/42/items')
    assert.equal(item.pathname, '/groups/42/items/ABC12345')
    assert.equal(item.searchParams.get('format'), 'biblatex')
    assert.equal(options.headers['Zotero-API-Key'], SECRET)
    assert.equal(options.redirect, 'error')
    assert.ok(options.size > 0 && options.signal instanceof AbortSignal)
    assert.deepEqual(fixture.getCredentials.mock.calls, [[ACTOR], [ACTOR]])
    assert.equal(fixture.updateOne.mock.calls.length, 0)
    assert.equal(fixture.noWrite.mock.calls.length, 0)
  })

  it.each([
    { query: ['duplicate'] },
    { query: '   ' },
    { query: 'x'.repeat(201) },
    { query: 'valid', group_id: '0' },
    { query: 'valid', group_id: ['42'] },
  ])(
    'rejects invalid search input before credential or provider access',
    async query => {
      assert.equal(
        (await fixture.call('/user/zotero/items', query)).status,
        400
      )
      assert.equal(fixture.getCredentials.mock.calls.length, 0)
      assert.equal(fixture.fetchJson.mock.calls.length, 0)
    }
  )

  it.each([
    { key: 'abc', format: 'bibtex' },
    { key: [KEY, KEY], format: 'bibtex' },
    { key: KEY, format: 'ris' },
    { key: KEY, format: 'bibtex', group_id: '-42' },
  ])(
    'rejects invalid export input before credential or provider access',
    async query => {
      assert.equal((await fixture.call('/user/zotero/item', query)).status, 400)
      assert.equal(fixture.getCredentials.mock.calls.length, 0)
      assert.equal(fixture.fetchStringWithResponse.mock.calls.length, 0)
    }
  )

  it('rejects an unlinked actor for both routes without contacting the provider', async () => {
    fixture.getCredentials.mockResolvedValue(null)
    assert.equal(
      (await fixture.call('/user/zotero/items', { query: 'Title' })).status,
      403
    )
    assert.equal(
      (await fixture.call('/user/zotero/item', { key: KEY, format: 'bibtex' }))
        .status,
      403
    )
    assert.equal(fixture.fetchJson.mock.calls.length, 0)
    assert.equal(fixture.fetchStringWithResponse.mock.calls.length, 0)
  })

  it('preserves provider denial status without disclosing provider details', async () => {
    fixture.fetchJson.mockRejectedValue(fixture.failure(403))
    fixture.fetchStringWithResponse.mockRejectedValue(fixture.failure(404))
    const groupSearch = await fixture.call('/user/zotero/items', {
      query: 'Title',
      group_id: '42',
    })
    const item = await fixture.call('/user/zotero/item', {
      key: KEY,
      group_id: '42',
      format: 'bibtex',
    })
    assert.equal(groupSearch.status, 403)
    assert.equal(item.status, 404)
    assert.equal(
      JSON.stringify({
        groupSearch,
        item,
        logs: vi.mocked(logger.error).mock.calls,
      }).includes(SECRET),
      false
    )
    assert.equal(fixture.updateOne.mock.calls.length, 0)
  })

  it('returns exact personal BibTeX, and caps projected result fields', async () => {
    fixture.fetchStringWithResponse.mockResolvedValue({ body: BIBTEX })
    const item = record(KEY)
    item.data.title = 'T'.repeat(700)
    item.data.date = '1'.repeat(80)
    fixture.fetchJson.mockResolvedValue([item])
    assert.deepEqual(
      await fixture.call('/user/zotero/item', {
        key: KEY,
        format: 'bibtex',
      }),
      { status: 200, body: { bibtex: BIBTEX } }
    )
    assert.equal(
      new URL(fixture.fetchStringWithResponse.mock.calls[0][0]).pathname,
      '/users/123/items/ABC12345'
    )
    assert.deepEqual(
      await fixture.call('/user/zotero/items', { query: 'title' }),
      {
        status: 200,
        body: [
          {
            key: KEY,
            title: 'T'.repeat(512),
            creators: 'Synthetic Author, Research Group',
            date: '1'.repeat(64),
          },
        ],
      }
    )
  })

  it.each([
    SECRET,
    BIBTEX + BIBTEX.replace('selected', 'other'),
    '@misc{noauthor_notitle_nodate,\n}\n',
  ])(
    'rejects a successful response without exactly one bibliographic entry',
    async body => {
      fixture.fetchStringWithResponse.mockResolvedValue({ body })
      const reply = await fixture.call('/user/zotero/item', {
        key: KEY,
        format: 'bibtex',
      })
      assert.equal(reply.status, 500)
      assert.equal(JSON.stringify(reply.body).includes(SECRET), false)
    }
  )

  it('refuses oversized export bodies and malformed search results', async () => {
    fixture.fetchStringWithResponse.mockResolvedValue({
      body: 'x'.repeat(256 * 1024 + 1),
    })
    fixture.fetchJson.mockResolvedValue({ not: 'an item array' })
    assert.equal(
      (await fixture.call('/user/zotero/item', { key: KEY, format: 'bibtex' }))
        .status,
      500
    )
    assert.equal(
      (await fixture.call('/user/zotero/items', { query: 'Title' })).status,
      500
    )
  })
})
