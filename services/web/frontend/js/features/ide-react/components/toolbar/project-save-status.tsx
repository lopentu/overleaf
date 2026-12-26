import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useEditorManagerContext } from '@/features/ide-react/context/editor-manager-context'
import { useIdeReactContext } from '@/features/ide-react/context/ide-react-context'
import { useConnectionContext } from '@/features/ide-react/context/connection-context'
import { useUnsavedDocsContext } from '@/features/ide-react/context/unsaved-docs-context'
import MaterialIcon from '@/shared/components/material-icon'
import useEventListener from '@/shared/hooks/use-event-listener'

const indicators = {
  saved: { label: 'saved', icon: 'check' },
  saving: { label: 'saving', icon: 'sync' },
  unsaved: { label: 'editor_unsaved_changes', icon: 'wifi_off' },
  disconnected: { label: 'disconnected', icon: 'wifi_off' },
} as const

export default function ProjectSaveStatus() {
  const { t } = useTranslation()
  const { openDocs } = useEditorManagerContext()
  const { projectJoined, permissionsLevel, outOfSync } = useIdeReactContext()
  const { isConnected, connectionState } = useConnectionContext()
  const { isSavingStalled } = useUnsavedDocsContext()
  const [hasPendingEdits, setHasPendingEdits] = useState(() =>
    openDocs.hasUnsavedChanges()
  )
  const disconnected =
    !isConnected || connectionState.reconnectAt !== null || outOfSync
  const readPendingEdits = useCallback(() => {
    setHasPendingEdits(openDocs.hasUnsavedChanges())
  }, [openDocs])
  useEventListener('doc:changed', readPendingEdits)
  useEventListener('doc:saved', readPendingEdits)
  useEffect(() => {
    readPendingEdits()
  }, [readPendingEdits, disconnected, projectJoined])

  const canEdit =
    permissionsLevel === 'owner' || permissionsLevel === 'readAndWrite'
  if (!projectJoined || (!canEdit && !hasPendingEdits)) return null

  let indicator: keyof typeof indicators
  if (hasPendingEdits) {
    indicator = disconnected || isSavingStalled ? 'unsaved' : 'saving'
  } else {
    indicator = disconnected ? 'disconnected' : 'saved'
  }
  const { label, icon } = indicators[indicator]

  return (
    <div
      className={`ide-redesign-toolbar-offline-indicator overlope-save-status overlope-save-status-${indicator}`}
      role="status"
    >
      <MaterialIcon type={icon} />
      <span>{t(label)}</span>
    </div>
  )
}
