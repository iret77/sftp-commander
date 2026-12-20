import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { formatBytes, isMarkdownFile } from '../../shared/file-utils.ts'
import { t } from '../../shared/i18n/index.ts'
import type { EditorFilePayload } from '../../shared/types.ts'
import {
  editEditorBuffer,
  isEditorBufferDirty,
  loadEditorBuffer,
  markEditorBufferSaved,
  syncEditorBuffer
} from '../editor-buffer.ts'
import { Icon } from './Icons.tsx'
import { MarkdownPreview } from './MarkdownPreview.tsx'

export function QuickEditor({
  file,
  preview,
  onSave,
  onReload,
  onClose
}: {
  preview?: boolean
  file: EditorFilePayload
  onSave: (content: string) => Promise<void>
  onReload: () => Promise<void>
  onClose: () => void
}) {
  const [buffer, setBuffer] = useState(() => loadEditorBuffer(file))
  const [saving, setSaving] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [mdMode, setMdMode] = useState<'edit' | 'preview'>(preview ? 'preview' : 'edit')
  const [showFind, setShowFind] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [saveError, setSaveError] = useState<string | null>(null)
  const [confirmDiscard, setConfirmDiscard] = useState(false)

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  useEffect(() => { (textareaRef.current ?? overlayRef.current)?.focus() }, [])
  const gutterRef = useRef<HTMLDivElement>(null)
  const isMd = useMemo(() => isMarkdownFile(file.name), [file.name])

  // Each open or reload hands over a new payload object; only that replaces the text. A finished
  // save must not: the user may have typed on while it ran.
  useEffect(() => {
    setBuffer((b) => syncEditorBuffer(b, file))
    setSaveError(null)
  }, [file])

  const content = buffer.content
  const setContent = (next: string) => setBuffer((b) => editEditorBuffer(b, next))
  const readOnly = preview || file.readonly === true
  const dirty = isEditorBufferDirty(buffer)
  const lineCount = useMemo(() => Math.max(1, content.split('\n').length), [content])

  const handleSave = async () => {
    if (saving || readOnly) return
    const source = buffer.source
    const snapshot = buffer.content
    setSaving(true)
    setSaveError(null)
    try {
      await onSave(snapshot)
      setBuffer((b) => markEditorBufferSaved(b, source, snapshot))
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleClose = () => {
    if (dirty && !confirmDiscard) {
      setConfirmDiscard(true)
      return
    }
    onClose()
  }

  const handleFindNext = () => {
    const ta = textareaRef.current
    if (!ta || !findQuery) return
    const lowerText = content.toLowerCase()
    const lowerQ = findQuery.toLowerCase()
    const start = ta.selectionEnd || 0
    let idx = lowerText.indexOf(lowerQ, start)
    if (idx < 0) idx = lowerText.indexOf(lowerQ, 0)
    if (idx >= 0) {
      ta.focus()
      ta.setSelectionRange(idx, idx + findQuery.length)
    }
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      void handleSave()
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault()
      setShowFind((v) => !v)
    } else if (e.key === 'Escape') {
      if (showFind) setShowFind(false)
      else if (confirmDiscard) setConfirmDiscard(false)
      else handleClose()
    }
  }

  const handleTextareaKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Tab') {
      e.preventDefault()
      const ta = e.currentTarget as HTMLTextAreaElement
      if (ta.readOnly) return
      // Selection offsets index the textarea's own value, so splice that value, not `content`.
      const value = ta.value
      const start = ta.selectionStart
      const end = ta.selectionEnd
      const next = `${value.slice(0, start)}  ${value.slice(end)}`
      setContent(next)
      requestAnimationFrame(() => {
        ta.selectionStart = ta.selectionEnd = start + 2
      })
    }
  }

  return (
    <div tabIndex={-1} ref={overlayRef} class="editor-overlay" onKeyDown={onKeyDown}>
      <div class="editor-header">
        <div class="editor-title-wrap">
          <div class="editor-title">
            <span class="pill">{file.side === 'remote' ? t('panes.common.remote') : t('panes.common.local')}</span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {file.name}
            </span>
            {dirty && <span class="dirty-dot" title={t('panes.editor.unsavedTitle')} />}
          </div>
          <div class="editor-path" title={file.path}>
            {file.path}
          </div>
        </div>

        <div class="header-actions">
          {isMd && !preview && (
            <button
              class={`btn xs ${mdMode === 'preview' ? 'primary' : ''}`}
              onClick={() => setMdMode((m) => (m === 'edit' ? 'preview' : 'edit'))}
              title={t('panes.editor.togglePreviewTitle')}
            >
              {mdMode === 'preview' ? t('panes.editor.edit') : t('panes.editor.preview')}
            </button>
          )}
          <button
            class={`icon-btn ${wrap ? 'active' : ''}`}
            title={t('panes.editor.wrapTitle')}
            onClick={() => setWrap((w) => !w)}
          >
            <Icon name="wrap" size={14} />
          </button>
          <button
            class={`icon-btn ${showFind ? 'active' : ''}`}
            title={t('panes.editor.findTitle')}
            onClick={() => setShowFind((v) => !v)}
          >
            <Icon name="search" size={14} />
          </button>
          <button class="icon-btn" title={t('panes.editor.reloadTitle')} onClick={() => void onReload()}>
            <Icon name="refresh" size={14} />
          </button>
          {!preview && <button
            class="btn primary xs"
            disabled={saving || !dirty || readOnly}
            onClick={() => void handleSave()}
            title={t('panes.editor.saveTitle')}
          >
            <Icon name="save" size={12} /> {saving ? t('panes.editor.saving') : t('panes.editor.save')}
          </button>}
          <button class="icon-btn" title={t('panes.editor.closeTitle')} onClick={handleClose}>
            <Icon name="close" size={14} />
          </button>
        </div>
      </div>

      {confirmDiscard && (
        <div class="banner-error" style={{ margin: '0', borderRadius: 0 }}>
          <span>{t('panes.editor.confirmDiscard', { name: file.name })}</span>
          <div style={{ display: 'flex', gap: '4px', flexShrink: 0 }}>
            <button class="btn xs primary" onClick={() => void handleSave().then(() => setConfirmDiscard(false))}>
              {t('panes.editor.save')}
            </button>
            <button class="btn xs danger" onClick={onClose}>
              {t('panes.editor.discard')}
            </button>
            <button class="btn xs" onClick={() => setConfirmDiscard(false)}>
              {t('panes.editor.cancel')}
            </button>
          </div>
        </div>
      )}

      {saveError && (
        <div class="banner-error" style={{ margin: '0', borderRadius: 0 }}>
          <span>{t('panes.editor.saveError', { error: saveError })}</span>
          <button class="icon-btn" onClick={() => setSaveError(null)}>
            <Icon name="close" size={12} />
          </button>
        </div>
      )}

      {showFind && (
        <div class="editor-find-bar">
          <input
            class="search-input"
            style={{ height: '24px', paddingLeft: '8px' }}
            placeholder={t('panes.editor.findPlaceholder')}
            value={findQuery}
            autoFocus
            onInput={(e) => setFindQuery((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleFindNext()
            }}
          />
          <button class="btn xs" onClick={handleFindNext}>
            {t('panes.editor.findNext')}
          </button>
          <button class="icon-btn" onClick={() => setShowFind(false)}>
            <Icon name="close" size={12} />
          </button>
        </div>
      )}

      <div class="editor-body">
        {isMd && mdMode === 'preview' ? (
          <MarkdownPreview content={content} />
        ) : (
          <>
            <div ref={gutterRef} class="editor-gutter" aria-hidden="true">
              {Array.from({ length: lineCount }, (_, i) => (
                <div key={i}>{i + 1}</div>
              ))}
            </div>
            <textarea
              ref={textareaRef}
              class={`editor-textarea ${wrap ? 'wrap' : ''}`}
              value={content}
              readOnly={readOnly}
              spellcheck={false}
              onInput={(e) => setContent((e.target as HTMLTextAreaElement).value)}
              onKeyDown={handleTextareaKeyDown}
              onScroll={(e) => {
                if (gutterRef.current) {
                  gutterRef.current.scrollTop = (e.target as HTMLTextAreaElement).scrollTop
                }
              }}
            />
          </>
        )}
      </div>

      <div class="editor-footer">
        <span>
          {t('panes.editor.lineCount', { count: lineCount })} · {formatBytes(new Blob([content]).size)} · UTF-8
          {file.lineEnding && file.lineEnding !== 'lf' ? ` · ${file.lineEnding.toUpperCase()}` : ''}
        </span>
        <span>
          {preview ? t('panes.command.view') : readOnly ? t('panes.editor.readOnlyNotUtf8') : dirty ? t('panes.editor.modified') : t('panes.editor.saved')}
        </span>
      </div>
    </div>
  )
}
