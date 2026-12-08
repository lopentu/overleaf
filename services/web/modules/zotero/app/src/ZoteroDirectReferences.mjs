// @ts-check
import logger from '@overleaf/logger'
import OError from '@overleaf/o-error'
import { fetchJson, fetchStringWithResponse } from '@overleaf/fetch-utils'
import { z } from 'zod'
import { withProviderHttpsAgent } from '../../../../app/src/Features/Integrations/ProviderHttpsAgent.mjs'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import { parseBibtexItems } from '../../../../shared/bibtex/parser/bibtex-stream-parser.mts'
import {
  buildHeaders,
  getLibraryPath,
  normalizeApiError,
  REQUEST_TIMEOUT_MS,
  ZOTERO_API_URL,
} from './ZoteroApiClient.mjs'
import TokenManager from './TokenManager.mjs'

const SEARCH_LIMIT = 30
const MAX_SEARCH_BYTES = 2 * 1024 * 1024
const MAX_EXPORT_BYTES = 256 * 1024
const NOT_BIBLIOGRAPHIC = new Set(['note', 'attachment', 'annotation'])

const libraryId = z.string().regex(/^[1-9][0-9]{0,19}$/)
const itemKey = z.string().regex(/^[A-Z0-9]{8}$/)
const searchInput = z.object({
  query: z.string().max(200).trim().min(1),
  group_id: libraryId.optional(),
})
const itemInput = z.object({
  key: itemKey,
  group_id: libraryId.optional(),
  format: z.enum(['bibtex', 'biblatex']),
})
const credentialsSchema = z.object({
  apiKey: z.string().min(1).max(1024),
  zoteroUserId: libraryId,
})
const optionalText = z.string().nullish()
const itemList = z
  .array(
    z.object({
      key: itemKey,
      data: z.object({
        key: itemKey.optional(),
        itemType: z.string().min(1),
        title: optionalText,
        date: optionalText,
        creators: z
          .array(
            z.object({
              name: optionalText,
              firstName: optionalText,
              lastName: optionalText,
            })
          )
          .optional(),
        deleted: z.union([z.literal(0), z.literal(1), z.boolean()]).optional(),
      }),
    })
  )
  .max(SEARCH_LIMIT)

/** @param {string} userId @param {string} [groupId] */
async function getLibrary(userId, groupId) {
  const saved = await TokenManager.getCredentials(userId)
  const parsed = credentialsSchema.safeParse(saved)
  if (!parsed.success) {
    throw new OError('Zotero account is not linked', { status: 403 })
  }
  return {
    path: getLibraryPath(parsed.data.zoteroUserId, groupId),
    apiKey: parsed.data.apiKey,
  }
}

/** @param {string | null | undefined} text @param {number} limit */
function displayText(text, limit) {
  return (text ?? '').trim().slice(0, limit)
}

/**
 * @param {string} userId
 * @param {z.infer<typeof searchInput>} input
 */
async function searchReferences(userId, input) {
  const { path, apiKey } = await getLibrary(userId, input.group_id)
  const params = new URLSearchParams({
    q: input.query,
    qmode: 'titleCreatorYear',
    itemType: '-attachment || note || annotation',
    includeTrashed: '0',
    format: 'json',
    limit: String(SEARCH_LIMIT),
  })
  const url = `${ZOTERO_API_URL}${path}/items?${params}`
  try {
    const reply = await fetchJson(
      url,
      withProviderHttpsAgent('zotero', url, {
        headers: buildHeaders(apiKey),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: 'error',
        size: MAX_SEARCH_BYTES,
      })
    )
    const parsed = itemList.safeParse(reply)
    if (!parsed.success) {
      throw new OError('Invalid Zotero item search response', { status: 500 })
    }
    /** @type {Set<string>} */
    const seen = new Set()
    const items = []
    for (const { key, data } of parsed.data) {
      if (data.key !== undefined && data.key !== key) {
        throw new OError('Inconsistent Zotero item key', { status: 500 })
      }
      if (
        data.deleted ||
        NOT_BIBLIOGRAPHIC.has(data.itemType) ||
        seen.has(key)
      ) {
        continue
      }
      seen.add(key)
      const creators = (data.creators ?? [])
        .slice(0, 10)
        .map(creator => {
          return (
            displayText(creator.name, 128) ||
            [
              displayText(creator.firstName, 64),
              displayText(creator.lastName, 64),
            ]
              .filter(Boolean)
              .join(' ')
          )
        })
        .filter(Boolean)
        .join(', ')
      items.push({
        key,
        title: displayText(data.title, 512),
        creators: displayText(creators, 512),
        date: displayText(data.date, 64),
      })
    }
    return items
  } catch (err) {
    normalizeApiError(err, 'searchReferences')
  }
}

