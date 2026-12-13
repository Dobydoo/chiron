// Auto-citation formatter for Library references (OpenAlex metadata).
//
// Pure module (no imports) so it can be unit-tested in Node — see
// tools/test_citations.mjs. It formats a journal-article reference in
// APA 7, MLA 9, Chicago 17 (author-date), IEEE, Harvard (Cite Them
// Right) and Vancouver, plus BibTeX. Rules honoured per format:
// author inversion/initials, et-al thresholds, page-range styles
// (Chicago/Vancouver compress the last page), DOI rendered as
// https://doi.org/... where the style asks for it. Missing fields are
// simply omitted — nothing is ever invented. Journal names are used
// as stored (full name; IEEE/Vancouver would abbreviate in print, we
// have no abbreviation source and do not guess one).
//
// Each formatter builds an HTML string (italics via <i>) and the
// plain text is derived by stripping the tags, so the copy action can
// offer both rich and plain text from one source of truth.

export interface CitationMeta {
  title: string
  authors: string[]
  year?: number | null
  venue?: string
  volume?: string
  issue?: string
  pages?: string // "207-217", "112-120", or a single locator like "e1"
  doi?: string // bare DOI, no https://doi.org/ prefix
}

export type CitationFormat =
  | 'apa7' | 'mla9' | 'chicago17' | 'ieee' | 'harvard' | 'vancouver' | 'bibtex'

export const CITATION_FORMATS: { id: CitationFormat; label: string }[] = [
  { id: 'apa7', label: 'APA 7' },
  { id: 'mla9', label: 'MLA 9' },
  { id: 'chicago17', label: 'Chicago 17' },
  { id: 'ieee', label: 'IEEE' },
  { id: 'harvard', label: 'Harvard' },
  { id: 'vancouver', label: 'Vancouver' },
  { id: 'bibtex', label: 'BibTeX' },
]

export interface FormattedCitation {
  html: string
  plain: string
  mono: boolean // render in a monospace block (BibTeX)
}

// ── name handling ────────────────────────────────────────────────────────

interface NameParts {
  family: string
  given: string[]
}

function parseName(display: string): NameParts {
  const tokens = display.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return { family: '', given: [] }
  if (tokens.length === 1) return { family: tokens[0], given: [] }
  return { family: tokens[tokens.length - 1], given: tokens.slice(0, -1) }
}

/** "J. S." — dotted initials, one per given-name token. */
function initialsDotted(given: string[]): string {
  return given
    .map((tok) =>
      tok
        .split('-')
        .map((part) => (part ? `${part[0].toUpperCase()}.` : ''))
        .join('-'),
    )
    .filter(Boolean)
    .join(' ')
}

/** "JS" — concatenated initials (Vancouver). */
function initialsBare(given: string[]): string {
  return given
    .map((tok) => tok.replace(/[^A-Za-zÀ-Þ]/g, '').slice(0, 1).toUpperCase())
    .join('')
}

/** "J.S." — dotted initials without spaces (Harvard CTR). */
function initialsTight(given: string[]): string {
  return given
    .map((tok) =>
      tok
        .split('-')
        .map((part) => (part ? `${part[0].toUpperCase()}.` : ''))
        .join('-'),
    )
    .filter(Boolean)
    .join('')
}

function joinAnd(parts: string[], andWord: string): string {
  if (parts.length <= 1) return parts.join('')
  if (parts.length === 2) return `${parts[0]} ${andWord} ${parts[1]}`
  return `${parts.slice(0, -1).join(', ')}, ${andWord} ${parts[parts.length - 1]}`
}

function joinCommaAnd(parts: string[]): string {
  if (parts.length <= 1) return parts.join('')
  return `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`
}

// ── text transforms ──────────────────────────────────────────────────────

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Sentence case: capitalize the first letter only, keep the rest as
 *  stored (OpenAlex/Crossref article titles are normally already in
 *  sentence case; we never force-lowercase, which would corrupt
 *  proper nouns and acronyms). */
function sentenceTitle(t: string): string {
  const s = t.trim()
  return s ? s[0].toUpperCase() + s.slice(1) : s
}

const SMALL_WORDS = new Set([
  'a', 'an', 'the', 'and', 'but', 'or', 'nor', 'for', 'so', 'yet',
  'at', 'by', 'for', 'in', 'into', 'of', 'off', 'on', 'onto', 'per',
  'to', 'up', 'via', 'with', 'as', 'from', 'over', 'under', 'than',
])

