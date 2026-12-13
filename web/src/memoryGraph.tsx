// Memory graph view (Settings > Memory, "Graf" tab).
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
// Rendering (13 Dec 2026 redesign): a real 3D scene drawn on a plain
// canvas — no library. Facts are labelled spheres floating on shells
// around their category hub, projected with perspective, depth-sorted,
// shaded with a moving highlight. Drag rotates the scene (with a
// little inertia), scroll / pinch zooms, a tap or click on a sphere
// opens its detail, and search dims everything that does not match
// while matched spheres glow with the user's accent colour. Layout is
// a tiny deterministic 3D force simulation run once at build time.
// At most 200 facts are drawn (the most recently updated documents
// first); the view says so in one line when it trims.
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

// Category colours stay recognisable in both themes; the user's
// accent colour is reserved for selection and search matches.
const SLOT_COLORS: Record<Slot, string> = {
  recent: '#6f9db3',
  profile: '#c96a35',
  scope: '#93a95f',
  preferences: '#c07f86',
}

const MAX_FACTS = 200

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

interface Vec { x: number; y: number; z: number }

interface GNode {
  id: string
  kind: 'hub' | 'fact'
  slot: Slot
  label: string
  fact?: Fact
  pos: Vec
  radius: number
  order: number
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
  // Hub anchors: one centre, two opposed, a triangle, or a loose
  // tetrahedron for all four categories, so the scene has real depth
  // from the first frame instead of a flat ring.
  const anchors: Vec[] = present.length === 1
    ? [{ x: 0, y: 0, z: 0 }]
    : present.length === 2
      ? [{ x: -125, y: 0, z: -35 }, { x: 125, y: 0, z: 35 }]
      : present.length === 3
        ? [
            { x: 0, y: -88, z: -45 },
            { x: -138, y: 72, z: 40 },
            { x: 138, y: 72, z: 10 },
          ]
        : [
            { x: -128, y: -72, z: -55 },
            { x: 132, y: -64, z: 45 },
            { x: -118, y: 82, z: 55 },
            { x: 124, y: 78, z: -45 },
          ]
  const hubPos = new Map<Slot, Vec>()
  present.forEach((s, i) => {
    const p = anchors[i]
    hubPos.set(s, p)
    nodes.push({ id: `hub:${s}`, kind: 'hub', slot: s, label: s, pos: { ...p }, radius: 17, order: i })
  })
  const bySlot = new Map<Slot, Fact[]>()
  for (const f of facts) {
    const arr = bySlot.get(f.slot) ?? []
    arr.push(f)
    bySlot.set(f.slot, arr)
  }
  let order = present.length
  for (const [slot, arr] of bySlot) {
    const hub = hubPos.get(slot)!
    // Fibonacci sphere shells around the hub: even coverage in 3D,
    // three shell radii so facts do not sit on one surface.
    const golden = Math.PI * (3 - Math.sqrt(5))
    arr.forEach((f, i) => {
      const n = Math.max(1, arr.length)
      const yy = n === 1 ? 0.25 : 1 - (i / (n - 1)) * 2
      const ring = Math.sqrt(Math.max(0, 1 - yy * yy))
      const theta = golden * i + slot.length
      const r = 66 + (i % 3) * 19
      const id = `fact:${f.key}`
      nodes.push({
        id, kind: 'fact', slot, label: f.text, fact: f, radius: 8.4, order: order++,
        pos: {
          x: hub.x + Math.cos(theta) * ring * r,
          y: hub.y + yy * r * 0.82,
          z: hub.z + Math.sin(theta) * ring * r,
        },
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
  // Gentle 3D force relaxation: hub springs keep facts near their
  // category, cross springs pull related facts together, pairwise
  // repulsion keeps spheres apart. Hubs stay anchored.
  const pos = new Map(nodes.map((n) => [n.id, n]))
  const factNodes = nodes.filter((n) => n.kind === 'fact')
  for (let tick = 0; tick < 70; tick++) {
    for (const e of edges) {
      const a = pos.get(e.a)!; const b = pos.get(e.b)!
      const dx = b.pos.x - a.pos.x; const dy = b.pos.y - a.pos.y; const dz = b.pos.z - a.pos.z
      const d = Math.max(20, Math.hypot(dx, dy, dz))
      const want = e.cross ? 150 : 86
      const f = ((d - want) / d) * (e.cross ? 0.008 : 0.02)
      if (a.kind === 'fact') { a.pos.x += dx * f; a.pos.y += dy * f; a.pos.z += dz * f }
      if (b.kind === 'fact') { b.pos.x -= dx * f; b.pos.y -= dy * f; b.pos.z -= dz * f }
    }
    for (let i = 0; i < factNodes.length; i++) {
      for (let j = i + 1; j < factNodes.length; j++) {
        const a = factNodes[i]; const b = factNodes[j]
        const dx = b.pos.x - a.pos.x; const dy = b.pos.y - a.pos.y; const dz = b.pos.z - a.pos.z
        const d2 = dx * dx + dy * dy + dz * dz
        if (d2 > 2304 || d2 === 0) continue
        const d = Math.sqrt(d2)
        const push = ((48 - d) / d) * 0.32
        a.pos.x -= dx * push; a.pos.y -= dy * push; a.pos.z -= dz * push
        b.pos.x += dx * push; b.pos.y += dy * push; b.pos.z += dz * push
      }
    }
    for (const n of factNodes) {
      // Soft ellipsoid bounds keep the whole scene frameable.
      n.pos.x = Math.min(268, Math.max(-268, n.pos.x))
      n.pos.y = Math.min(196, Math.max(-196, n.pos.y))
      n.pos.z = Math.min(210, Math.max(-210, n.pos.z))
    }
  }
  return { nodes, edges }
}

interface Projected {
  node: GNode
  x: number
  y: number
  depth: number
  scale: number
  r: number
}

interface Theme {
  ink: string
  muted: string
  border: string
  accent: string
  surface: string
  font: string
  dark: boolean
}

function readTheme(): Theme {
  const cs = getComputedStyle(document.documentElement)
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback
  return {
    ink: v('--ink', '#1c1816'),
    muted: v('--muted', '#6d645a'),
    border: v('--border', '#e6decc'),
    accent: v('--accent', '#b0501e'),
    surface: v('--surface-solid', '#ffffff'),
    font: v('--font-app', 'sans-serif'),
    dark: document.documentElement.dataset.theme === 'dark',
  }
}

function hexRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function rgba(hex: string, a: number): string {
  if (!hex.startsWith('#')) return hex
  const [r, g, b] = hexRgb(hex)
  return `rgba(${r},${g},${b},${a})`
}

function mix(hex: string, other: string, t: number): string {
  if (!hex.startsWith('#') || !other.startsWith('#')) return hex
  const a = hexRgb(hex); const b = hexRgb(other)
  const c = a.map((v, i) => Math.round(v + (b[i] - v) * t))
  return `rgb(${c[0]},${c[1]},${c[2]})`
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const easeOut = (t: number) => 1 - Math.pow(1 - t, 3)

export function MemoryGraph({ docs }: { docs: MemoryDocRowLike[] }) {
  const { t, locale } = useT()
  const [facts, setFacts] = useState<Fact[] | null>(null)
  const [total, setTotal] = useState(0)
  const [query, setQuery] = useState('')
  const [hidden, setHidden] = useState<Set<Slot>>(new Set())
  const [selected, setSelected] = useState<Fact | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const viewRef = useRef({ yaw: -0.55, pitch: 0.34, zoom: 1, vyaw: 0, vpitch: 0 })
  const stateRef = useRef({ query: '', hidden: new Set<Slot>(), selectedKey: '' })
  stateRef.current = { query, hidden, selectedKey: selected?.key ?? '' }
  const labelRef = useRef(t)
  labelRef.current = t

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
      setSelected(null)
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docs.map((d) => `${d.key}:${d.updated_at}:${d.entry_count}`).join('|')])

  const graph = useMemo(() => (facts ? buildGraph(facts) : null), [facts])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !graph) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let theme = readTheme()
    let raf = 0
    let last = performance.now()
    const born = performance.now()
    let visible = true
    let hoverId = ''
    let projected: Projected[] = []
    const pointers = new Map<number, { x: number; y: number }>()
    let pinchDist = 0
    let downAt = 0
    let downPos = { x: 0, y: 0 }
    let moved = 0
    let dragging = false

    const themeWatch = new MutationObserver(() => { theme = readTheme() })
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-accent', 'style', 'class'] })
    const io = new IntersectionObserver((entries) => { visible = entries[0]?.isIntersecting ?? true }, { threshold: 0.02 })
    io.observe(canvas)

    // Faint dust points on a far shell give the rotation parallax.
    const dust: Vec[] = []
    for (let i = 0; i < 90; i++) {
      const yy = 1 - (i / 89) * 2
      const ring = Math.sqrt(Math.max(0, 1 - yy * yy))
      const theta = i * 2.39996
      dust.push({ x: Math.cos(theta) * ring * 330, y: yy * 250, z: Math.sin(theta) * ring * 330 })
    }

    const rotate = (p: Vec, yaw: number, pitch: number): Vec => {
      const cy = Math.cos(yaw); const sy = Math.sin(yaw)
      const x1 = p.x * cy + p.z * sy
      const z1 = -p.x * sy + p.z * cy
      const cp = Math.cos(pitch); const sp = Math.sin(pitch)
      return { x: x1, y: p.y * cp - z1 * sp, z: p.y * sp + z1 * cp }
    }

    const draw = (now: number) => {
      raf = requestAnimationFrame(draw)
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      if (!visible || document.hidden) return
      const rect = canvas.getBoundingClientRect()
      if (rect.width < 40 || rect.height < 40) return
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const pw = Math.round(rect.width * dpr)
      const ph = Math.round(rect.height * dpr)
      if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, rect.width, rect.height)

      const view = viewRef.current
      if (!dragging && !reduced) {
        view.yaw += view.vyaw * dt
        view.pitch = clamp(view.pitch + view.vpitch * dt, -1.25, 1.25)
        const decay = Math.pow(0.06, dt)
        view.vyaw *= decay
        view.vpitch *= decay
        // A barely-there idle drift keeps the depth readable; it
        // stops the moment the user grabs the scene.
        if (Math.abs(view.vyaw) < 0.021) view.yaw += 0.02 * dt
      }

      const { query: qRaw, hidden: hiddenSlots, selectedKey } = stateRef.current
      const q = qRaw.trim().toLowerCase()
      const cx = rect.width / 2
      const cy = rect.height / 2
      const fit = Math.min(rect.width / 560, rect.height / 432) * view.zoom
      const focal = 640
      const project = (p: Vec, grow: number): Projected['x'] extends never ? never : { x: number; y: number; depth: number; scale: number } => {
        const r = rotate({ x: p.x * grow, y: p.y * grow, z: p.z * grow }, view.yaw, view.pitch)
        const scale = (focal / (focal + r.z)) * fit
        return { x: cx + r.x * scale, y: cy + r.y * scale, depth: r.z, scale }
      }
      const entrance = (order: number) => reduced ? 1 : easeOut(clamp((now - born - order * 14) / 620, 0, 1))

      // Dust shell.
      ctx.fillStyle = rgba(theme.muted.startsWith('#') ? theme.muted : '#888888', theme.dark ? 0.35 : 0.28)
      for (const d of dust) {
        const p = project(d, 1)
        const s = clamp(p.scale * 1.6, 0.5, 1.8)
        ctx.globalAlpha = clamp(0.55 - p.depth / 700, 0.08, 0.6)
        ctx.beginPath(); ctx.arc(p.x, p.y, s, 0, Math.PI * 2); ctx.fill()
      }
      ctx.globalAlpha = 1

      // Two tilted orbit rings anchor the scene in space.
      for (const [radius, tilt, alpha] of [[252, 0.5, 0.16], [292, -0.34, 0.1]] as const) {
        ctx.strokeStyle = rgba(theme.accent.startsWith('#') ? theme.accent : '#b0501e', alpha)
        ctx.lineWidth = 1
        ctx.beginPath()
        for (let i = 0; i <= 72; i++) {
          const a = (i / 72) * Math.PI * 2
          const p = project({ x: Math.cos(a) * radius, y: Math.sin(a) * radius * Math.sin(tilt), z: Math.sin(a) * radius * Math.cos(tilt) }, 1)
          if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y)
        }
        ctx.stroke()
      }

      const visibleNodes = graph.nodes.filter((n) => !hiddenSlots.has(n.slot))
      projected = visibleNodes.map((node) => {
        const grow = entrance(node.order)
        const p = project(node.pos, 0.25 + 0.75 * grow)
        return { node, x: p.x, y: p.y, depth: p.depth, scale: p.scale, r: node.radius * p.scale * (0.4 + 0.6 * grow) }
      })
      const byId = new Map(projected.map((p) => [p.node.id, p]))
      const shownIds = new Set(projected.map((p) => p.node.id))
      const edges = graph.edges.filter((e) => shownIds.has(e.a) && shownIds.has(e.b))
      canvas.dataset.nodeCount = String(projected.length)
      canvas.dataset.edgeCount = String(edges.length)

      // Links, far ones first and fainter.
      const sortedEdges = [...edges].sort((e1, e2) =>
        ((byId.get(e2.a)!.depth + byId.get(e2.b)!.depth) - (byId.get(e1.a)!.depth + byId.get(e1.b)!.depth)))
      for (const e of sortedEdges) {
        const a = byId.get(e.a)!; const b = byId.get(e.b)!
        const depthT = clamp(1 - ((a.depth + b.depth) / 2 + 230) / 460, 0.12, 1)
        const factDim = q !== '' && [a, b].some((p) => p.node.kind === 'fact' && !p.node.label.toLowerCase().includes(q))
        ctx.strokeStyle = e.cross
          ? rgba(theme.muted.startsWith('#') ? theme.muted : '#888888', 0.5 * depthT * (factDim ? 0.25 : 1))
          : rgba(SLOT_COLORS[a.node.slot], 0.42 * depthT * (factDim ? 0.25 : 1))
        ctx.lineWidth = e.cross ? 1 : 1.15
        ctx.setLineDash(e.cross ? [4, 4] : [])
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke()
      }
      ctx.setLineDash([])

      // Spheres, far to near, shaded from a fixed light so rotation
      // reads as solid balls rather than flat dots.
      const sorted = [...projected].sort((a, b) => b.depth - a.depth)
      for (const p of sorted) {
        const n = p.node
        const isSel = n.kind === 'fact' && n.fact!.key === selectedKey
        const isMatch = q !== '' && n.kind === 'fact' && n.label.toLowerCase().includes(q)
        const dim = q !== '' && n.kind === 'fact' && !isMatch
        const depthT = clamp(1 - (p.depth + 230) / 460, 0, 1)
        const alpha = (dim ? 0.16 : 0.55 + 0.45 * depthT)
        const base = SLOT_COLORS[n.slot]
        const r = Math.max(2.2, p.r * (isSel ? 1.22 : hoverId === n.id ? 1.12 : 1))
        if (isSel || isMatch) {
          ctx.save()
          ctx.shadowColor = rgba(theme.accent.startsWith('#') ? theme.accent : '#b0501e', 0.85)
          ctx.shadowBlur = 18
          ctx.strokeStyle = rgba(theme.accent.startsWith('#') ? theme.accent : '#b0501e', 0.95)
          ctx.lineWidth = 2
          ctx.beginPath(); ctx.arc(p.x, p.y, r + 4.5, 0, Math.PI * 2); ctx.stroke()
          ctx.restore()
        }
        const grad = ctx.createRadialGradient(p.x - r * 0.38, p.y - r * 0.42, r * 0.12, p.x, p.y, r * 1.05)
        grad.addColorStop(0, mix(base, '#ffffff', theme.dark ? 0.62 : 0.5))
        grad.addColorStop(0.45, base)
        grad.addColorStop(1, mix(base, '#000000', theme.dark ? 0.42 : 0.3))
        ctx.globalAlpha = alpha
        ctx.fillStyle = grad
        ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.fill()
        ctx.globalAlpha = alpha * 0.9
        ctx.strokeStyle = rgba(theme.surface.startsWith('#') ? theme.surface : '#ffffff', 0.75)
        ctx.lineWidth = n.kind === 'hub' ? 2.2 : 1.3
        ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.stroke()
        // Specular dot.
        ctx.globalAlpha = alpha * 0.85
        ctx.fillStyle = 'rgba(255,255,255,0.9)'
        ctx.beginPath(); ctx.arc(p.x - r * 0.36, p.y - r * 0.42, Math.max(1, r * 0.2), 0, Math.PI * 2); ctx.fill()
        ctx.globalAlpha = 1
        p.r = r
      }

      // Labels: hubs always, facts by priority (selected, search
      // match, hover, then nearest) with a simple collision pass so
      // narrow windows stay readable instead of stacking text.
      const maxLabels = rect.width < 420 ? 7 : rect.width < 640 ? 12 : 18
      const labelCandidates = sorted
        .filter((p) => p.node.kind === 'hub'
          || (p.node.kind === 'fact' && (p.node.fact!.key === selectedKey
            || hoverId === p.node.id
            || (q !== '' && p.node.label.toLowerCase().includes(q))
            || (q === '' && p.depth < 40))))
        .sort((a, b) => {
          const rank = (p: Projected) => p.node.kind === 'hub' ? 0
            : p.node.fact!.key === selectedKey ? 1
            : q !== '' && p.node.label.toLowerCase().includes(q) ? 2
            : hoverId === p.node.id ? 3 : 4
          return rank(a) - rank(b) || a.depth - b.depth
        })
      const placed: { x: number; y: number; w: number; h: number }[] = []
      let drawn = 0
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      for (const p of labelCandidates) {
        if (drawn >= maxLabels && p.node.kind !== 'hub') continue
        const raw = p.node.kind === 'hub' ? slotLabel(labelRef.current, p.node.slot) : p.node.label
        const maxChars = rect.width < 420 ? 20 : 30
        const text = raw.length > maxChars ? `${raw.slice(0, maxChars)}…` : raw
        const size = p.node.kind === 'hub' ? 12 : 11
        ctx.font = `${p.node.kind === 'hub' ? 700 : 600} ${size}px ${theme.font}`
        const w = ctx.measureText(text).width + 14
        const h = size + 9
        const x = clamp(p.x, w / 2 + 4, rect.width - w / 2 - 4)
        const y = p.y + p.r + h / 2 + 5
        if (y + h / 2 > rect.height - 3) continue
        if (placed.some((b) => Math.abs(b.x - x) < (b.w + w) / 2 + 3 && Math.abs(b.y - y) < (b.h + h) / 2 + 2)) continue
        placed.push({ x, y, w, h })
        drawn++
        ctx.fillStyle = rgba(theme.surface.startsWith('#') ? theme.surface : '#ffffff', theme.dark ? 0.78 : 0.86)
        ctx.strokeStyle = rgba(SLOT_COLORS[p.node.slot], 0.55)
        ctx.lineWidth = 1
        ctx.beginPath()
        if (typeof ctx.roundRect === 'function') ctx.roundRect(x - w / 2, y - h / 2, w, h, h / 2)
        else ctx.rect(x - w / 2, y - h / 2, w, h)
        ctx.fill(); ctx.stroke()
        ctx.fillStyle = theme.ink
        ctx.fillText(text, x, y + 0.5)
      }
    }
    raf = requestAnimationFrame(draw)

    const localPos = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect()
      return { x: e.clientX - rect.left, y: e.clientY - rect.top }
    }
    const pick = (pos: { x: number; y: number }): Projected | null => {
      let best: Projected | null = null
      for (const p of projected) {
        if (p.node.kind !== 'fact') continue
        const d = Math.hypot(p.x - pos.x, p.y - pos.y)
        if (d <= Math.max(13, p.r + 7) && (!best || p.depth < best.depth)) best = p
      }
      return best
    }
    const onPointerDown = (e: PointerEvent) => {
      e.preventDefault()
      canvas.setPointerCapture?.(e.pointerId)
      const pos = localPos(e)
      pointers.set(e.pointerId, pos)
      if (pointers.size === 1) {
        downAt = performance.now(); downPos = pos; moved = 0; dragging = true
        viewRef.current.vyaw = 0; viewRef.current.vpitch = 0
      } else if (pointers.size === 2) {
        const [a, b] = [...pointers.values()]
        pinchDist = Math.hypot(a.x - b.x, a.y - b.y)
        moved = 99
      }
    }
    const onPointerMove = (e: PointerEvent) => {
      const pos = localPos(e)
      const prev = pointers.get(e.pointerId)
      if (!prev) {
        if (e.pointerType === 'mouse') {
          const hit = pick(pos)
          hoverId = hit?.node.id ?? ''
          canvas.style.cursor = hit ? 'pointer' : 'grab'
        }
        return
      }
      pointers.set(e.pointerId, pos)
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()]
        const d = Math.hypot(a.x - b.x, a.y - b.y)
        if (pinchDist > 0) {
          viewRef.current.zoom = clamp(viewRef.current.zoom * (d / pinchDist), 0.5, 2.8)
        }
        pinchDist = d
        return
      }
      const dx = pos.x - prev.x
      const dy = pos.y - prev.y
      moved += Math.abs(dx) + Math.abs(dy)
      const view = viewRef.current
      view.yaw += dx * 0.0085
      view.pitch = clamp(view.pitch + dy * 0.006, -1.25, 1.25)
      view.vyaw = dx * 0.0085 * 60
      view.vpitch = dy * 0.006 * 60
      canvas.style.cursor = 'grabbing'
    }
    const endPointer = (e: PointerEvent) => {
      const wasSingle = pointers.size === 1 && pointers.has(e.pointerId)
      pointers.delete(e.pointerId)
      if (pointers.size === 0) {
        dragging = false
        canvas.style.cursor = 'grab'
        if (wasSingle && moved < 7 && performance.now() - downAt < 600) {
          const hit = pick(localPos(e))
          if (hit?.node.fact) setSelected(hit.node.fact)
        }
        if (reduced) { viewRef.current.vyaw = 0; viewRef.current.vpitch = 0 }
      }
      void downPos
    }
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      viewRef.current.zoom = clamp(viewRef.current.zoom * (e.deltaY < 0 ? 1.11 : 0.9), 0.5, 2.8)
    }
    const onKey = (e: KeyboardEvent) => {
      const view = viewRef.current
      const step = 0.14
      if (e.key === 'ArrowLeft') view.yaw -= step
      else if (e.key === 'ArrowRight') view.yaw += step
      else if (e.key === 'ArrowUp') view.pitch = clamp(view.pitch - step * 0.7, -1.25, 1.25)
      else if (e.key === 'ArrowDown') view.pitch = clamp(view.pitch + step * 0.7, -1.25, 1.25)
      else if (e.key === '+' || e.key === '=') view.zoom = clamp(view.zoom * 1.12, 0.5, 2.8)
      else if (e.key === '-') view.zoom = clamp(view.zoom * 0.89, 0.5, 2.8)
      else return
      e.preventDefault()
    }
    const preventMouse = (e: MouseEvent) => e.preventDefault()
    canvas.addEventListener('mousedown', preventMouse)
    canvas.addEventListener('pointerdown', onPointerDown)
    canvas.addEventListener('pointermove', onPointerMove)
    canvas.addEventListener('pointerup', endPointer)
    canvas.addEventListener('pointercancel', endPointer)
    canvas.addEventListener('wheel', onWheel, { passive: false })
    canvas.addEventListener('keydown', onKey)
    return () => {
      cancelAnimationFrame(raf)
      themeWatch.disconnect()
      io.disconnect()
      canvas.removeEventListener('mousedown', preventMouse)
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerup', endPointer)
      canvas.removeEventListener('pointercancel', endPointer)
      canvas.removeEventListener('wheel', onWheel)
      canvas.removeEventListener('keydown', onKey)
    }
  }, [graph])

  if (facts === null) return <p className="desc" style={{ margin: '12px 0 0' }}>{t('settings.memory.loadingGraph')}</p>
  if (facts.length === 0) {
    return <p className="desc" style={{ margin: '12px 0 0' }}>{t('settings.memory.graphEmpty')}</p>
  }

  const toggleSlot = (s: Slot) => {
    setHidden((prev) => {
      const next = new Set(prev)
      if (next.has(s)) next.delete(s); else next.add(s)
      return next
    })
  }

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
      <div className="mem-graph-stage">
        <canvas ref={canvasRef} className="mem-graph-canvas" tabIndex={0} role="img"
          aria-label={t('settings.memory.graphHint')} />
      </div>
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
