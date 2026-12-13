// Memory graph view (Settings > Memory, "Graf" tab, 28 Nov 2026).
//
// Built ONLY from the real long-term memory store: the four L3 docs
// (recent / profile / scope / preferences) fetched through the same
// endpoints the Document view uses. Facts are the docs' anchored
// bullet entries ("- text <!--m_XXX-->"); there is no per-entry
// timestamp in the store, so a fact's "recorded" date is its
// document's updated_at — the panel says exactly that, nothing is
// invented. Category hubs sit in the middle of their facts; facts in
// different categories that share a significant word (an entity or
// topic) get a cross-category link.
//
// Layout: a tiny hand-rolled force simulation (hub springs + pairwise
// repulsion + cross-link springs) run synchronously for a fixed tick
// count at build time — no new dependencies, no running animation
// loop. Pan/zoom/drag are pointer state on an SVG. At most 200 facts
// are drawn (the most recently updated documents first); the view
// says so in one line when it trims.
import { useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from './icons'
import { useT, type TFunc } from './i18n'

export interface MemoryDocRowLike {
  layer: string
  key: string
  exists: boolean
  updated_at: string | null
  entry_count: number
}

const SLOTS = ['recent', 'profile', 'scope', 'preferences'] as const
type Slot = (typeof SLOTS)[number]

const SLOT_COLORS: Record<Slot, string> = {
  recent: '#5c7d8c',
  profile: '#b0501e',
  scope: '#7d8c5c',
  preferences: '#a26769',
}

const MAX_FACTS = 200
const W = 720
const H = 430

function slotLabel(t: TFunc, slot: string): string {
  const map: Record<string, string> = {
    recent: t('settings.memory.slotRecent'),
    profile: t('settings.memory.slotProfile'),
    scope: t('settings.memory.slotScope'),
    preferences: t('settings.memory.slotPreferences'),
  }
  return map[slot] ?? slot
}

// The store's fact format is the anchored bullet the Document view
// parses ("- text <!--m_XXX-->"). Plain bullet lines without an
// anchor also occur in real docs (hand edits, imports); they are
// facts too, with a synthetic id derived from their text.
function parseEntries(content: string): { id: string; text: string }[] {
  const out: { id: string; text: string }[] = []
  const re = /^-\s+(.*?)\s*(?:\[\^\d+\]\s*)*<!--\s*(m_[A-Z0-9]+)\s*-->\s*$/gm
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) out.push({ id: m[2], text: m[1] })
  const anchored = new Set(out.map((e) => e.text))
  for (const line of content.split('\n')) {
    const plain = line.match(/^-\s+(.+)$/)
    if (!plain) continue
    const text = plain[1].replace(/<!--.*?-->/g, '').trim()
    if (text.length < 3 || anchored.has(text)) continue
    let h = 0
    for (let i = 0; i < text.length; i++) h = ((h * 31) + text.charCodeAt(i)) >>> 0
    out.push({ id: `x_${h.toString(36)}`, text })
  }
  return out
}

const STOPWORDS = new Set([
  'yang', 'dan', 'atau', 'dengan', 'untuk', 'dari', 'pada', 'adalah', 'ini', 'itu',
  'dalam', 'tidak', 'akan', 'telah', 'sudah', 'juga', 'lebih', 'saat', 'ketika',
  'the', 'and', 'with', 'for', 'from', 'that', 'this', 'are', 'was', 'were',
  'has', 'have', 'had', 'not', 'but', 'all', 'can', 'user', 'pengguna',
])

function tokensOf(text: string): Set<string> {
  const out = new Set<string>()
  for (const raw of text.toLowerCase().split(/[^a-z0-9à-ÿ]+/)) {
    if (raw.length >= 5 && !STOPWORDS.has(raw)) out.add(raw)
  }
  return out
}

interface Fact {
  key: string
  slot: Slot
  text: string
  updatedAt: string | null
}

interface GNode {
  id: string
  kind: 'hub' | 'fact'
  slot: Slot
  label: string
  fact?: Fact
  x: number
  y: number
}

interface GEdge {
  a: string
  b: string
  cross: boolean
}

