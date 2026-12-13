import { marked } from 'marked'
import DOMPurify from 'dompurify'
import katex from 'katex'
import 'katex/dist/katex.min.css'

marked.setOptions({ breaks: true })

interface MathSeg { tex: string; display: boolean }
function extractMath(src: string): { text: string; segs: MathSeg[] } {
  const segs: MathSeg[] = []
  let out = ''
  let i = 0
  const n = src.length
  const push = (tex: string, display: boolean): string => {
    segs.push({ tex, display })
    return `ZZKATEX${segs.length - 1}ZZ`
  }
  while (i < n) {
    const ch = src[i]
    if (ch === '`' && src.startsWith('```', i)) {
      const end = src.indexOf('```', i + 3)
      if (end === -1) { out += src.slice(i); break }
      out += src.slice(i, end + 3); i = end + 3; continue
    }
    if (ch === '`') {
      let run = 1
      while (src[i + run] === '`') run++
      const close = src.indexOf('`'.repeat(run), i + run)
      if (close === -1) { out += src.slice(i); break }
      out += src.slice(i, close + run); i = close + run; continue
    }
    if (ch === '\\' && src[i + 1] === '$') { out += '\\$'; i += 2; continue }
    if (ch === '$' && src[i + 1] === '$') {
      const end = src.indexOf('$$', i + 2)
      if (end !== -1) {
        const tex = src.slice(i + 2, end)
        if (tex.trim().length > 0) { out += push(tex, true); i = end + 2; continue }
      }
      out += '$$'; i += 2; continue
    }
    if (ch === '$') {
      const next = src[i + 1]
      if (next && !/\s/.test(next)) {
        let j = i + 1
        let close = -1
        while (j < n) {
          if (src[j] === '\\') { j += 2; continue }
          if (src[j] === '\n' && src[j + 1] === '\n') break
          if (src[j] === '$') {
            const prevOk = !/\s/.test(src[j - 1])
            const nextCh = src[j + 1]
            const nextOk = nextCh === undefined || !/[0-9]/.test(nextCh)
            if (prevOk && nextOk) close = j
            break
          }
          j++
        }
        if (close > i + 1) { out += push(src.slice(i + 1, close), false); i = close + 1; continue }
      }
      out += '$'; i++; continue
    }
    out += ch; i++
  }
  return { text: out, segs }
}

export function renderMarkdown(text: string): string {
  const { text: withTokens, segs } = extractMath(text)
  const html = marked.parse(withTokens, { async: false }) as string
  let clean = DOMPurify.sanitize(html)
  if (segs.length > 0) {
    const rendered = segs.map((s) => {
      try {
        return katex.renderToString(s.tex, { displayMode: s.display, throwOnError: true, strict: false, trust: false })
      } catch {
        return null
      }
    })
    const original = (idx: number): string => (segs[idx].display ? `$$${segs[idx].tex}$$` : `$${segs[idx].tex}$`)
    clean = clean.replace(/<p>ZZKATEX(\d+)ZZ<\/p>/g, (m, num) => rendered[Number(num)] ?? m)
    clean = clean.replace(/ZZKATEX(\d+)ZZ/g, (_m, num) => rendered[Number(num)] ?? original(Number(num)))
  }
  return clean
}

export function RichText({ text, className }: { text: string; className?: string }) {
  return (
    <div
      className={className ? `md ${className}` : 'md'}
      dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }}
    />
  )
}
