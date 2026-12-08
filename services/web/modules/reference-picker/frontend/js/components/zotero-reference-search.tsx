import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FetchError, getJSON } from '@/infrastructure/fetch-json'
import { signalWithTimeout } from '@/utils/abort-signal'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import OLFormSelect from '@/shared/components/ol/ol-form-select'
import {
  zoteroGroups,
  zoteroItems,
  zoteroBibtex,
  ZoteroImportError,
  type ZoteroGroup,
  type ZoteroItem,
} from '../utils/zotero-reference-import'

export type ZoteroImporter = (
  bibtex: string,
  signal: AbortSignal
) => Promise<string>

function errorKey(error: unknown) {
  if (error instanceof ZoteroImportError) {
    switch (error.reason) {
      case 'duplicate':
        return 'zotero_picker_duplicate'
      case 'target':
        return 'zotero_picker_target_error'
      case 'stale':
        return 'zotero_picker_stale'
      case 'invalid':
        return 'zotero_picker_invalid'
      case 'unconfirmed':
        return 'zotero_picker_unconfirmed'
    }
  }
  if (
    error instanceof FetchError &&
    [401, 403].includes(error.response?.status ?? 0)
  ) {
    return 'zotero_reference_loading_error_forbidden'
  }
  return 'zotero_reference_loading_error'
}

type GroupsState =
  | { status: 'loading' }
  | { status: 'error'; key: string }
  | { status: 'ready'; groups: ZoteroGroup[] | null }

type SearchState =
  | { status: 'idle' | 'loading'; request: string }
  | { status: 'error'; request: string; key: string }
  | { status: 'ready'; request: string; items: ZoteroItem[] }

function requestPath(path: 'items' | 'item', params: Record<string, string>) {
  const query = new URLSearchParams(params)
  return '/user/zotero/' + path + '?' + query
}

