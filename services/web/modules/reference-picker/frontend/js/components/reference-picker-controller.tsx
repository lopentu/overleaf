import React, { useEffect, useRef, useState } from 'react'
import type { Text } from '@codemirror/state'
import { useCitationHint } from '../hooks/use-citation-hint'
import ReferencePickerModal from './reference-picker-modal'
import { citationRange } from '../extensions/reference-picker-keybinding'
import { useEditorViewContext } from '@/features/ide-react/context/editor-view-context'
import { useEditorOpenDocContext } from '@/features/ide-react/context/editor-open-doc-context'
import { useEditorManagerContext } from '@/features/ide-react/context/editor-manager-context'
import { useEditorPropertiesContext } from '@/features/ide-react/context/editor-properties-context'
import { usePermissionsContext } from '@/features/ide-react/context/permissions-context'
import { useConnectionContext } from '@/features/ide-react/context/connection-context'
import { useIdeReactContext } from '@/features/ide-react/context/ide-react-context'
import { useFileTreeData } from '@/shared/context/file-tree-data-context'
import { useProjectContext } from '@/shared/context/project-context'
import { useTrackingChangesMode } from '@/shared/hooks/use-tracking-changes-mode'
import { syncCreateEntity } from '@/features/file-tree/util/sync-mutation'
import { findDocEntityById } from '@/features/ide-react/util/find-doc-entity-by-id'
import getMeta from '@/utils/meta'
import { signalWithTimeout } from '@/utils/abort-signal'
import type { CitationPickerInvocation } from '@/features/source-editor/utils/citation-picker'
import {
  bibliographyPaths,
  hasCitationKey,
  hasExactAppendedEntry,
  parseZoteroEntry,
  planZoteroAppend,
  selectBibliography,
  waitForImport,
  ZoteroImportError,
} from '../utils/zotero-reference-import'

type Picker = {
  from: number
  to: number
  initialKeys: string[]
  newCitation: boolean
  document: Text
  docId: string | null
  importedKeys: Set<string>
  returnFocus?: () => HTMLElement
}

const MAX_BIB_CHECK = 8 * 1024 * 1024

