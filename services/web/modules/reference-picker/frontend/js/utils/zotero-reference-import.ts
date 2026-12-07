import type { Folder } from '@ol-types/folder'
import type { BibtexEntry } from '@shared/bibtex/bibtex-entry.mts'
import { parseBibFile } from '../../../../bib-editor/frontend/js/utils/bib-entry-position'
import { planBibImport } from '../../../../bib-editor/frontend/js/utils/bib-write'
import { isWritableCitationKey } from '../../../../bib-editor/frontend/js/utils/bib-validate'

export type ZoteroItem = {
  key: string
  title: string
  creators: string
  date: string
}

export type ZoteroGroup = { id: string; name: string }

export class ZoteroImportError extends Error {
  constructor(
    readonly reason:
      | 'invalid'
      | 'duplicate'
      | 'target'
      | 'stale'
      | 'unconfirmed'
  ) {
    super(reason)
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function boundedString(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length <= length
}

export function zoteroItems(response: unknown): ZoteroItem[] {
  if (!Array.isArray(response) || response.length > 30) {
    throw new ZoteroImportError('invalid')
  }
  const keys = new Set<string>()
  return response.map(row => {
    if (
      !object(row) ||
      typeof row.key !== 'string' ||
      !/^[A-Z0-9]{8}$/.test(row.key) ||
      keys.has(row.key) ||
      !boundedString(row.title, 4096) ||
      !boundedString(row.creators, 4096) ||
      !boundedString(row.date, 256)
    ) {
      throw new ZoteroImportError('invalid')
    }
    keys.add(row.key)
    return {
      key: row.key,
      title: row.title,
      creators: row.creators,
      date: row.date,
    }
  })
}

export function zoteroGroups(response: unknown): ZoteroGroup[] | null {
  if (response === null) return null
  if (!Array.isArray(response) || response.length > 1000) {
    throw new ZoteroImportError('invalid')
  }
  const ids = new Set<string>()
  return response.map(row => {
    if (
      !object(row) ||
      typeof row.id !== 'string' ||
      !/^\d{1,20}$/.test(row.id) ||
      ids.has(row.id) ||
      !boundedString(row.name, 1024)
    ) {
      throw new ZoteroImportError('invalid')
    }
    ids.add(row.id)
    return { id: row.id, name: row.name }
  })
}

const MAX_ENTRY = 128 * 1024

export function zoteroBibtex(response: unknown): string {
  if (
    !object(response) ||
    !boundedString(response.bibtex, MAX_ENTRY) ||
    !response.bibtex.trim()
  ) {
    throw new ZoteroImportError('invalid')
  }
  return response.bibtex
}

export function parseZoteroEntry(source: string): BibtexEntry {
  if (source.length > MAX_ENTRY) throw new ZoteroImportError('invalid')
  const parsed = parseBibFile(source)
  const item = parsed[0]
  if (
    parsed.length !== 1 ||
    item.sourceFieldRanges === undefined ||
    source.slice(0, item.from).trim() ||
    source.slice(item.to).trim() ||
    !item.entry.key ||
    !isWritableCitationKey(item.entry.key)
  ) {
    throw new ZoteroImportError('invalid')
  }
  return item.entry
}

export function hasCitationKey(source: string, key: string) {
  return parseBibFile(source).some(
    item => item.entry.key.toLowerCase() === key.toLowerCase()
  )
}

export function hasExactAppendedEntry(source: string, entry: BibtexEntry) {
  const matches = parseBibFile(source).filter(
    item => item.entry.key.toLowerCase() === entry.key.toLowerCase()
  )
  return (
    matches.length === 1 &&
    matches[0].sourceFieldRanges !== undefined &&
    matches[0].entry.toString() === entry.toString()
  )
}

export function planZoteroAppend(source: string, entry: BibtexEntry) {
  if (hasCitationKey(source, entry.key))
    throw new ZoteroImportError('duplicate')
  const plan = planBibImport(source, [entry])
  if (!plan.ok || plan.changes.length !== 1)
    throw new ZoteroImportError('invalid')
  const change = plan.changes[0]
  if (
    change.from !== source.length ||
    change.to !== source.length ||
    !hasExactAppendedEntry(source + change.insert, entry)
  ) {
    throw new ZoteroImportError('invalid')
  }
  return change
}

export type BibliographyTarget = { id: string | null; name: string }

/** Every .bib visible in the tree must be represented in the refreshed
 * snapshot. Otherwise an index miss is not a safe duplicate check. */
export function bibliographyPaths(root: Folder): string[] {
  const paths: string[] = []
  function visit(folder: Folder, prefix: string) {
    for (const item of [...folder.docs, ...folder.fileRefs]) {
      if (/\.bib$/i.test(item.name)) paths.push(prefix + item.name)
    }
    for (const child of folder.folders) visit(child, prefix + child.name + '/')
  }
  visit(root, '')
  return paths
}

/** Only native editable docs are eligible. A linked file is never a target. */
export function selectBibliography(
  root: Folder,
  mainId?: string | null
): BibliographyTarget {
  const all: { id: string; name: string }[] = []
  function visit(folder: Folder, prefix: string) {
    for (const doc of folder.docs) {
      if (/\.bib$/i.test(doc.name))
        all.push({ id: doc._id, name: prefix + doc.name })
    }
    for (const child of folder.folders) visit(child, prefix + child.name + '/')
  }
  visit(root, '')
  if (mainId) {
    const chosen = all.find(item => item.id === mainId)
    if (!chosen) throw new ZoteroImportError('target')
    return chosen
  }

  const conventional = all.find(item => item.name === 'references.bib')
  if (conventional) return conventional
  if (all.length === 1) return all[0]
  // Do not pick an arbitrary bibliography if the project has several.
  if (all.length > 1) throw new ZoteroImportError('target')
  if (
    [...root.docs, ...root.fileRefs, ...root.folders].some(
      item => item.name === 'references.bib'
    )
  ) {
    throw new ZoteroImportError('target')
  }
  return { id: null, name: 'references.bib' }
}

/** Stop awaiting an import on cancellation; a previously submitted OT edit is
 * still settled by OpenDocuments, never detached or silently discarded. */
export function waitForImport<T>(
  operation: Promise<T>,
  signal: AbortSignal
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort)
      reject(new ZoteroImportError('unconfirmed'))
    }
    signal.addEventListener('abort', abort, { once: true })
    operation.then(
      result => {
        signal.removeEventListener('abort', abort)
        if (signal.aborted) abort()
        else resolve(result)
      },
      error => {
        signal.removeEventListener('abort', abort)
        reject(error)
      }
    )
    if (signal.aborted) abort()
  })
}