export default function ZoteroReferenceSearch({
  onImport,
  onImported,
  canWrite,
  targetName,
  onBusyChange,
}: {
  onImport: ZoteroImporter
  onImported: (key: string) => void
  canWrite: boolean
  targetName: string | null
  onBusyChange: (busy: boolean) => void
}) {
  const { t } = useTranslation()
  const [groupsState, setGroupsState] = useState<GroupsState>({
    status: 'loading',
  })
  const [group, setGroup] = useState('')
  const [query, setQuery] = useState('')
  const [format, setFormat] = useState<'bibtex' | 'biblatex'>('bibtex')
  const [reload, setReload] = useState(0)
  const [searchState, setSearchState] = useState<SearchState>({
    status: 'idle',
    request: '',
  })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const importRequest = useRef<AbortController | null>(null)

  useEffect(() => {
    const channel = new BroadcastChannel('zotero')
    channel.onmessage = event => {
      if (event.data?.type === 'zotero-linked') {
        if (importRequest.current) {
          importRequest.current.abort()
          importRequest.current = null
          setBusy(false)
          onBusyChange(false)
          setError('zotero_picker_unconfirmed')
        }
        setReload(value => value + 1)
      }
    }
    return () => channel.close()
  }, [onBusyChange])

  useEffect(() => {
    const controller = new AbortController()
    setGroupsState({ status: 'loading' })
    setGroup('')
    getJSON<unknown>('/user/zotero/groups', {
      signal: signalWithTimeout(controller.signal, 15000),
      swallowAbortError: false,
    })
      .then(response => {
        if (!controller.signal.aborted) {
          setGroupsState({ status: 'ready', groups: zoteroGroups(response) })
        }
      })
      .catch(error => {
        if (!controller.signal.aborted)
          setGroupsState({ status: 'error', key: errorKey(error) })
      })
    return () => controller.abort()
  }, [reload])

  const trimmed = query.trim()
  const searchRequest = JSON.stringify([group, trimmed])
  const linked = groupsState.status === 'ready' && groupsState.groups !== null
  useEffect(() => {
    if (!linked || !trimmed || trimmed.length > 200) {
      setSearchState({ status: 'idle', request: searchRequest })
      return
    }
    const controller = new AbortController()
    setSearchState({ status: 'loading', request: searchRequest })
    const timer = window.setTimeout(() => {
      const params: Record<string, string> = { query: trimmed }
      if (group) params.group_id = group
      getJSON<unknown>(requestPath('items', params), {
        signal: signalWithTimeout(controller.signal, 15000),
        swallowAbortError: false,
      })
        .then(response => {
          if (!controller.signal.aborted) {
            setSearchState({
              status: 'ready',
              request: searchRequest,
              items: zoteroItems(response),
            })
          }
        })
        .catch(error => {
          if (!controller.signal.aborted) {
            setSearchState({
              status: 'error',
              request: searchRequest,
              key: errorKey(error),
            })
          }
        })
    }, 300)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [group, linked, searchRequest, trimmed])

  useEffect(() => () => importRequest.current?.abort(), [])

  async function importItem(item: ZoteroItem) {
    if (
      !canWrite ||
      !targetName ||
      importRequest.current ||
      searchState.status !== 'ready' ||
      searchState.request !== searchRequest
    )
      return
    const controller = new AbortController()
    importRequest.current = controller
    setBusy(true)
    onBusyChange(true)
    setError(null)
    try {
      const params: Record<string, string> = { key: item.key, format }
      if (group) params.group_id = group
      const response = await getJSON<unknown>(requestPath('item', params), {
        signal: signalWithTimeout(controller.signal, 15000),
        swallowAbortError: false,
      })
      if (controller.signal.aborted) return
      const key = await onImport(zoteroBibtex(response), controller.signal)
      if (!controller.signal.aborted) onImported(key)
    } catch (error) {
      if (!controller.signal.aborted) setError(errorKey(error))
    } finally {
      if (!controller.signal.aborted) {
        importRequest.current = null
        setBusy(false)
        onBusyChange(false)
      }
    }
  }

  if (groupsState.status === 'loading')
    return <p role="status">{t('loading')}</p>
  if (groupsState.status === 'error') {
    return (
      <div role="alert">
        <p>{t(groupsState.key)}</p>
        <OLButton
          variant="secondary"
          onClick={() => setReload(value => value + 1)}
        >
          {t('retry')}
        </OLButton>
        <a href="/user/settings" target="_blank" rel="noopener noreferrer">
          {t('account_settings')}
        </a>
      </div>
    )
  }
  if (groupsState.groups === null) {
    return (
      <div>
        <p>{t('zotero_upgrade_prompt_content')}</p>
        <OLButton
          variant="primary"
          onClick={() => {
            const popup = window.open(
              '/user/zotero/oauth?popup=1',
              '_blank',
              'width=600,height=700'
            )
            if (!popup) window.location.assign('/user/zotero/oauth?popup=0')
          }}
        >
          {t('link_to_zotero')}
        </OLButton>
        <OLButton
          variant="secondary"
          onClick={() => setReload(value => value + 1)}
        >
          {t('retry')}
        </OLButton>
      </div>
    )
  }

  const current = searchState.request === searchRequest ? searchState : null
  return (
    <div className="zotero-reference-search">
      <p>{t('zotero_picker_source')}</p>
      {!canWrite && <p role="alert">{t('zotero_picker_permission')}</p>}
      {canWrite && !targetName && (
        <p role="alert">{t('zotero_picker_target_error')}</p>
      )}
      {targetName && <p>{t('zotero_picker_target', { name: targetName })}</p>}
      <OLFormSelect
        aria-label={t('zotero_picker_library')}
        value={group}
        disabled={busy}
        onChange={event => {
          setGroup(event.target.value)
          setError(null)
        }}
      >
        <option value="">{t('personal_library')}</option>
        {groupsState.groups.map(item => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </OLFormSelect>
      <OLFormSelect
        aria-label={t('zotero_picker_format')}
        value={format}
        disabled={busy}
        onChange={event =>
          setFormat(event.target.value === 'biblatex' ? 'biblatex' : 'bibtex')
        }
      >
        <option value="bibtex">BibTeX</option>
        <option value="biblatex">BibLaTeX</option>
      </OLFormSelect>
      <OLFormControl
        type="search"
        aria-label={t('zotero_picker_search')}
        placeholder={t('zotero_picker_search')}
        value={query}
        maxLength={200}
        disabled={busy}
        onChange={event => {
          setQuery(event.target.value)
          setError(null)
        }}
      />
      {error && <p role="alert">{t(error)}</p>}
      {busy && <p role="status">{t('zotero_picker_importing')}</p>}
      {!trimmed && <p>{t('references_picker_empty_hint')}</p>}
      {trimmed && (!current || current.status === 'loading') && (
        <p role="status">{t('loading_references')}</p>
      )}
      {current?.status === 'error' && <p role="alert">{t(current.key)}</p>}
      {current?.status === 'ready' && (
        <ul className="list-unstyled">
          {!current.items.length && <li>{t('no_references_found')}</li>}
          {current.items.map(item => (
            <li key={item.key} className="search-result-hit">
              <div className="hit-title">{item.title || item.key}</div>
              <div>
                {[item.creators, item.date].filter(Boolean).join(' — ')}
              </div>
              <OLButton
                variant="secondary"
                disabled={busy || !canWrite || !targetName}
                onClick={() => importItem(item)}
              >
                {t('zotero_picker_add_reference')}
              </OLButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