function capWord(w: string): string {
  if (!w) return w
  if (/^[A-Z0-9]{2,}$/.test(w)) return w // acronym, keep
  return w
    .split('-')
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
    .join('-')
}

/** Headline/title case (MLA, Chicago): capitalize principal words;
 *  small words stay lowercase mid-title but are capitalized as the
 *  first word, the last word, or the first word after a colon. */
function titleCase(t: string): string {
  const words = t.trim().split(/\s+/)
  return words
    .map((w, i) => {
      const bare = w.replace(/[^A-Za-zÀ-ÿ'-]/g, '').toLowerCase()
      const isEdge = i === 0 || i === words.length - 1
      const afterColon = i > 0 && /:$/.test(words[i - 1])
      if (!isEdge && !afterColon && SMALL_WORDS.has(bare)) {
        return w[0].toLowerCase() + w.slice(1)
      }
      return capWord(w)
    })
    .join(' ')
}

/** Page range with an en dash: "207-217" -> "207–217". */
function pagesEn(pages: string): string {
  return pages.replace(/(\d)\s*-\s*(\d)/, '$1–$2')
}

function isRange(pages: string): boolean {
  return /\d\s*-\s*\d/.test(pages)
}

/** Chicago/NLM inclusive-page compression (Chicago 9.61):
 *  207-217 -> 207–17, 112-120 -> 112–20, 203-209 -> 203–9,
 *  100-104 and 1499-1501 stay full. */
function pagesCompressed(pages: string, dash: string): string {
  const m = pages.match(/^(\d+)\s*-\s*(\d+)$/)
  if (!m) return pagesEn(pages)
  const a = parseInt(m[1], 10)
  const b = parseInt(m[2], 10)
  if (b <= a) return pagesEn(pages)
  let tail: string
  if (a < 100 || a % 100 === 0 || Math.floor(a / 100) !== Math.floor(b / 100)) {
    tail = String(b)
  } else if (a % 100 < 10) {
    tail = Math.floor(a / 10) === Math.floor(b / 10) ? String(b % 10) : String(b % 100)
  } else {
    tail = String(b % 100).padStart(2, '0')
  }
  return `${a}${dash}${tail}`
}

function doiUrl(doi?: string): string {
  return doi ? `https://doi.org/${doi}` : ''
}

// ── author lists per style ───────────────────────────────────────────────

function apaAuthors(authors: string[]): string {
  const parts = authors.map((a) => {
    const p = parseName(a)
    const init = initialsDotted(p.given)
    return init ? `${p.family}, ${init}` : p.family
  })
  if (parts.length === 0) return ''
  if (parts.length > 20) {
    return `${parts.slice(0, 19).join(', ')}, ... ${parts[parts.length - 1]}`
  }
  if (parts.length === 1) return parts[0]
  return `${parts.slice(0, -1).join(', ')}, & ${parts[parts.length - 1]}`
}

function mlaAuthors(authors: string[]): string {
  if (authors.length === 0) return ''
  const first = parseName(authors[0])
  const firstStr = first.given.length
    ? `${first.family}, ${first.given.join(' ')}`
    : first.family
  if (authors.length === 1) return firstStr
  if (authors.length === 2) {
    const second = parseName(authors[1])
    const secondStr = second.given.length
      ? `${second.given.join(' ')} ${second.family}`
      : second.family
    return `${firstStr}, and ${secondStr}`
  }
  return `${firstStr}, et al`
}

function chicagoAuthors(authors: string[]): string {
  if (authors.length === 0) return ''
  const render = (a: string, invert: boolean): string => {
    const p = parseName(a)
    if (!p.given.length) return p.family
    return invert ? `${p.family}, ${p.given.join(' ')}` : `${p.given.join(' ')} ${p.family}`
  }
  if (authors.length > 10) {
    const head = authors.slice(0, 7).map((a, i) => render(a, i === 0))
    return `${head.join(', ')}, et al.`
  }
  return joinCommaAnd(authors.map((a, i) => render(a, i === 0)))
}

function ieeeAuthors(authors: string[]): string {
  if (authors.length === 0) return ''
  const render = (a: string): string => {
    const p = parseName(a)
    const init = initialsDotted(p.given)
    return init ? `${init} ${p.family}` : p.family
  }
  if (authors.length > 6) return `${render(authors[0])} et al.`
  const parts = authors.map(render)
  // IEEE: two authors join with a bare "and" (no serial comma).
  return parts.length === 2 ? joinAnd(parts, 'and') : joinCommaAnd(parts)
}

function harvardAuthors(authors: string[]): string {
  if (authors.length === 0) return ''
  const render = (a: string): string => {
    const p = parseName(a)
    const init = initialsTight(p.given)
    return init ? `${p.family}, ${init}` : p.family
  }
  if (authors.length > 3) return `${render(authors[0])} et al.`
  return joinAnd(authors.map(render), 'and')
}

function vancouverAuthors(authors: string[]): string {
  if (authors.length === 0) return ''
  const render = (a: string): string => {
    const p = parseName(a)
    const init = initialsBare(p.given)
    return init ? `${p.family} ${init}` : p.family
  }
  if (authors.length > 6) {
    return `${authors.slice(0, 6).map(render).join(', ')}, et al`
  }
  return authors.map(render).join(', ')
}

// ── formatters ───────────────────────────────────────────────────────────

function finish(html: string, mono = false): FormattedCitation {
  const plain = html
    .replace(/<i>/g, '')
    .replace(/<\/i>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
  return { html, plain, mono }
}

function fmtApa(m: CitationMeta): FormattedCitation {
  const authors = apaAuthors(m.authors)
  const year = m.year ? String(m.year) : 'n.d.'
  const title = esc(sentenceTitle(m.title))
  let venueSeg = ''
  if (m.venue) {
    venueSeg = `<i>${esc(m.venue)}</i>`
    if (m.volume) {
      venueSeg += `, <i>${esc(m.volume)}</i>`
      if (m.issue) venueSeg += `(${esc(m.issue)})`
    }
    if (m.pages) venueSeg += `, ${esc(pagesEn(m.pages))}`
  }
  const doi = doiUrl(m.doi)
  const tail = doi ? `. ${esc(doi)}` : '.'
  const head = authors ? `${esc(authors)} (${year}). ${title}.` : `${title}. (${year}).`
  return finish(venueSeg ? `${head} ${venueSeg}${tail}` : `${head}${doi ? ` ${esc(doi)}` : ''}`)
}

function fmtMla(m: CitationMeta): FormattedCitation {
  const authors = mlaAuthors(m.authors)
  const titleSeg = `"${esc(titleCase(m.title))}."`
  let seg = ''
  if (m.venue) {
    seg = `<i>${esc(m.venue)}</i>`
    if (m.volume) seg += `, vol. ${esc(m.volume)}`
    if (m.issue) seg += `, no. ${esc(m.issue)}`
    if (m.year) seg += `, ${m.year}`
    if (m.pages) seg += `, ${isRange(m.pages) ? 'pp.' : 'p.'} ${esc(pagesEn(m.pages))}`
  }
  const doi = doiUrl(m.doi)
  const head = authors ? `${esc(authors)}. ${titleSeg}` : titleSeg
  const body = seg ? `${head} ${seg}` : head
  if (doi) return finish(`${body}, ${esc(doi)}.`)
  return finish(body.endsWith('.') ? body : `${body}.`)
}

function fmtChicago(m: CitationMeta): FormattedCitation {
  const authors = chicagoAuthors(m.authors)
  const year = m.year ? String(m.year) : 'n.d.'
  const titleSeg = `"${esc(titleCase(m.title))}."`
  let seg = ''
  if (m.venue) {
    seg = `<i>${esc(m.venue)}</i>`
    if (m.volume) seg += ` ${esc(m.volume)}`
    if (m.issue) seg += ` (${esc(m.issue)})`
    if (m.pages) seg += `: ${esc(pagesCompressed(m.pages, '–'))}`
  }
  const doi = doiUrl(m.doi)
  const head = authors ? `${esc(authors)}. ${year}. ${titleSeg}` : `${titleSeg} ${year}.`
  const body = seg ? `${head} ${seg}.` : head
  return finish(doi ? `${body} ${esc(doi)}.` : body)
}

function fmtIeee(m: CitationMeta): FormattedCitation {
  const authors = ieeeAuthors(m.authors)
  const titleSeg = `"${esc(sentenceTitle(m.title))},"`
  let seg = ''
  if (m.venue) {
    seg = `<i>${esc(m.venue)}</i>`
    if (m.volume) seg += `, vol. ${esc(m.volume)}`
    if (m.issue) seg += `, no. ${esc(m.issue)}`
    if (m.pages) seg += `, ${isRange(m.pages) ? 'pp.' : 'p.'} ${esc(pagesEn(m.pages))}`
    if (m.year) seg += `, ${m.year}`
    if (m.doi) seg += `, doi: ${esc(m.doi)}`
  }
  const head = authors ? `${esc(authors)}, ${titleSeg}` : titleSeg
  return finish(seg ? `${head} ${seg}.` : `${head}.`)
}

function fmtHarvard(m: CitationMeta, accessedLabel?: string): FormattedCitation {
  const authors = harvardAuthors(m.authors)
  const year = m.year ? String(m.year) : 'n.d.'
  const titleSeg = `'${esc(sentenceTitle(m.title))}'`
  let seg = ''
  if (m.venue) {
    seg = `<i>${esc(m.venue)}</i>`
    if (m.volume) seg += `, ${esc(m.volume)}`
    if (m.issue) seg += `(${esc(m.issue)})`
    if (m.pages) seg += `, ${isRange(m.pages) ? 'pp.' : 'p.'} ${esc(pagesEn(m.pages))}`
  }
  const head = authors ? `${esc(authors)} (${year}) ${titleSeg}` : `${titleSeg} (${year})`
  let out = seg ? `${head}, ${seg}.` : `${head}.`
  const doi = doiUrl(m.doi)
  if (doi) {
    out += ` Available at: ${esc(doi)}`
    if (accessedLabel) out += ` (Accessed: ${esc(accessedLabel)})`
    out += '.'
  }
  return finish(out)
}

function fmtVancouver(m: CitationMeta): FormattedCitation {
  const authors = vancouverAuthors(m.authors)
  const title = esc(sentenceTitle(m.title))
  let out = authors ? `${esc(authors)}. ${title}.` : `${title}.`
  if (m.venue) {
    out += ` ${esc(m.venue)}.`
    let tail = ''
    if (m.year) tail += String(m.year)
    if (m.volume) tail += `${tail ? ';' : ''}${esc(m.volume)}`
    if (m.issue) tail += `(${esc(m.issue)})`
    if (m.pages) tail += `${tail ? ':' : ''}${esc(pagesCompressed(m.pages, '-'))}`
    if (tail) out += ` ${tail}.`
  }
  if (m.doi) out += ` doi:${esc(m.doi)}`
  return finish(out)
}

function bibtexEscape(s: string): string {
  return s.replace(/([&%$#_{}])/g, '\\$1').replace(/~/g, '\\textasciitilde{}').replace(/\^/g, '\\textasciicircum{}')
}

function bibtexKey(m: CitationMeta): string {
  const fam = m.authors.length ? parseName(m.authors[0]).family : 'ref'
  const famKey = fam.normalize('NFD').replace(/[^a-zA-Z]/g, '').toLowerCase() || 'ref'
  const year = m.year ? String(m.year) : 'nd'
  const word = (m.title.toLowerCase().match(/[a-z]{3,}/) || ['work'])[0]
  return `${famKey}${year}${word}`
}

function fmtBibtex(m: CitationMeta): FormattedCitation {
  const fields: [string, string][] = []
  if (m.authors.length) {
    const auth = m.authors
      .map((a) => {
        const p = parseName(a)
        return p.given.length ? `${p.family}, ${p.given.join(' ')}` : p.family
      })
      .join(' and ')
    fields.push(['author', auth])
  }
  fields.push(['title', m.title])
  if (m.venue) fields.push(['journal', m.venue])
  if (m.year) fields.push(['year', String(m.year)])
  if (m.volume) fields.push(['volume', m.volume])
  if (m.issue) fields.push(['number', m.issue])
  if (m.pages) fields.push(['pages', m.pages.replace(/(\d)\s*-\s*(\d)/, '$1--$2')])
  if (m.doi) fields.push(['doi', m.doi])
  const lines = fields.map(
    ([k, v], i) => `  ${k.padEnd(7)} = {${bibtexEscape(v)}}${i < fields.length - 1 ? ',' : ''}`,
  )
  return finish(esc(`@article{${bibtexKey(m)},\n${lines.join('\n')}\n}`), true)
}

export function formatCitation(
  meta: CitationMeta,
  format: CitationFormat,
  opts?: { accessedLabel?: string },
): FormattedCitation {
  switch (format) {
    case 'apa7':
      return fmtApa(meta)
    case 'mla9':
      return fmtMla(meta)
    case 'chicago17':
      return fmtChicago(meta)
    case 'ieee':
      return fmtIeee(meta)
    case 'harvard':
      return fmtHarvard(meta, opts?.accessedLabel)
    case 'vancouver':
      return fmtVancouver(meta)
    case 'bibtex':
      return fmtBibtex(meta)
  }
}