function buildGraph(facts: Fact[]): { nodes: GNode[]; edges: GEdge[] } {
  const nodes: GNode[] = []
  const edges: GEdge[] = []
  const present = SLOTS.filter((s) => facts.some((f) => f.slot === s))
  const hubPos = new Map<Slot, { x: number; y: number }>()
  present.forEach((s, i) => {
    const ang = (i / Math.max(1, present.length)) * Math.PI * 2 - Math.PI / 2
    const px = W / 2 + Math.cos(ang) * 150
    const py = H / 2 + Math.sin(ang) * 95
    hubPos.set(s, { x: px, y: py })
    nodes.push({ id: `hub:${s}`, kind: 'hub', slot: s, label: s, x: px, y: py })
  })
  const bySlot = new Map<Slot, Fact[]>()
  for (const f of facts) {
    const arr = bySlot.get(f.slot) ?? []
    arr.push(f)
    bySlot.set(f.slot, arr)
  }
  for (const [slot, arr] of bySlot) {
    const hub = hubPos.get(slot)!
    arr.forEach((f, i) => {
      const ang = (i / Math.max(1, arr.length)) * Math.PI * 2
      const r = 52 + (i % 3) * 20
      const id = `fact:${f.key}`
      nodes.push({
        id, kind: 'fact', slot, label: f.text, fact: f,
        x: hub.x + Math.cos(ang) * r, y: hub.y + Math.sin(ang) * r * 0.78,
      })
      edges.push({ a: `hub:${slot}`, b: id, cross: false })
    })
  }
  // Cross-category links: a significant word shared by facts of two
  // different categories. Capped per node so the map stays readable.
  const byToken = new Map<string, Fact[]>()
  for (const f of facts) {
    for (const tok of tokensOf(f.text)) {
      const arr = byToken.get(tok) ?? []
      arr.push(f)
      byToken.set(tok, arr)
    }
  }
  const degree = new Map<string, number>()
  const seen = new Set<string>()
  for (const arr of byToken.values()) {
    if (arr.length < 2 || arr.length > 6) continue
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const a = arr[i]; const b = arr[j]
        if (a.slot === b.slot) continue
        const pair = [a.key, b.key].sort().join('|')
        if (seen.has(pair)) continue
        if ((degree.get(a.key) ?? 0) >= 3 || (degree.get(b.key) ?? 0) >= 3) continue
        seen.add(pair)
        degree.set(a.key, (degree.get(a.key) ?? 0) + 1)
        degree.set(b.key, (degree.get(b.key) ?? 0) + 1)
        edges.push({ a: `fact:${a.key}`, b: `fact:${b.key}`, cross: true })
      }
    }
  }
  // Force layout: fixed ticks, deterministic start positions above.
  const pos = new Map(nodes.map((n) => [n.id, n]))
  const crossEdges = edges.filter((e) => e.cross)
  for (let tick = 0; tick < 130; tick++) {
    for (const e of edges) {
      const a = pos.get(e.a)!; const b = pos.get(e.b)!
      const dx = b.x - a.x; const dy = b.y - a.y
      const d = Math.max(18, Math.hypot(dx, dy))
      const want = e.cross ? 120 : 74
      const f = ((d - want) / d) * (e.cross ? 0.012 : 0.03)
      if (a.kind === 'fact') { a.x += dx * f; a.y += dy * f }
      if (b.kind === 'fact') { b.x -= dx * f; b.y -= dy * f }
    }
    const factsOnly = nodes.filter((n) => n.kind === 'fact')
    for (let i = 0; i < factsOnly.length; i++) {
      for (let j = i + 1; j < factsOnly.length; j++) {
        const a = factsOnly[i]; const b = factsOnly[j]
        const dx = b.x - a.x; const dy = b.y - a.y
        const d2 = dx * dx + dy * dy
        if (d2 > 1600 || d2 === 0) continue
        const d = Math.sqrt(d2)
        const push = ((40 - d) / d) * 0.55
        a.x -= dx * push; a.y -= dy * push
        b.x += dx * push; b.y += dy * push
      }
    }
    for (const n of factsOnly) {
      n.x = Math.min(W - 16, Math.max(16, n.x))
      n.y = Math.min(H - 16, Math.max(16, n.y))
    }
  }
  void crossEdges
  return { nodes, edges }
}