/**
 * @param {string} userId
 * @param {z.infer<typeof itemInput>} input
 */
async function exportReference(userId, input) {
  const { path, apiKey } = await getLibrary(userId, input.group_id)
  const url = `${ZOTERO_API_URL}${path}/items/${input.key}?format=${input.format}`
  try {
    const { body: bibtex } = await fetchStringWithResponse(
      url,
      withProviderHttpsAgent('zotero', url, {
        headers: buildHeaders(apiKey),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: 'error',
        size: MAX_EXPORT_BYTES,
      })
    )
    if (
      typeof bibtex !== 'string' ||
      !bibtex.trim() ||
      Buffer.byteLength(bibtex) > MAX_EXPORT_BYTES
    ) {
      throw new OError('Invalid Zotero item export response', { status: 500 })
    }
    const parsed = parseBibtexItems(bibtex.trim())
    const entries = parsed.filter(item => item.kind === 'entry')
    if (
      parsed.some(item => item.kind === 'junk') ||
      entries.length !== 1 ||
      entries[0].entry.fields.size === 0
    ) {
      throw new OError('Invalid Zotero item export response', { status: 500 })
    }
    return { bibtex }
  } catch (err) {
    normalizeApiError(err, 'exportReference')
  }
}

const publicErrors = {
  400: 'Invalid Zotero reference request',
  401: 'Authentication required',
  403: 'Zotero account is not linked or access is denied',
  404: 'Zotero item or library not found',
  429: 'Zotero rate limit exceeded',
  500: 'Zotero reference request failed',
  504: 'Zotero request timed out',
}

/**
 * @param {import('express').Response} res
 * @param {unknown} error
 * @param {'searchReferences' | 'exportReference'} operation
 */
function sendError(res, error, operation) {
  const info = OError.getFullInfo(error)
  const code = 'status' in info ? info.status : undefined
  const status =
    code === 400 ||
    code === 401 ||
    code === 403 ||
    code === 404 ||
    code === 429 ||
    code === 504
      ? code
      : 500
  // Never log exception text, provider response bodies, URLs or credentials.
  logger.error({ operation, status }, 'Zotero direct reference request failed')
  return res.status(status).json({ message: publicErrors[status] })
}

/**
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
export async function searchItems(req, res) {
  res.setHeader('Cache-Control', 'private, no-store')
  const parsed = searchInput.safeParse(req.query)
  if (!parsed.success)
    return res.status(400).json({ message: publicErrors[400] })
  const userId = SessionManager.getLoggedInUserId(req.session)
  if (!userId) return res.status(401).json({ message: publicErrors[401] })
  try {
    return res.json(await searchReferences(String(userId), parsed.data))
  } catch (err) {
    return sendError(res, err, 'searchReferences')
  }
}

/**
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
export async function getItem(req, res) {
  res.setHeader('Cache-Control', 'private, no-store')
  const parsed = itemInput.safeParse(req.query)
  if (!parsed.success)
    return res.status(400).json({ message: publicErrors[400] })
  const userId = SessionManager.getLoggedInUserId(req.session)
  if (!userId) return res.status(401).json({ message: publicErrors[401] })
  try {
    return res.json(await exportReference(String(userId), parsed.data))
  } catch (err) {
    return sendError(res, err, 'exportReference')
  }
}
