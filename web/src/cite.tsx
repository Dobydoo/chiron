// CiteDialog — the "Kutip" panel. Given a reference (an OpenAlex
// search result or a Library item carrying reference metadata), it
// formats the citation in the chosen style via the pure formatter in
// citations.ts and copies it — rich text (with italics) plus a plain
// text fallback — with a toast confirming the copy.
import { useMemo, useState } from 'react'
import { Dialog, Dropdown } from './ui'
import { useT } from './i18n'
import { toast } from './notify'
import {
  CITATION_FORMATS,
  formatCitation,
  type CitationFormat,
  type CitationMeta,
} from './citations'
import type { RefMeta } from './api'

export function toCitationMeta(ref: RefMeta): CitationMeta {
  return {
    title: ref.title,
    authors: ref.authors ?? [],
    year: ref.year ?? null,
    venue: ref.venue || undefined,
    volume: ref.volume || undefined,
    issue: ref.issue || undefined,
    pages: ref.pages || undefined,
    doi: ref.doi || undefined,
  }
}

export function CiteDialog({ meta, onClose }: { meta: CitationMeta; onClose: () => void }) {
  const { t, locale } = useT()
  const [format, setFormat] = useState<CitationFormat>('apa7')
  const accessedLabel = useMemo(
    () => new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date()),
    [locale],
  )
  const result = useMemo(
    () => formatCitation(meta, format, { accessedLabel }),
    [meta, format, accessedLabel],
  )

  async function copy() {
    try {
      // Rich copy first so pasting into a document keeps the italics.
      const ClipboardItemCtor = (window as unknown as { ClipboardItem?: typeof ClipboardItem }).ClipboardItem
      if (ClipboardItemCtor && navigator.clipboard?.write) {
        const item = new ClipboardItemCtor({
          'text/html': new Blob([result.html], { type: 'text/html' }),
          'text/plain': new Blob([result.plain], { type: 'text/plain' }),
        })
        await navigator.clipboard.write([item])
      } else {
        await navigator.clipboard.writeText(result.plain)
      }
      toast({ kind: 'success', body: t('cite.copied') })
      onClose()
    } catch {
      toast({ kind: 'error', body: t('cite.copyFail') })
    }
  }

  return (
    <Dialog
      title={t('cite.title')}
      confirmLabel={t('cite.copy')}
      cancelLabel={t('cite.close')}
      onConfirm={() => void copy()}
      onCancel={onClose}
    >
      <div className="cite-dialog">
        <label className="cite-format-row">
          <span>{t('cite.format')}</span>
          <Dropdown
            value={format}
            options={CITATION_FORMATS.map((f) => ({ value: f.id, label: f.label }))}
            onChange={(v) => setFormat(v as CitationFormat)}
          />
        </label>
        {result.mono ? (
          <pre className="cite-preview cite-mono">{result.plain}</pre>
        ) : (
          <p className="cite-preview" dangerouslySetInnerHTML={{ __html: result.html }} />
        )}
      </div>
    </Dialog>
  )
}