export function MemoryGraph({ docs }: { docs: MemoryDocRowLike[] }) {
  const { t, locale } = useT()
  const [facts, setFacts] = useState<Fact[] | null>(null)
  const [total, setTotal] = useState(0)
  const [query, setQuery] = useState('')
  const [hidden, setHidden] = useState<Set<Slot>>(new Set())
  const [selected, setSelected] = useState<Fact | null>(null)
  const [view, setView] = useState({ x: 0, y: 0, k: 1 })
  const [positions, setPositions] = useState<Map<string, { x: number; y: number }> | null>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const dragRef = useRef<{ mode: 'pan' | 'node'; id?: string; sx: number; sy: number; ox: number; oy: number } | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const rows = docs.filter((d) => d.layer === 'L3')
      const all: Fact[] = []
      // Most recently updated documents first, so the 200-fact cap
      // keeps the freshest facts.
      const ordered = [...rows].sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? ''))
      for (const row of ordered) {
        if (!row.exists) continue
        try {
          const r = await fetch(`/api/memory/doc/L3/${row.key}`, { credentials: 'include' })
          if (!r.ok) continue
          const d = await r.json()
          const content = typeof d.content === 'string' ? d.content : ''
          for (const e of parseEntries(content)) {
            all.push({ key: `${row.key}:${e.id}`, slot: row.key as Slot, text: e.text, updatedAt: row.updated_at })
          }
        } catch { /* a doc that fails to load simply contributes nothing */ }
      }
      if (cancelled) return
      setTotal(all.length)
      setFacts(all.slice(0, MAX_FACTS))
      setPositions(null)
      setSelected(null)
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docs.map((d) => `${d.key}:${d.updated_at}:${d.entry_count}`).join('|')])

  const graph = useMemo(() => (facts ? buildGraph(facts) : null), [facts])
  useEffect(() => {
    if (graph && !positions) {
      setPositions(new Map(graph.nodes.map((n) => [n.id, { x: n.x, y: n.y }])))
    }
  }, [graph, positions])

  if (facts === null) return <p className="desc" style={{ margin: '12px 0 0' }}>{t('settings.memory.loadingGraph')}</p>
  if (facts.length === 0) {
    return <p className="desc" style={{ margin: '12px 0 0' }}>{t('settings.memory.graphEmpty')}</p>
  }

  const q = query.trim().toLowerCase()
  const matches = (f: Fact) => !q || f.text.toLowerCase().includes(q)
  const visibleFacts = facts.filter((f) => !hidden.has(f.slot))
  const nodePos = (id: string) => positions?.get(id) ?? { x: W / 2, y: H / 2 }
  const toLocal = (e: React.PointerEvent) => {
    const rect = svgRef.current!.getBoundingClientRect()
    return {
      x: ((e.clientX - rect.left) / rect.width) * W,
      y: ((e.clientY - rect.top) / rect.height) * H,
    }
  }

  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault()
    const p = toLocal(e as unknown as React.PointerEvent)
    setView((v) => {
      const k = Math.min(2.6, Math.max(0.45, v.k * (e.deltaY < 0 ? 1.12 : 0.89)))
      const wx = (p.x - v.x) / v.k
      const wy = (p.y - v.y) / v.k
      return { k, x: p.x - wx * k, y: p.y - wy * k }
    })
  }
  const startPan = (e: React.PointerEvent) => {
    const p = toLocal(e)
    dragRef.current = { mode: 'pan', sx: p.x, sy: p.y, ox: view.x, oy: view.y }
    ;(e.target as Element).setPointerCapture?.(e.pointerId)
  }
  const startNodeDrag = (e: React.PointerEvent, id: string) => {
    e.stopPropagation()
    const p = toLocal(e)
    const cur = nodePos(id)
    dragRef.current = { mode: 'node', id, sx: p.x, sy: p.y, ox: cur.x, oy: cur.y }
    ;(e.currentTarget as Element).setPointerCapture?.(e.pointerId)
  }
  const onMove = (e: React.PointerEvent) => {
    const d = dragRef.current
    if (!d) return
    const p = toLocal(e)
    if (d.mode === 'pan') {
      setView((v) => ({ ...v, x: d.ox + (p.x - d.sx), y: d.oy + (p.y - d.sy) }))
    } else if (d.id) {
      const nx = d.ox + (p.x - d.sx) / view.k
      const ny = d.oy + (p.y - d.sy) / view.k
      setPositions((prev) => {
        const next = new Map(prev)
        next.set(d.id!, { x: nx, y: ny })
        return next
      })
    }
  }
  const endDrag = () => { dragRef.current = null }

  const toggleSlot = (s: Slot) => {
    setHidden((prev) => {
      const next = new Set(prev)
      if (next.has(s)) next.delete(s); else next.add(s)
      return next
    })
  }

  const shownIds = new Set(visibleFacts.map((f) => `fact:${f.key}`))
  const edges = (graph?.edges ?? []).filter((e) =>
    (e.a.startsWith('hub:') ? shownIds.size > 0 && !hidden.has(e.a.slice(4) as Slot) && shownIds.has(e.b) : shownIds.has(e.a) && shownIds.has(e.b)))

  return (
    <div className="mem-graph">
      <div className="mem-graph-tools">
        <label className="mem-graph-search">
          <Icon name="search" size={14} />
          <input value={query} onChange={(e) => setQuery(e.target.value)}
            placeholder={t('settings.memory.graphSearch')} aria-label={t('settings.memory.graphSearch')} />
        </label>
        <div className="mem-graph-legend">
          {SLOTS.filter((s) => facts.some((f) => f.slot === s)).map((s) => (
            <button key={s} type="button" onClick={() => toggleSlot(s)}
              className={`mem-graph-chip${hidden.has(s) ? ' off' : ''}`} aria-pressed={!hidden.has(s)}>
              <span className="mem-graph-dot" style={{ background: SLOT_COLORS[s] }} />
              {slotLabel(t, s)}
            </button>
          ))}
        </div>
      </div>
      <svg ref={svgRef} className="mem-graph-svg" viewBox={`0 0 ${W} ${H}`} role="img"
        data-node-count={visibleFacts.length + SLOTS.filter((s) => facts.some((f) => f.slot === s) && !hidden.has(s)).length}
        data-edge-count={edges.length}
        onWheel={onWheel} onPointerDown={startPan} onPointerMove={onMove} onPointerUp={endDrag} onPointerLeave={endDrag}>
        <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
          {edges.map((e, i) => {
            const a = nodePos(e.a); const b = nodePos(e.b)
            return <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y}
              className={e.cross ? 'mem-graph-edge cross' : 'mem-graph-edge'} />
          })}
          {graph?.nodes.filter((n) => n.kind === 'hub' && !hidden.has(n.slot)).map((n) => {
            const p = nodePos(n.id)
            return (
              <g key={n.id} className="mem-graph-hub" transform={`translate(${p.x} ${p.y})`}>
                <circle r={17} style={{ fill: SLOT_COLORS[n.slot] }} />
                <text y={30} textAnchor="middle" className="mem-graph-hub-label">{slotLabel(t, n.slot)}</text>
              </g>
            )
          })}
          {graph?.nodes.filter((n) => n.kind === 'fact' && !hidden.has(n.slot)).map((n) => {
            const p = nodePos(n.id)
            const f = n.fact!
            const dim = q !== '' && !matches(f)
            const isSel = selected?.key === f.key
            return (
              <g key={n.id} className={`mem-graph-node${dim ? ' dim' : ''}${isSel ? ' selected' : ''}`}
                transform={`translate(${p.x} ${p.y})`}
                onPointerDown={(e) => startNodeDrag(e, n.id)}
                onClick={(e) => { e.stopPropagation(); setSelected(f) }}>
                <circle r={isSel ? 10 : 7.5} style={{ fill: SLOT_COLORS[n.slot] }} />
                <title>{f.text}</title>
                {isSel && <text y={-14} textAnchor="middle" className="mem-graph-node-label">{f.text.length > 42 ? `${f.text.slice(0, 42)}…` : f.text}</text>}
              </g>
            )
          })}
        </g>
      </svg>
      <p className="settings-help" style={{ marginTop: 6 }}>{t('settings.memory.graphHint')}</p>
      {total > MAX_FACTS && (
        <p className="settings-help">{t('settings.memory.graphTruncated', { shown: facts.length, total })}</p>
      )}
      {selected && (
        <div className="mem-graph-detail">
          <p className="mem-graph-detail-text">{selected.text}</p>
          <div className="kv-row"><span className="k">{t('settings.memory.graphCategory')}</span>
            <span className="v"><span className="mem-graph-dot" style={{ background: SLOT_COLORS[selected.slot] }} /> {slotLabel(t, selected.slot)}</span></div>
          <div className="kv-row"><span className="k">{t('settings.memory.graphRecorded')}</span>
            <span className="v">{selected.updatedAt ? new Date(selected.updatedAt).toLocaleString(locale) : '-'}</span></div>
        </div>
      )}
    </div>
  )
}
