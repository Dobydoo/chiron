import { marked } from 'marked'
import DOMPurify from 'dompurify'
import katex from 'katex'
import 'katex/dist/katex.min.css'

// AI-generated text is markdown; render it (marked) and sanitize
// (DOMPurify strips scripts and non-http(s)/mailto hrefs by default).
// Shared by chat answers and Tasks & Practice (question, options,
// explanation) so LaTeX formulas render the same everywhere.
marked.setOptions({ breaks: true })

// LaTeX math ($...$ inline, $$...$$ display) is extracted BEFORE marked
// runs and swapped back in as KaTeX HTML after sanitizing — KaTeX's
// output relies on MathML and inline styles that DOMPurify would
// mangle, and the TeX source is rendered locally with trust disabled
// and error fallback to the literal text, so the injected HTML is
// always KaTeX-generated, never raw user markup.
//
// The delimiter rules are deliberately conservative so dollar prices
// are never mistaken for math (pandoc-style):
//  - an opening $ may not be followed by whitespace;
//  - a closing $ may not be preceded by whitespace, nor followed by a
//    digit, and meeting another $ that fails those tests aborts the
//    span (so "$1.500 dan CP $2.900" pairs nothing: the second $ is
//    preceded by a space, and no valid close follows it);
//  - \$ is an escaped literal dollar, never a delimiter;
//  - code fences and inline code spans are copied verbatim, so shell
//    variables and code samples keep their dollars;
//  - an inline span may not cross a blank line.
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

// Rich AI text (markdown + LaTeX) as a block. The `md` class carries
// the shared typography, including KaTeX sizing and display overflow.
export function RichText({ text, className }: { text: string; className?: string }) {
  return (
    <div
      className={className ? `md ${className}` : 'md'}
      dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }}
    />
  )
}