export default function ReferencePickerController() {
  const { view } = useEditorViewContext()
  const { currentDocumentId } = useEditorOpenDocContext()
  const { openDocs } = useEditorManagerContext()
  const { trackChanges, wantTrackChanges } = useEditorPropertiesContext()
  const { write } = usePermissionsContext()
  const editingMode = useTrackingChangesMode()
  const { isConnected } = useConnectionContext()
  const { permissionsLevel, projectJoined } = useIdeReactContext()
  const { fileTreeData, fileTreeReadOnly } = useFileTreeData()
  const { project, projectId, projectSnapshot } = useProjectContext()
  const canImport =
    write &&
    editingMode === 'edit' &&
    (permissionsLevel === 'owner' || permissionsLevel === 'readAndWrite') &&
    projectJoined &&
    isConnected &&
    !trackChanges &&
    !wantTrackChanges &&
    !fileTreeReadOnly &&
    Boolean(view && !view.state.readOnly && currentDocumentId)
  const zoteroEnabled = Boolean(
    getMeta('ol-ExposedSettings').zoteroEnabled && !getMeta('ol-anonymous')
  )
  const [picker, setPicker] = useState<Picker | null>(null)
  const pickerRef = useRef<Picker | null>(null)
  const live = useRef({
    view,
    currentDocumentId,
    canImport,
    fileTreeData,
    project,
    projectId,
  })
  live.current = {
    view,
    currentDocumentId,
    canImport,
    fileTreeData,
    project,
    projectId,
  }

  useCitationHint(view, picker === null)

  useEffect(() => {
    if (!view) return

    const open = (event: Event) => {
      if (view.state.readOnly) return
      const detail = (event as CustomEvent<CitationPickerInvocation>).detail
      const range = detail?.range ?? citationRange(view)
      const from = range?.braceFrom ?? view.state.selection.main.head
      const to = range?.braceTo ?? from
      const content = view.state.doc.sliceString(from, to)
      const initialKeys =
        content.replace(/%[^\n]*/g, '').match(/[^\s,]+/g) ?? []
      const next = {
        from,
        to,
        initialKeys,
        newCitation: !range,
        document: view.state.doc,
        docId: live.current.currentDocumentId,
        importedKeys: new Set<string>(),
        returnFocus: detail?.returnFocus,
      }
      event.preventDefault()
      pickerRef.current = next
      setPicker(next)
    }

    window.addEventListener('reference:openPicker', open)
    return () => window.removeEventListener('reference:openPicker', open)
  }, [view])

  useEffect(
    () => () => {
      pickerRef.current = null
    },
    []
  )

  if (!picker || !view) return null
  const originalPicker = picker
  const originalView = view

  function originCurrent(signal?: AbortSignal) {
    return (
      !signal?.aborted &&
      pickerRef.current === originalPicker &&
      live.current.view === originalView &&
      live.current.currentDocumentId === originalPicker.docId &&
      live.current.projectId === projectId &&
      live.current.canImport &&
      originalView.state.doc === originalPicker.document &&
      !originalView.state.readOnly
    )
  }

  function close() {
    pickerRef.current = null
    setPicker(null)
  }

  function save(keys: string[]) {
    if (!picker || !view || view.state.readOnly) return false
    // Preserve the ordinary local-only workflow. Once a Zotero key was
    // imported, its original citation range is never reused in a changed doc.
    if (keys.some(key => picker.importedKeys.has(key)) && !originCurrent())
      return false
    const { from, to, initialKeys, newCitation } = picker
    const changed =
      keys.length !== initialKeys.length ||
      keys.some((key, index) => key !== initialKeys[index])
    if (newCitation || changed) {
      const content = keys.join(', ')
      const insert = newCitation ? `\\cite{${content}}` : content
      view.dispatch({
        changes: { from, to, insert },
        selection: {
          anchor: newCitation ? from + insert.length - 1 : from + insert.length,
        },
      })
    }
    return true
  }

  const target = () =>
    selectBibliography(
      live.current.fileTreeData,
      live.current.project?.mainBibliographyDocId
    )
  let targetName: string | null = null
  try {
    targetName = target().name
  } catch {
    // Ambiguous/missing configured target: user must select a writable
    // bibliography in project settings, not accidentally write another file.
  }

  async function importZotero(bibtex: string, outerSignal: AbortSignal) {
    const signal = signalWithTimeout(outerSignal, 30000)
    const ensureOrigin = () => {
      if (!originCurrent(signal)) throw new ZoteroImportError('stale')
    }
    ensureOrigin()
    const entry = parseZoteroEntry(bibtex)
    const chosen = target()
    async function checkProjectConflicts(excludePath?: string) {
      // Refresh only after normal buffered edits settle; a partial snapshot
      // or unavailable bibliography is not absence proof.
      await waitForImport(openDocs.awaitBufferedOps(signal), signal)
      ensureOrigin()
      if (openDocs.hasUnsavedChanges())
        throw new ZoteroImportError('unconfirmed')
      await waitForImport(projectSnapshot.refresh(), signal)
      ensureOrigin()
      const docs = projectSnapshot
        .getDocPaths()
        .filter(path => /\.bib$/i.test(path))
      const binaries = projectSnapshot
        .getBinaryFilePathsWithHash()
        .filter(item => /\.bib$/i.test(item.path))
      const known = new Set([...docs, ...binaries.map(item => item.path)])
      if (
        bibliographyPaths(live.current.fileTreeData).some(
          path => path !== excludePath && !known.has(path)
        )
      ) {
        throw new ZoteroImportError('unconfirmed')
      }
      let budget = MAX_BIB_CHECK
      function check(content: unknown) {
        if (typeof content !== 'string' || content.length > budget) {
          throw new ZoteroImportError('unconfirmed')
        }
        budget -= content.length
        if (hasCitationKey(content, entry.key)) {
          // After the acknowledged append, do not claim "nothing was added":
          // a concurrently introduced cross-document duplicate is uncertain.
          throw new ZoteroImportError(excludePath ? 'unconfirmed' : 'duplicate')
        }
      }
      for (const path of docs) {
        if (path !== excludePath) check(projectSnapshot.getDocContents(path))
      }
      for (const { path, size } of binaries) {
        if (path === excludePath) continue
        if (size > budget) throw new ZoteroImportError('unconfirmed')
        check(
          await waitForImport(
            projectSnapshot.getBinaryFileContents(path, { maxSize: budget }),
            signal
          )
        )
        ensureOrigin()
      }
    }
    await checkProjectConflicts()
    const confirmed = target()
    if (chosen.id !== confirmed.id || chosen.name !== confirmed.name) {
      throw new ZoteroImportError('target')
    }

    let targetId = chosen.id
    if (!targetId) {
      // The same create-doc endpoint/flow used by FileTree, scoped explicitly
      // to the project root (not the arbitrary currently selected folder).
      const created = await waitForImport(
        syncCreateEntity(
          projectId,
          live.current.fileTreeData._id,
          {
            endpoint: 'doc',
            name: chosen.name,
          },
          signal
        ),
        signal
      )
      if (created.name !== chosen.name || !created._id)
        throw new ZoteroImportError('target')
      targetId = created._id
      ensureOrigin()
    }
    if (!targetId || targetId === originalPicker.docId)
      throw new ZoteroImportError('target')
    const docId = targetId
    try {
      await waitForImport(
        openDocs.withBackgroundDocument(docId, async document => {
          ensureOrigin()
          if (
            chosen.id &&
            findDocEntityById(live.current.fileTreeData, docId) === null
          ) {
            throw new ZoteroImportError('target')
          }
          const liveTarget = target()
          if (
            liveTarget.name !== chosen.name ||
            (chosen.id
              ? liveTarget.id !== docId
              : liveTarget.id !== null && liveTarget.id !== docId)
          ) {
            throw new ZoteroImportError('target')
          }
          const source = document.getSnapshot()
          if (source === undefined || source.length > MAX_BIB_CHECK)
            throw new ZoteroImportError('unconfirmed')
          const change = planZoteroAppend(source, entry)
          // No await between the authoritative source guard and the same-room
          // collaborative append. Only the exact ShareJS server ack is success.
          ensureOrigin()
          await document.appendAcknowledged(source, change.insert, signal)
          const updated = document.getSnapshot()
          if (updated === undefined || !hasExactAppendedEntry(updated, entry)) {
            throw new ZoteroImportError('unconfirmed')
          }
        }),
        signal
      )
    } catch (error) {
      if (error instanceof ZoteroImportError) throw error
      throw new ZoteroImportError('unconfirmed')
    }
    // Recheck the other files after acknowledgment. The target was checked
    // against its live room immediately after the same server ack.
    await checkProjectConflicts(chosen.name)
    ensureOrigin()
    originalPicker.importedKeys.add(entry.key)
    window.dispatchEvent(new CustomEvent('reference:added'))
    return entry.key
  }

  return (
    <ReferencePickerModal
      show
      onClose={close}
      onApply={save}
      returnFocus={applied =>
        applied ? view.contentDOM : (picker.returnFocus?.() ?? view.contentDOM)
      }
      initialKeys={picker.initialKeys}
      zoteroEnabled={zoteroEnabled}
      zoteroCanWrite={canImport}
      zoteroTargetName={targetName}
      onZoteroImport={importZotero}
    />
  )
}
