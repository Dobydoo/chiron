import { useCallback, useEffect, useRef, useState } from 'react'
import {
  commitImport, controlReviewQuestion, createStudyPlan, createTask, deleteReviewCategory, deleteStudyPlan, deleteTask,
  downloadPracticeExport, fetchListeningAudio, fetchReadingFallback, getCasualRecommendation, getPracticeAnalytics,
  getPracticeReport, getPracticeStreak, getReportAnalysis, getReviewQueue, getStudyPlan, getVoiceStatus,
  getSanitizedQuestions, getTaskQuestions, getTaskSolution, listLibrary, listTasks, practiceCheck, prepareStudySession,
  getSessionAnalysis, practiceReview, previewImport, recordSessionResult, setReviewDisabledCategories, submitSpeaking,
  updateStudyPlan, VoiceApiError,
  type ChironTask, type ImportPayload, type ImportPreview, type PracticeAnalytics, type PracticeReport,
  type PracticeStreak, type ReportAnalysis, type ReportEntry, type ReviewQueueItem, type SpeakingResult,
  type StudyPlan, type StudyPlanInput, type StudyPlanReminders, type StudyPlanState, type StudySession,
  type StudySessionStatus, type TaskQuestion, type VoiceStatus,
} from './api'
import { Dialog, Dropdown } from './ui'
import { Icon } from './icons'
import { toast } from './notify'
import { useT, type Lang } from './i18n'
import { RichText } from './markdown'

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
const RATINGS = ['again', 'hard', 'good', 'easy'] as const
type Rating = (typeof RATINGS)[number]
type Menu = 'practice' | 'plan' | 'history' | 'session'

const requestId = (): string =>
  Array.from({ length: 24 }, () => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'[Math.floor(Math.random() * 64)]).join('')

const isMc = (q: TaskQuestion) => !!q.options && Object.keys(q.options).length >= 2

// Category is not stored per question, so derive it from the question
// type and text (IELTS-style skills first, then common school subjects).
const CATEGORY_PATTERNS: Array<[string, RegExp]> = [
  ['Reading', /\breading\b|membaca|passage|bacaan/i],
  ['Writing', /\bwriting\b|menulis|essay writing/i],
  ['Speaking', /\bspeaking\b|berbicara/i],
  ['Listening', /\blistening\b|menyimak|mendengarkan/i],
  ['Grammar', /\bgrammar\b|tata bahasa/i],
  ['Vocabulary', /\bvocabulary\b|kosakata|vocab\b/i],
  ['Mathematics', /\bmath|matematika|algebra|geometry|geometri|calculus|kalkulus/i],
  ['Science', /\bscience\b|sains|biology|biologi|chemistry|kimia|physics|fisika|photosynthesis|fotosintesis/i],
  ['History', /\bhistory\b|sejarah/i],
  ['Geography', /\bgeography\b|geografi/i],
]

function categoryOfText(questionType: string, question: string, hasOptions: boolean, sessionTitle: string): string {
  const own = `${questionType} ${question.slice(0, 240)}`
  for (const [label, re] of CATEGORY_PATTERNS) if (re.test(own)) return label
  for (const [label, re] of CATEGORY_PATTERNS) if (re.test(sessionTitle)) return label
  return hasOptions ? 'Multiple choice' : 'Essay'
}

function categoryOf(q: TaskQuestion, sessionTitle: string): string {
  return categoryOfText(q.question_type, q.question, isMc(q), sessionTitle)
}

const categoryOfItem = (item: ReviewQueueItem): string =>
  categoryOfText(item.question_type, item.question, item.has_options, item.task_title || item.topic)

// A review question belongs to the theme of the set it came from; the
// study plan bills themes, so grouping and "start this theme" follow
// the same derivation the backend reports in review_groups.
const themeOfItem = (item: ReviewQueueItem): string =>
  item.topic || item.task_title || categoryOfItem(item)

// Backend timestamps may arrive as epoch seconds or ISO strings;
// format both the same way instead of guessing one shape.
const toDate = (value: number | string | null | undefined): Date | null => {
  if (value === null || value === undefined || value === '') return null
  const d = typeof value === 'number'
    ? new Date(value < 1e12 ? value * 1000 : value)
    : new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

const fmtWhen = (value: number | string | null | undefined, lang: Lang): string => {
  const d = toDate(value)
  if (!d) return typeof value === 'string' ? value : ''
  return d.toLocaleString(lang === 'en' ? 'en-US' : 'id-ID',
    { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

const fmtDateKey = (dateKey: string, lang: Lang): string => {
  const d = new Date(`${dateKey}T00:00:00`)
  if (Number.isNaN(d.getTime())) return dateKey
  return d.toLocaleDateString(lang === 'en' ? 'en-US' : 'id-ID',
    { weekday: 'long', day: 'numeric', month: 'long' })
}

const fmtTimeOf = (value: number | string | null | undefined, lang: Lang): string => {
  const d = toDate(value)
  if (!d) return ''
  return d.toLocaleTimeString(lang === 'en' ? 'en-US' : 'id-ID',
    { hour: '2-digit', minute: '2-digit' })
}

interface ResultItem {
  q: TaskQuestion
  answer: string
  correct: boolean | null // null = essay/speaking, rated in the final review
  solution: {
    correct_answer: string; explanation: string
    transcript?: string; rubric?: string
    source?: { name?: string; title?: string; url?: string; license?: string; license_url?: string; attribution?: string }
  } | null
  recorded: boolean
  rating: Rating | null
  seconds: number
  speaking?: SpeakingResult | null
  mode?: string
}

const CASUAL_LEVELS = ['first-timer', 'newbie', 'intermediate', 'advanced', 'proficient'] as const
const fmtClock = (totalSeconds: number) => {
  const sec = Math.max(0, Math.round(totalSeconds))
  const m = Math.floor(sec / 60)
  const r = sec % 60
  return `${m}:${String(r).padStart(2, '0')}`
}

interface RunnerState {
  title: string
  questions: TaskQuestion[]
  idx: number
  phase: 'answer' | 'submitting' | 'summary'
  answers: Record<number, string>
  results: ResultItem[]
  reviewIdx: number | null
  busy: boolean
  err: string
  taskId: string | null
  practiceType: 'casual' | 'professional'
  level: string | null
  goalText: string
  timeLimitMinutes: number | null
  standardBasis: string
  startedAt: number
  timedOut: boolean
  sessionId: string
  modes: Record<number, string>
  speakingDrafts: Record<number, SpeakingDraft>
}

const freshRunner = (title: string, questions: TaskQuestion[], task?: ChironTask): RunnerState => ({
  title, questions, idx: 0, phase: 'answer', answers: {}, results: [],
  reviewIdx: null, busy: false, err: '',
  taskId: task?.id ?? null,
  practiceType: task?.practice_type ?? 'casual',
  level: task?.level ?? null,
  goalText: task?.goal_text ?? '',
  timeLimitMinutes: task?.time_limit_minutes ?? null,
  standardBasis: task?.standard_basis ?? '',
  startedAt: Date.now(),
  timedOut: false,
  sessionId: requestId(),
  modes: {},
  speakingDrafts: {},
})

export function TasksApp() {
  const { t, lang } = useT()
  const [menu, setMenu] = useState<Menu>('practice')
  const [tasks, setTasks] = useState<ChironTask[]>([])
  const [queue, setQueue] = useState<ReviewQueueItem[]>([])
  const [hiddenQueue, setHiddenQueue] = useState<ReviewQueueItem[]>([])
  const [disabledCats, setDisabledCats] = useState<string[]>([])
  const [analytics, setAnalytics] = useState<PracticeAnalytics | null>(null)
  const [planState, setPlanState] = useState<StudyPlanState | null>(null)
  const [startingSessionId, setStartingSessionId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [showForm, setShowForm] = useState(false)
  const [showImport, setShowImport] = useState(false)
  const [streak, setStreak] = useState<PracticeStreak | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<ChironTask | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [runner, setRunner] = useState<RunnerState | null>(null)
  const pollRef = useRef<number | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [ts, q, an, ps, st] = await Promise.all([
        listTasks(),
        getReviewQueue(TZ).catch(() => ({ items: [], hidden: [], disabled_categories: [] })),
        getPracticeAnalytics(TZ, 30).catch(() => null),
        getStudyPlan(TZ).catch(() => null),
        getPracticeStreak(TZ).catch(() => null),
      ])
      if (st) setStreak(st)
      setTasks(ts)
      setQueue(q.items)
      setHiddenQueue(q.hidden)
      setDisabledCats(q.disabled_categories)
      setAnalytics(an)
      if (ps) setPlanState(ps)
      setErr('')
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('tasks.loadFail'))
    } finally { setLoading(false) }
  }, [t])

  useEffect(() => { void refresh() }, [refresh])

  // Poll while any task is still generating its questions.
  useEffect(() => {
    const anyGen = tasks.some((x) => x.gen_status === 'generating')
      || (planState?.sessions.some((x) => x.task_status === 'generating') ?? false)
    if (!anyGen) { if (pollRef.current) window.clearInterval(pollRef.current); pollRef.current = null; return }
    if (pollRef.current) return
    pollRef.current = window.setInterval(() => { void refresh() }, 4000)
    return () => { if (pollRef.current) window.clearInterval(pollRef.current); pollRef.current = null }
  }, [tasks, planState, refresh])

  const startTask = async (task: ChironTask) => {
    try {
      const qs = await getTaskQuestions(task.id)
      if (qs.length) { setRunner(freshRunner(task.title, qs, task)); setMenu('session') }
    } catch (ex) { setErr(ex instanceof Error ? ex.message : t('tasks.loadFail')) }
  }

  // Category on/off is a learner preference: questions in a disabled
  // category leave the session and every count until turned back on.
  const activeQueue = queue.filter((item) => !disabledCats.includes(categoryOfItem(item)))
  const categoryHidden = queue.filter((item) => disabledCats.includes(categoryOfItem(item)))
  const hiddenCount = categoryHidden.length + hiddenQueue.length

  // Due counts follow the study plan: only themes scheduled today are
  // billed, the rest wait. Without a plan state (backend unreachable)
  // fall back to the whole active queue, the pre-plan behaviour.
  const dueTodayCount = planState?.due_today_count ?? activeQueue.length
  const dueWaitingCount = planState?.due_waiting_count ?? 0
  const today = new Date()
  const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  const readySessions = (planState?.sessions ?? []).filter(
    (x) => x.status === 'ready' || x.status === 'shifted'
      || (x.status === 'upcoming' && x.scheduled_date === todayKey))
  const todayThemes = (planState?.review_groups ?? [])
    .filter((g) => g.scheduled_today && g.due_count > 0).map((g) => g.theme)
  const badgeCount = dueTodayCount + readySessions.length

  const startReview = async (themes?: string[]) => {
    try {
      let items = activeQueue
      if (themes && themes.length > 0) {
        const picked = activeQueue.filter(
          (q) => themes.includes(themeOfItem(q)) || themes.includes(categoryOfItem(q)))
        if (picked.length > 0) items = picked
      }
      const qs = await getSanitizedQuestions(items.map((q) => q.entry_id))
      if (qs.length) { setRunner(freshRunner(t('tasks.runnerReview'), qs)); setMenu('session') }
    } catch (ex) { setErr(ex instanceof Error ? ex.message : t('tasks.loadFail')) }
  }

  // Start a planned session: prepare its task when it does not exist
  // yet (or when doing a finished session again), wait out question
  // generation by polling the task list like the home page does, then
  // open the Runner on that task.
  const startSession = async (session: StudySession) => {
    if (startingSessionId) return
    setStartingSessionId(session.id)
    setErr('')
    try {
      let taskId = session.task_id
      if (!taskId || session.status === 'done_early' || session.status === 'done') {
        const prep = await prepareStudySession(session.id)
        taskId = prep.task_id
      }
      if (!taskId) throw new Error(t('tasks.loadFail'))
      for (let attempt = 0; attempt < 50; attempt++) {
        const ts = await listTasks()
        setTasks(ts)
        const task = ts.find((x) => x.id === taskId)
        if (task && task.gen_status === 'ready') {
          const qs = await getTaskQuestions(task.id)
          if (qs.length) {
            setRunner(freshRunner(task.title || session.theme, qs, task))
            setMenu('session')
          }
          break
        }
        if (task && task.gen_status === 'failed') { setErr(t('tasks.failed')); break }
        if (attempt === 0) toast({ kind: 'info', body: t('tasks.generating') })
        if (attempt === 49) { toast({ kind: 'info', body: t('tasks.generating') }); break }
        await new Promise((resolve) => window.setTimeout(resolve, 3000))
      }
      void refresh()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('tasks.loadFail'))
    } finally { setStartingSessionId(null) }
  }

  const doDelete = async () => {
    if (!confirmDelete) return
    setDeleting(true)
    try {
      await deleteTask(confirmDelete.id)
      setConfirmDelete(null)
      await refresh()
      toast({ kind: 'success', body: t('tasks.deletedToast') })
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('tasks.loadFail'))
      setConfirmDelete(null)
    } finally { setDeleting(false) }
  }

  const fmtDue = (d: string) => {
    const dt = new Date(`${d}T00:00:00`)
    return dt.toLocaleDateString(lang === 'en' ? 'en-US' : 'id-ID', { day: 'numeric', month: 'long', year: 'numeric' })
  }

  const railItems: Array<{ key: Menu; icon: string; label: string; badge?: number }> = [
    { key: 'practice', icon: 'list-checks', label: t('tasks.menuPractice') },
    { key: 'plan', icon: 'calendar', label: t('tasks.menuPlan'), badge: badgeCount || undefined },
    { key: 'history', icon: 'bar-chart-3', label: t('tasks.menuHistory') },
    ...(runner ? [{ key: 'session' as Menu, icon: 'play', label: t('tasks.menuSession') }] : []),
  ]

  return (
    <div className="tasks-root">
      <div className="tasks-layout">
        <aside className="tasks-rail" aria-label={t('app.tasks')}>
          <div className="tasks-rail-head">{t('app.tasks')}</div>
          {railItems.map((item) => (
            <button key={item.key} type="button"
              className={`tasks-rail-row${menu === item.key ? ' active' : ''}`}
              onClick={() => setMenu(item.key)}>
              <Icon name={item.icon} size={16} />
              <span className="tasks-rail-label">{item.label}</span>
              {item.badge !== undefined && <span className="tasks-rail-badge">{item.badge}</span>}
            </button>
          ))}
          <button type="button" className="btn-primary small tasks-rail-new" onClick={() => setShowForm(true)}>
            <Icon name="plus" size={15} />
            <span className="tasks-rail-label">{t('tasks.new')}</span>
          </button>
        </aside>

        <div className="tasks-main" key={menu}>
          {menu === 'session' && runner ? (
            <Runner runner={runner} setRunner={setRunner}
              onExit={() => { setRunner(null); setMenu('practice'); void refresh() }} />
          ) : menu === 'plan' ? (
            <StudyPlanPage
              planState={planState}
              queue={queue} hiddenQueue={hiddenQueue} disabledCats={disabledCats}
              activeQueue={activeQueue} categoryHidden={categoryHidden}
              err={err} lang={lang}
              startingSessionId={startingSessionId}
              onStartReview={(themes) => void startReview(themes)}
              onStartSession={(session) => void startSession(session)}
              onChanged={() => void refresh()}
              onPlanState={setPlanState}
            />
          ) : menu === 'history' ? (
            <ReportPage tasks={tasks} queue={activeQueue} analytics={analytics} lang={lang}
              disabledCats={disabledCats} dueTodayCount={planState ? dueTodayCount : undefined}
              onReview={() => setMenu('plan')} onNewTask={() => setShowForm(true)}
              onStartTask={(task) => void startTask(task)} />
          ) : (
            <div className="tasks-scroll tasks-home">
              <div className="tasks-head tasks-home-head">
                <div>
                  <h2 className="tasks-title">{t('tasks.menuPractice')}</h2>
                  <p className="tasks-muted tasks-home-sub">{t('tasks.homeSub')}</p>
                </div>
                <div className="tasks-head-actions">
                  <button className="btn-ghost small" onClick={() => setShowImport(true)}>
                    <Icon name="upload" size={15} />
                    {t('tasks.import.open')}
                  </button>
                  <button className="btn-primary small tasks-new-btn" onClick={() => setShowForm(true)}>
                    <Icon name="plus" size={15} />
                    {t('tasks.new')}
                  </button>
                </div>
              </div>
              {err && <p className="err">{err}</p>}
              <StreakCard streak={streak} />

              <div className="tasks-stats">
                <button type="button" className="tasks-stat" onClick={() => setMenu('plan')}>
                  <span className="tasks-stat-num">{dueTodayCount}</span>
                  <span className="tasks-stat-label">{t('tasks.statDue')}</span>
                </button>
                <div className="tasks-stat">
                  <span className="tasks-stat-num">{tasks.length}</span>
                  <span className="tasks-stat-label">{t('tasks.statSets')}</span>
                </div>
                <div className="tasks-stat">
                  <span className="tasks-stat-num">{analytics?.totals.questions ?? 0}</span>
                  <span className="tasks-stat-label">{t('tasks.statBank')}</span>
                </div>
                <button type="button" className="tasks-stat" onClick={() => setMenu('history')}>
                  <span className="tasks-stat-num">{analytics?.totals.reviews ?? 0}</span>
                  <span className="tasks-stat-label">{t('tasks.statReviews')}</span>
                </button>
              </div>

              {badgeCount > 0 ? (
                <div className="tasks-review-card tasks-review-hero">
                  <div className="tasks-review-count" aria-hidden="true">{badgeCount}</div>
                  <div className="tasks-review-text">
                    <div className="tasks-review-title">{t('tasks.reviewCardTitle')}</div>
                    {dueTodayCount > 0 && (
                      <div className="tasks-review-body">
                        {t('tasks.plan.bannerToday', {
                          themes: todayThemes.length ? todayThemes.join(', ') : t('tasks.plan.allThemes'),
                          count: dueTodayCount,
                        })}
                      </div>
                    )}
                    {readySessions.length > 0 && (
                      <div className="tasks-review-body">
                        {t('tasks.plan.bannerSessions', {
                          count: readySessions.length,
                          themes: [...new Set(readySessions.map((x) => x.theme))].join(', '),
                        })}
                      </div>
                    )}
                    {dueWaitingCount > 0 && (
                      <div className="tasks-review-body">
                        {t('tasks.plan.bannerWaiting', { count: dueWaitingCount })}
                      </div>
                    )}
                    {hiddenCount > 0 && (
                      <div className="tasks-review-body">{t('tasks.reviewHiddenNote', { count: hiddenCount })}</div>
                    )}
                  </div>
                  <div className="tasks-plan-banner-actions">
                    {dueTodayCount > 0 ? (
                      <button className="btn-primary small"
                        onClick={() => void startReview(todayThemes.length ? todayThemes : undefined)}>
                        {t('tasks.plan.startToday')}
                      </button>
                    ) : (
                      <button className="btn-primary small" onClick={() => setMenu('plan')}>
                        {t('tasks.plan.viewPlan')}
                      </button>
                    )}
                    <button className="btn-ghost small" onClick={() => setMenu('plan')}>
                      {t('tasks.menuPlan')}
                    </button>
                  </div>
                </div>
              ) : dueWaitingCount > 0 && !loading ? (
                <div className="tasks-review-card tasks-review-clear">
                  <span className="tasks-review-clear-icon"><Icon name="calendar" size={18} /></span>
                  <div className="tasks-review-text">
                    <div className="tasks-review-title">{t('tasks.reviewClearTitle')}</div>
                    <div className="tasks-review-body">
                      {t('tasks.plan.bannerWaitingOnly', { count: dueWaitingCount })}
                    </div>
                    {hiddenCount > 0 && (
                      <div className="tasks-review-body">{t('tasks.reviewHiddenNote', { count: hiddenCount })}</div>
                    )}
                  </div>
                  <button className="btn-ghost small" onClick={() => setMenu('plan')}>
                    {t('tasks.plan.viewPlan')}
                  </button>
                </div>
              ) : !loading && (
                <div className="tasks-review-card tasks-review-clear">
                  <span className="tasks-review-clear-icon"><Icon name="check" size={18} /></span>
                  <div className="tasks-review-text">
                    <div className="tasks-review-title">{t('tasks.reviewClearTitle')}</div>
                    <div className="tasks-review-body">
                      {hiddenCount > 0
                        ? t('tasks.reviewHiddenNote', { count: hiddenCount })
                        : t('tasks.reviewClearBody')}
                    </div>
                  </div>
                </div>
              )}

              <h3 className="tasks-section-h">{t('tasks.yourSets')}</h3>
              {loading ? <p className="tasks-muted">{t('tasks.loading')}</p>
                : tasks.length === 0 ? (
                  <div className="tasks-empty">
                    <span className="tasks-empty-icon"><Icon name="list-checks" size={26} /></span>
                    <p className="tasks-muted">{t('tasks.empty')}</p>
                    <button className="btn-primary small" onClick={() => setShowForm(true)}>
                      <Icon name="plus" size={15} />{t('tasks.new')}
                    </button>
                  </div>
                ) : (
                    <div className="tasks-list">
                      {tasks.map((task, i) => {
                        const total = task.total_questions || task.count
                        const pct = total > 0 ? Math.round((100 * task.answered) / total) : 0
                        const ready = task.gen_status === 'ready'
                        return (
                        <div key={task.id} className={`tasks-card tasks-task-card${ready ? ' clickable' : ''}`}
                          style={{ animationDelay: `${Math.min(i, 8) * 45}ms` }}
                          onClick={ready ? () => void startTask(task) : undefined}
                          role={ready ? 'button' : undefined} tabIndex={ready ? 0 : undefined}
                          onKeyDown={ready ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void startTask(task) } } : undefined}>
                          <div className="tasks-card-head">
                            <div className="tasks-card-title">{task.title}</div>
                            {task.gen_status === 'generating' ? (
                              <span className="tasks-gen"><span className="tasks-spinner" />{t('tasks.generating')}</span>
                            ) : task.status === 'done' ? (
                              <span className="tasks-done-chip"><Icon name="check" size={14} />{t('tasks.done')}</span>
                            ) : task.answered > 0 ? (
                              <span className="tasks-status-chip">{t('tasks.inProgress')}</span>
                            ) : null}
                            <button className="btn-ghost small tasks-icon-btn" title={t('tasks.delete')} aria-label={t('tasks.delete')}
                              onClick={(e) => { e.stopPropagation(); setConfirmDelete(task) }}>
                              <Icon name="trash-2" size={15} />
                            </button>
                          </div>
                          <div className="tasks-card-body">
                            <span className="tasks-meta-chip">
                              {task.document_title
                                ? t('tasks.fromDoc', { title: task.document_title })
                                : t('tasks.fromTopic', { topic: task.topic })}
                            </span>
                            {task.practice_type === 'professional' ? (
                              <span className="tasks-meta-chip tasks-kind-pro">{t('tasks.chipPro', { minutes: task.time_limit_minutes ?? 0 })}</span>
                            ) : (
                              <span className="tasks-meta-chip tasks-kind-casual">{t('tasks.chipCasual', { level: task.level ?? 'casual' })}</span>
                            )}
                            {task.practice_type === 'professional' && (task.goal_text || task.goal_type) && (
                              <span className="tasks-meta-chip">{t('tasks.chipGoal', { goal: task.goal_text || task.goal_type || '' })}</span>
                            )}
                            {(task.skills ?? []).includes('listening') && (
                              <span className="tasks-meta-chip"><Icon name="headphones" size={12} />{t('tasks.skillListening')}</span>
                            )}
                            {(task.skills ?? []).includes('speaking') && (
                              <span className="tasks-meta-chip"><Icon name="mic" size={12} />{t('tasks.skillSpeaking')}</span>
                            )}
                            {task.due_date && <span className="tasks-meta-chip">{t('tasks.due', { date: fmtDue(task.due_date) })}</span>}
                            {task.score !== null && <span className="tasks-meta-chip tasks-score-chip">{t('tasks.score', { score: task.score })}</span>}
                          </div>
                          {task.practice_type === 'professional' && task.standard_basis && (
                            <div className="tasks-standard-basis">{t('tasks.standardBasis', { basis: task.standard_basis })}</div>
                          )}
                          {task.gen_status === 'failed' && <div className="tasks-failed">{t('tasks.failed')}</div>}
                          {task.gen_status === 'ready' && task.error && (
                            <div className="tasks-voice-note-card">{task.error}</div>
                          )}
                          <div className="tasks-card-foot">
                            <div className="tasks-foot-progress">
                              <div className="tasks-bar">
                                <div className="tasks-bar-fill" style={{ width: `${pct}%` }} />
                              </div>
                              <span className="tasks-card-sub">
                                {t('tasks.progress', { answered: task.answered, total })}
                              </span>
                            </div>
                            {ready && (
                              <button className={task.status === 'done' ? 'btn-ghost small' : 'btn-primary small'}
                                onClick={(e) => { e.stopPropagation(); void startTask(task) }}>
                                {task.status === 'done' ? t('tasks.reviewAgain')
                                  : task.answered > 0 ? t('tasks.continue') : t('tasks.start')}
                              </button>
                            )}
                          </div>
                        </div>
                        )
                      })}
                    </div>
                  )}

              {analytics && analytics.totals.reviews > 0 && (
                <div className="tasks-history-teaser">
                  <div className="tasks-history-teaser-head">
                    <div>
                      <h3 className="tasks-section-h tasks-section-h-inline">{t('tasks.historyTitle')}</h3>
                      <p className="tasks-muted tasks-history-teaser-sub">
                        {t('tasks.historyTotals', { questions: analytics.totals.questions, reviews: analytics.totals.reviews, mistakes: analytics.totals.mistakes })}
                      </p>
                    </div>
                    <button type="button" className="btn-ghost small" onClick={() => setMenu('history')}>
                      {t('tasks.viewHistory')}
                    </button>
                  </div>
                  <DailyBars daily={analytics.daily.slice(-14)} lang={lang} compact />
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {showImport && (
        <ImportDialog
          lang={lang}
          onClose={() => setShowImport(false)}
          onImported={() => { setShowImport(false); void refresh() }}
        />
      )}

      {showForm && (
        <CreateTaskForm
          lang={lang}
          onClose={() => setShowForm(false)}
          onCreated={() => { setShowForm(false); void refresh() }}
        />
      )}

      {confirmDelete && (
        <Dialog title={t('tasks.deleteTitle')} danger confirmLabel={t('common.delete')} busy={deleting}
          onCancel={() => setConfirmDelete(null)} onConfirm={() => void doDelete()}>
          {t('tasks.deleteBodyA')}<b>{confirmDelete.title}</b>{t('tasks.deleteBodyB')}
        </Dialog>
      )}
    </div>
  )
}

// ── Study Plan page ──────────────────────────────────────────────────
// Replaces the old Review page. The learner sets a free schedule per
// theme here (or agrees one with the agent in chat, which lands in the
// same list); review questions are billed on their theme's scheduled
// days and wait otherwise. All the old review controls (category
// switches and deletion, snooze, exclude, hidden list) live below the
// plan so nothing was lost in the move.

const WEEKDAY_KEYS = [
  'tasks.plan.day.0', 'tasks.plan.day.1', 'tasks.plan.day.2', 'tasks.plan.day.3',
  'tasks.plan.day.4', 'tasks.plan.day.5', 'tasks.plan.day.6',
] as const
const WEEKDAY_SHORT_KEYS = [
  'tasks.plan.dayShort.0', 'tasks.plan.dayShort.1', 'tasks.plan.dayShort.2', 'tasks.plan.dayShort.3',
  'tasks.plan.dayShort.4', 'tasks.plan.dayShort.5', 'tasks.plan.dayShort.6',
] as const
const SESSION_STATUS_KEYS: Record<StudySessionStatus, string> = {
  upcoming: 'tasks.plan.status.upcoming',
  ready: 'tasks.plan.status.ready',
  done_early: 'tasks.plan.status.done_early',
  done: 'tasks.plan.status.done',
  shifted: 'tasks.plan.status.shifted',
  expired: 'tasks.plan.status.expired',
  expired_done: 'tasks.plan.status.expired_done',
}

const planToInput = (p: StudyPlan): StudyPlanInput => ({
  theme: p.theme,
  skills: [...(p.skills ?? [])],
  practice_type: p.practice_type,
  level: p.level,
  goal_type: p.goal_type,
  goal_text: p.goal_text,
  weekdays: [...p.weekdays].sort((a, b) => a - b),
  time: p.time,
  timezone: p.timezone || TZ,
  count: p.count,
  count_source: p.count_source === 'agent' || p.count === null ? 'agent' : 'user',
  reminders: { ...p.reminders },
  active: p.active,
})

function PlanSwitch({ on, label, disabled, onClick }: {
  on: boolean; label: string; disabled?: boolean; onClick: () => void
}) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label}
      disabled={disabled} className={`tasks-switch${on ? ' on' : ''}`} onClick={onClick}>
      <span className="tasks-switch-thumb" />
    </button>
  )
}

function StudyPlanPage({ planState, queue, hiddenQueue, disabledCats, activeQueue, categoryHidden, err, lang, startingSessionId, onStartReview, onStartSession, onChanged, onPlanState }: {
  planState: StudyPlanState | null
  queue: ReviewQueueItem[]
  hiddenQueue: ReviewQueueItem[]
  disabledCats: string[]
  activeQueue: ReviewQueueItem[]
  categoryHidden: ReviewQueueItem[]
  err: string
  lang: Lang
  startingSessionId: string | null
  onStartReview: (themes?: string[]) => void
  onStartSession: (session: StudySession) => void
  onChanged: () => void
  onPlanState: (state: StudyPlanState) => void
}) {
  const { t } = useT()
  const [filter, setFilter] = useState<string>('all')
  const [busy, setBusy] = useState(false)
  const [localErr, setLocalErr] = useState('')
  const [excludeItem, setExcludeItem] = useState<ReviewQueueItem | null>(null)
  const [deleteCat, setDeleteCat] = useState<string | null>(null)
  const [formPlan, setFormPlan] = useState<StudyPlan | 'new' | null>(null)
  const [deletePlan, setDeletePlan] = useState<StudyPlan | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)

  const plans = planState?.plans ?? []
  const weekly = planState?.weekly
  const dueToday = planState?.due_today_count ?? activeQueue.length
  const dueWaiting = planState?.due_waiting_count ?? 0
  const reviewGroups = planState?.review_groups ?? []
  const todayThemes = reviewGroups.filter((g) => g.scheduled_today && g.due_count > 0).map((g) => g.theme)

  const allItems = [...queue, ...hiddenQueue]
  const categories = [...new Set(allItems.map(categoryOfItem))].sort()
  const dueByCategory = (cat: string) => queue.filter((i) => categoryOfItem(i) === cat).length
  const hiddenTotal = categoryHidden.length + hiddenQueue.length
  const visible = activeQueue.filter((i) => filter === 'all' || categoryOfItem(i) === filter)
  const groupInfo = new Map(reviewGroups.map((g) => [g.theme, g]))
  const themeNames = [...new Set([...reviewGroups.map((g) => g.theme), ...visible.map(themeOfItem)])]
  const themeGroups = themeNames
    .map((theme) => ({
      theme,
      info: groupInfo.get(theme),
      items: visible.filter((i) => themeOfItem(i) === theme),
    }))
    .filter((g) => g.items.length > 0)

  const statusRank: Record<StudySessionStatus, number> = {
    ready: 0, shifted: 1, upcoming: 2, done_early: 3, done: 4, expired_done: 5, expired: 6,
  }
  const sessionsSorted = [...(planState?.sessions ?? [])].sort((a, b) =>
    statusRank[a.status] - statusRank[b.status]
    || a.scheduled_date.localeCompare(b.scheduled_date)
    || String(a.scheduled_at).localeCompare(String(b.scheduled_at)))
  const shownSessions = sessionsSorted.slice(0, 24)
  const sessionsByTheme = new Map<string, StudySession[]>()
  for (const s of shownSessions) {
    const list = sessionsByTheme.get(s.theme) ?? []
    list.push(s)
    sessionsByTheme.set(s.theme, list)
  }

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setLocalErr('')
    try { await fn(); onChanged() } catch { setLocalErr(t('tasks.reviewControlFail')) }
    finally { setBusy(false) }
  }

  const toggleCategory = (cat: string) => {
    const next = disabledCats.includes(cat)
      ? disabledCats.filter((c) => c !== cat)
      : [...disabledCats, cat]
    void run(() => setReviewDisabledCategories(next))
  }

  const togglePlanActive = async (plan: StudyPlan) => {
    setTogglingId(plan.id); setLocalErr('')
    try {
      const state = await updateStudyPlan(plan.id, { ...planToInput(plan), active: !plan.active })
      onPlanState(state)
      onChanged()
    } catch { setLocalErr(t('tasks.plan.saveFail')) }
    finally { setTogglingId(null) }
  }

  const doDeletePlan = async () => {
    if (!deletePlan) return
    setBusy(true); setLocalErr('')
    try {
      const state = await deleteStudyPlan(deletePlan.id)
      setDeletePlan(null)
      onPlanState(state)
      onChanged()
      toast({ kind: 'success', body: t('tasks.plan.deletedToast') })
    } catch { setLocalErr(t('tasks.plan.saveFail')); setDeletePlan(null) }
    finally { setBusy(false) }
  }

  const fmtDate = (ts: number) =>
    new Date(ts * 1000).toLocaleDateString(lang === 'en' ? 'en-US' : 'id-ID',
      { day: 'numeric', month: 'short', year: 'numeric' })

  const dueLabel = (item: ReviewQueueItem) => {
    if (item.due_at === null) return t('tasks.reviewDueToday')
    const days = Math.floor((Date.now() / 1000 - item.due_at) / 86400)
    return days <= 0 ? t('tasks.reviewDueToday') : t('tasks.reviewDueDaysAgo', { days })
  }

  const meta = (item: ReviewQueueItem) => (
    <div className="tasks-card-sub tasks-queue-meta">
      <span className="tasks-meta-chip">{categoryOfItem(item)}</span>
      {(item.topic || item.task_title) && <span>{item.topic || item.task_title}</span>}
      <span>{dueLabel(item)}</span>
      <span>
        {item.review_count > 0
          ? t('tasks.reviewHistory', { correct: item.correct, wrong: item.wrong, reviews: item.review_count })
          : t('tasks.reviewNever')}
      </span>
      {item.is_mistake && <span>{t('tasks.reviewMistake')}</span>}
    </div>
  )

  const itemCard = (item: ReviewQueueItem, actions: React.ReactNode, reason?: string) => (
    <div key={item.entry_id} className="tasks-card tasks-queue-card">
      <div className="tasks-card-main">
        <RichText className="tasks-card-title tasks-queue-q" text={item.question} />
        {meta(item)}
        {reason && <div className="tasks-card-sub tasks-queue-reason">{reason}</div>}
      </div>
      <div className="tasks-queue-actions">{actions}</div>
    </div>
  )

  const reminderChips = (plan: StudyPlan) => {
    const on = [
      plan.reminders.in_app ? t('tasks.plan.reminderInApp') : null,
      plan.reminders.calendar ? t('tasks.plan.reminderCalendar') : null,
      plan.reminders.email ? t('tasks.plan.reminderEmail') : null,
    ].filter(Boolean) as string[]
    return `${t('tasks.plan.reminders')}: ${on.length ? on.join(', ') : t('tasks.plan.noneOn')}`
  }

  const sessionNote = (s: StudySession): string => {
    switch (s.status) {
      case 'done_early': return t('tasks.plan.doneEarlyNote')
      case 'done': return t('tasks.plan.doneNote')
      case 'shifted': return s.misses > 0
        ? t('tasks.plan.shiftedNote', { misses: s.misses })
        : t('tasks.plan.readyNote')
      case 'expired': return t('tasks.plan.expiredNote')
      case 'expired_done': return t('tasks.plan.expiredDoneNote')
      case 'ready': return t('tasks.plan.readyNote')
      default: return t('tasks.plan.upcomingNote')
    }
  }

  const sessionButton = (s: StudySession) => {
    if (s.status === 'expired' || s.status === 'expired_done') return null
    const starting = startingSessionId === s.id
    const generating = s.task_status === 'generating'
    const label = starting || generating
      ? t('tasks.plan.preparing')
      : s.status === 'upcoming'
        ? t('tasks.plan.doEarly')
        : s.status === 'done_early' || s.status === 'done'
          ? t('tasks.plan.doAgain')
          : t('tasks.plan.doNow')
    return (
      <button type="button"
        className={s.status === 'ready' || s.status === 'shifted' ? 'btn-primary small' : 'btn-ghost small'}
        disabled={!s.can_start || starting || startingSessionId !== null}
        onClick={() => onStartSession(s)}>
        {(starting || generating) && <span className="tasks-spinner" />}
        {label}
      </button>
    )
  }

  return (
    <div className="tasks-scroll tasks-plan">
      <div className="tasks-head tasks-home-head">
        <div>
          <h2 className="tasks-title">{t('tasks.menuPlan')}</h2>
          <p className="tasks-muted tasks-home-sub">{t('tasks.plan.sub')}</p>
        </div>
      </div>
      {(err || localErr) && <p className="err">{localErr || err}</p>}
      {!planState && <p className="err">{t('tasks.plan.loadFail')}</p>}

      <section className="tasks-plan-info" style={{ animationDelay: '0ms' }}>
        <span className="tasks-plan-info-icon"><Icon name="calendar" size={18} /></span>
        <ul className="tasks-plan-info-list">
          {(['schedule', 'weekly', 'early', 'missed', 'done'] as const).map((k) => (
            <li key={k} dangerouslySetInnerHTML={{ __html: t(`tasks.plan.info.${k}`) }} />
          ))}
        </ul>
      </section>

      <section className="tasks-report-card tasks-plan-weekly" style={{ animationDelay: '50ms' }}>
        <div className="tasks-report-card-head">
          <h3 className="tasks-section-h tasks-section-h-inline">{t('tasks.plan.weeklyTitle')}</h3>
          {weekly && weekly.themes_total > 0 && (
            <span className="tasks-plan-weekly-count">
              {t('tasks.plan.weeklyCovered', { covered: weekly.themes_covered, total: weekly.themes_total })}
            </span>
          )}
        </div>
        {weekly && weekly.themes_total > 0 ? (
          <>
            <div className="tasks-bar tasks-plan-weekly-bar">
              <div className="tasks-bar-fill"
                style={{ width: `${Math.min(100, Math.round((100 * weekly.themes_covered) / weekly.themes_total))}%` }} />
            </div>
            <p className="tasks-muted tasks-plan-weekly-body">
              {weekly.missing_themes.length > 0
                ? t('tasks.plan.weeklyMissing', { themes: weekly.missing_themes.join(', ') })
                : t('tasks.plan.weeklyAllCovered')}
            </p>
            {weekly.recommendation && (
              <p className="tasks-muted tasks-plan-weekly-body">{weekly.recommendation}</p>
            )}
            {weekly.missing_themes.length > 0 && (
              <div className="tasks-card-body tasks-plan-missing-chips">
                {weekly.missing_themes.map((theme) => (
                  <span key={theme} className="tasks-meta-chip tasks-plan-missing-chip">{theme}</span>
                ))}
              </div>
            )}
          </>
        ) : (
          <p className="tasks-muted tasks-plan-weekly-body">{t('tasks.plan.weeklyNone')}</p>
        )}
      </section>

      <div className="tasks-plan-section-head">
        <h3 className="tasks-section-h tasks-section-h-inline">{t('tasks.plan.plansTitle')}</h3>
        {plans.length > 0 && (
          <button type="button" className="btn-ghost small" onClick={() => setFormPlan('new')}>
            <Icon name="plus" size={14} />{t('tasks.plan.add')}
          </button>
        )}
      </div>
      {plans.length === 0 ? (
        <div className="tasks-empty tasks-plan-empty">
          <span className="tasks-empty-icon"><Icon name="calendar" size={26} /></span>
          <p className="tasks-muted">{t('tasks.plan.plansEmpty')}</p>
          <button className="btn-primary small" onClick={() => setFormPlan('new')}>
            <Icon name="plus" size={15} />{t('tasks.plan.add')}
          </button>
        </div>
      ) : (
        <div className="tasks-list">
          {plans.map((plan, i) => (
            <article key={plan.id}
              className={`tasks-card tasks-task-card tasks-plan-card${plan.active ? '' : ' inactive'}`}
              style={{ animationDelay: `${Math.min(i, 8) * 45}ms` }}>
              <div className="tasks-card-head">
                <div className="tasks-card-title">{plan.theme}</div>
                <span className="tasks-meta-chip">
                  {plan.source === 'agent' ? t('tasks.plan.sourceAgent') : t('tasks.plan.sourceManual')}
                </span>
                <span className="tasks-plan-active">
                  <span>{plan.active ? t('tasks.plan.active') : t('tasks.plan.inactive')}</span>
                  <PlanSwitch on={plan.active} disabled={togglingId === plan.id}
                    label={`${plan.theme}: ${plan.active ? t('tasks.plan.active') : t('tasks.plan.inactive')}`}
                    onClick={() => void togglePlanActive(plan)} />
                </span>
              </div>
              <div className="tasks-card-body">
                {plan.practice_type === 'professional' ? (
                  <span className="tasks-meta-chip tasks-kind-pro">{t('tasks.kindProfessional')}</span>
                ) : (
                  <span className="tasks-meta-chip tasks-kind-casual">
                    {t('tasks.chipCasual', { level: plan.level ?? 'casual' })}
                  </span>
                )}
                {plan.practice_type === 'professional' && (plan.goal_text || plan.goal_type) && (
                  <span className="tasks-meta-chip">
                    {t('tasks.chipGoal', { goal: plan.goal_text || plan.goal_type || '' })}
                  </span>
                )}
                <span className="tasks-meta-chip">
                  {[...plan.weekdays].sort((a, b) => a - b)
                    .map((d) => t(WEEKDAY_SHORT_KEYS[d] ?? WEEKDAY_SHORT_KEYS[0])).join(', ')}
                  {' · '}{t('tasks.plan.atTime', { time: plan.time })}
                </span>
                <span className="tasks-meta-chip">
                  {plan.count === null
                    ? t('tasks.plan.countAgent')
                    : t('tasks.plan.countN', { count: plan.count })}
                </span>
                <span className="tasks-meta-chip">{reminderChips(plan)}</span>
              </div>
              <div className="tasks-card-foot tasks-plan-card-foot">
                <span className="tasks-card-sub">
                  {plan.reminders.email
                    ? `${t('tasks.plan.reminderEmail')}: ${t('tasks.reviewCatOn')}`
                    : `${t('tasks.plan.reminderEmail')}: ${t('tasks.reviewCatOff')}`}
                </span>
                <span className="tasks-plan-card-actions">
                  <button type="button" className="btn-ghost small" onClick={() => setFormPlan(plan)}>
                    <Icon name="square-pen" size={14} />{t('tasks.plan.edit')}
                  </button>
                  <button type="button" className="btn-ghost small" onClick={() => setDeletePlan(plan)}>
                    <Icon name="trash-2" size={14} />{t('common.delete')}
                  </button>
                </span>
              </div>
            </article>
          ))}
        </div>
      )}

      <h3 className="tasks-section-h">{t('tasks.plan.sessionsTitle')}</h3>
      {shownSessions.length === 0 ? (
        <p className="tasks-muted">{t('tasks.plan.sessionsEmpty')}</p>
      ) : (
        <>
          {[...sessionsByTheme.entries()].map(([theme, sessions], gi) => (
            <section key={theme} className="tasks-queue-group tasks-plan-session-group"
              style={{ animationDelay: `${Math.min(gi, 6) * 50}ms` }}>
              <h4 className="tasks-plan-group-h">{theme}</h4>
              <div className="tasks-list">
                {sessions.map((s, i) => (
                  <article key={s.id}
                    className={`tasks-card tasks-plan-session status-${s.status}`}
                    style={{ animationDelay: `${Math.min(i, 8) * 40}ms` }}>
                    <div className="tasks-card-main">
                      <div className="tasks-plan-session-head">
                        <span className="tasks-card-title">
                          {fmtDateKey(s.scheduled_date, lang)}
                          {fmtTimeOf(s.scheduled_at, lang) && ` · ${fmtTimeOf(s.scheduled_at, lang)}`}
                        </span>
                        <span className={`tasks-plan-status status-${s.status}`}>
                          {(s.status === 'done_early' || s.status === 'done' || s.status === 'expired_done')
                            && <Icon name="check" size={13} />}
                          {t(SESSION_STATUS_KEYS[s.status] as 'tasks.plan.status.ready')}
                        </span>
                      </div>
                      <div className="tasks-card-sub tasks-queue-meta">
                        {s.practice_type === 'professional'
                          ? <span>{t('tasks.kindProfessional')}{s.goal_text ? ` · ${s.goal_text}` : ''}</span>
                          : <span>{t('tasks.chipCasual', { level: s.level ?? 'casual' })}</span>}
                        {s.count !== null && <span>{t('tasks.plan.countN', { count: s.count })}</span>}
                        {s.task_status === 'generating' && (
                          <span className="tasks-gen"><span className="tasks-spinner" />{t('tasks.generating')}</span>
                        )}
                      </div>
                      <p className="tasks-plan-session-note">{sessionNote(s)}</p>
                    </div>
                    <div className="tasks-queue-actions">{sessionButton(s)}</div>
                  </article>
                ))}
              </div>
            </section>
          ))}
          {sessionsSorted.length > shownSessions.length && (
            <p className="tasks-muted">
              {t('tasks.plan.sessionsMore', { shown: shownSessions.length, total: sessionsSorted.length })}
            </p>
          )}
        </>
      )}

      <h3 className="tasks-section-h tasks-plan-review-h">{t('tasks.plan.reviewTitle')}</h3>
      <div className="tasks-review-card tasks-review-hero">
        <div className="tasks-review-count" aria-hidden="true">{dueToday}</div>
        <div className="tasks-review-text">
          <div className="tasks-review-title">{t('tasks.reviewCardTitle')}</div>
          <div className="tasks-review-body">
            {dueToday > 0
              ? t('tasks.plan.dueTodayThemes', {
                  themes: todayThemes.length ? todayThemes.join(', ') : t('tasks.plan.allThemes'),
                  count: dueToday,
                })
              : t('tasks.plan.dueTodayNone')}
          </div>
          <div className="tasks-review-body">
            {dueWaiting > 0
              ? t('tasks.plan.dueWaiting', { count: dueWaiting })
              : t('tasks.plan.dueWaitingNone')}
          </div>
          {hiddenTotal > 0 && (
            <div className="tasks-review-body">{t('tasks.reviewHiddenNote', { count: hiddenTotal })}</div>
          )}
        </div>
        <div className="tasks-plan-banner-actions">
          <button className="btn-primary small" disabled={dueToday === 0 || busy}
            onClick={() => onStartReview(todayThemes.length ? todayThemes : undefined)}>
            {t('tasks.plan.startToday')}
          </button>
          {activeQueue.length > dueToday && (
            <button className="btn-ghost small" disabled={busy} onClick={() => onStartReview()}>
              {t('tasks.plan.startAllNow')}
            </button>
          )}
        </div>
      </div>

      {reviewGroups.length > 0 && (
        <section className="tasks-report-card tasks-plan-groups">
          <ul className="tasks-report-rows">
            {reviewGroups.map((g) => (
              <li key={g.theme}>
                <div className="tasks-report-row-main">
                  <span className="tasks-report-row-name">{g.theme}</span>
                  <span className="tasks-report-row-meta">
                    <span>{t('tasks.catCount', { count: g.due_count })}</span>
                    <span>
                      {g.scheduled_today
                        ? t('tasks.plan.scheduledToday')
                        : g.next_session_at
                          ? t('tasks.plan.nextSession', { when: fmtWhen(g.next_session_at, lang) })
                          : t('tasks.plan.noNextSession')}
                    </span>
                  </span>
                </div>
                {g.scheduled_today && (
                  <span className="tasks-plan-today-chip">{t('tasks.plan.scheduledToday')}</span>
                )}
                <button type="button" className="btn-ghost small" disabled={g.due_count === 0 || busy}
                  onClick={() => onStartReview([g.theme])}>
                  {t('tasks.plan.startThemeNow')}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {categories.length > 0 && (
        <section className="tasks-report-card tasks-review-cats">
          <div className="tasks-report-card-head">
            <h3 className="tasks-section-h tasks-section-h-inline">{t('tasks.reviewCategories')}</h3>
          </div>
          <p className="tasks-muted tasks-review-cats-body">{t('tasks.reviewCategoriesBody')}</p>
          <ul className="tasks-report-rows">
            {categories.map((cat) => {
              const off = disabledCats.includes(cat)
              return (
                <li key={cat}>
                  <div className="tasks-report-row-main">
                    <span className="tasks-report-row-name">{cat}</span>
                    <span className="tasks-report-row-meta">
                      <span>{t('tasks.catCount', { count: dueByCategory(cat) })}</span>
                      <span>{off ? t('tasks.reviewCatOff') : t('tasks.reviewCatOn')}</span>
                    </span>
                  </div>
                  <span className="tasks-cat-actions">
                    <PlanSwitch on={!off} disabled={busy}
                      label={`${cat}: ${off ? t('tasks.reviewCatOff') : t('tasks.reviewCatOn')}`}
                      onClick={() => toggleCategory(cat)} />
                    <button type="button" className="tasks-cat-delete" disabled={busy}
                      aria-label={`${t('tasks.reviewCatDelete')}: ${cat}`}
                      title={t('tasks.reviewCatDelete')}
                      onClick={() => setDeleteCat(cat)}>
                      <Icon name="trash-2" size={15} />
                    </button>
                  </span>
                </li>
              )
            })}
          </ul>
        </section>
      )}

      {activeQueue.length > 0 && categories.length > 1 && (
        <div className="tasks-filter-row" role="tablist" aria-label={t('tasks.reviewCategories')}>
          {['all', ...categories.filter((c) => !disabledCats.includes(c))].map((cat) => (
            <button key={cat} type="button" role="tab" aria-selected={filter === cat}
              className={`tasks-filter-chip${filter === cat ? ' active' : ''}`}
              onClick={() => setFilter(cat)}>
              {cat === 'all' ? t('tasks.reviewFilterAll') : cat}
            </button>
          ))}
        </div>
      )}

      {themeGroups.map((group) => (
        <section key={group.theme} className="tasks-queue-group">
          <div className="tasks-plan-group-head">
            <h4 className="tasks-plan-group-h">{group.theme}</h4>
            {group.info?.scheduled_today
              ? <span className="tasks-plan-today-chip">{t('tasks.plan.scheduledToday')}</span>
              : group.info?.next_session_at
                ? <span className="tasks-card-sub">
                    {t('tasks.plan.nextSession', { when: fmtWhen(group.info.next_session_at, lang) })}
                  </span>
                : null}
            <button type="button" className="btn-ghost small tasks-plan-group-start" disabled={busy}
              onClick={() => onStartReview([group.theme])}>
              {t('tasks.plan.startThemeNow')}
            </button>
          </div>
          <div className="tasks-list">
            {group.items.map((item) => itemCard(item, (
              <>
                <span className="tasks-snooze-label"><Icon name="clock" size={14} />{t('tasks.reviewSnooze')}</span>
                <button type="button" className="btn-ghost small" disabled={busy}
                  onClick={() => void run(() => controlReviewQuestion(item.entry_id, 'snooze', 1))}>
                  {t('tasks.reviewSnooze1')}
                </button>
                <button type="button" className="btn-ghost small" disabled={busy}
                  onClick={() => void run(() => controlReviewQuestion(item.entry_id, 'snooze', 7))}>
                  {t('tasks.reviewSnooze7')}
                </button>
                <button type="button" className="btn-ghost small" disabled={busy}
                  onClick={() => setExcludeItem(item)}>
                  <Icon name="archive" size={14} />{t('tasks.reviewExclude')}
                </button>
              </>
            )))}
          </div>
        </section>
      ))}

      {hiddenTotal > 0 && (
        <section className="tasks-queue-group tasks-queue-hidden">
          <h3 className="tasks-section-h">{t('tasks.reviewHiddenTitle', { count: hiddenTotal })}</h3>
          <p className="tasks-muted tasks-review-cats-body">{t('tasks.reviewHiddenBody')}</p>
          <div className="tasks-list">
            {categoryHidden.map((item) => itemCard(item, (
              <button type="button" className="btn-ghost small" disabled={busy}
                onClick={() => toggleCategory(categoryOfItem(item))}>
                {t('tasks.reviewRestore')}
              </button>
            ), t('tasks.reviewReasonCategory', { name: categoryOfItem(item) })))}
            {hiddenQueue.map((item) => {
              const snoozed = !item.excluded && item.snoozed_until !== null
              return itemCard(item, (
                <button type="button" className="btn-ghost small" disabled={busy}
                  onClick={() => void run(() =>
                    controlReviewQuestion(item.entry_id, item.excluded ? 'restore' : 'unsnooze'))}>
                  {item.excluded ? t('tasks.reviewRestore') : t('tasks.reviewUnsnooze')}
                </button>
              ), item.excluded
                ? t('tasks.reviewReasonExcluded')
                : snoozed && item.snoozed_until
                  ? t('tasks.reviewReasonSnoozed', { date: fmtDate(item.snoozed_until) })
                  : undefined)
            })}
          </div>
        </section>
      )}

      {allItems.length === 0 && (
        <p className="tasks-muted">{t('tasks.reviewEmpty')}</p>
      )}

      {formPlan !== null && (
        <StudyPlanForm
          plan={formPlan === 'new' ? null : formPlan}
          onClose={() => setFormPlan(null)}
          onSaved={(state) => {
            setFormPlan(null)
            onPlanState(state)
            onChanged()
            toast({ kind: 'success', body: t('tasks.plan.savedToast') })
          }}
        />
      )}

      {deletePlan && (
        <Dialog title={t('tasks.plan.deleteTitle', { theme: deletePlan.theme })} danger busy={busy}
          confirmLabel={t('common.delete')} cancelLabel={t('common.cancel')}
          onCancel={() => setDeletePlan(null)}
          onConfirm={() => void doDeletePlan()}>
          <p className="tasks-muted">{t('tasks.plan.deleteBody', { theme: deletePlan.theme })}</p>
        </Dialog>
      )}

      {deleteCat && (
        <Dialog title={t('tasks.reviewCatDeleteTitle', { name: deleteCat })} danger busy={busy}
          confirmLabel={t('common.delete')} cancelLabel={t('common.cancel')}
          onCancel={() => setDeleteCat(null)}
          onConfirm={() => { const cat = deleteCat; setDeleteCat(null); void run(() => deleteReviewCategory(cat)) }}>
          <p className="tasks-muted">{t('tasks.reviewCatDeleteBody', { name: deleteCat })}</p>
        </Dialog>
      )}

      {excludeItem && (
        <Dialog title={t('tasks.reviewExcludeTitle')} danger busy={busy}
          confirmLabel={t('tasks.reviewExclude')} cancelLabel={t('common.cancel')}
          onCancel={() => setExcludeItem(null)}
          onConfirm={() => { const item = excludeItem; setExcludeItem(null); void run(() => controlReviewQuestion(item.entry_id, 'exclude')) }}>
          <RichText className="tasks-queue-q" text={excludeItem.question} />
          <p className="tasks-muted">{t('tasks.reviewExcludeBody')}</p>
        </Dialog>
      )}
    </div>
  )
}

function StudyPlanForm({ plan, onClose, onSaved }: {
  plan: StudyPlan | null
  onClose: () => void
  onSaved: (state: StudyPlanState) => void
}) {
  const { t } = useT()
  const [theme, setTheme] = useState(plan?.theme ?? '')
  const [kind, setKind] = useState<'casual' | 'professional'>(plan?.practice_type ?? 'casual')
  const [level, setLevel] = useState(plan?.level ?? 'intermediate')
  const [goalType, setGoalType] = useState(plan?.goal_type ?? 'exam')
  const [goalText, setGoalText] = useState(plan?.goal_text ?? '')
  const [weekdays, setWeekdays] = useState<number[]>(plan ? [...plan.weekdays] : [0, 2, 4])
  const [time, setTime] = useState(plan?.time ?? '19:00')
  const [countSource, setCountSource] = useState<'user' | 'agent'>(
    plan && (plan.count_source === 'agent' || plan.count === null) ? 'agent' : 'user')
  const [count, setCount] = useState(plan?.count ? String(plan.count) : '10')
  const [reminders, setReminders] = useState<StudyPlanReminders>(
    plan ? { ...plan.reminders } : { in_app: true, calendar: true, email: false })
  const [active, setActive] = useState(plan?.active ?? true)
  const [skills, setSkills] = useState<string[]>(plan?.skills ?? [])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const toggleDay = (day: number) =>
    setWeekdays((days) => days.includes(day) ? days.filter((d) => d !== day) : [...days, day].sort((a, b) => a - b))

  const submit = async () => {
    if (!theme.trim()) { setErr(t('tasks.plan.needTheme')); return }
    if (weekdays.length === 0) { setErr(t('tasks.plan.needDays')); return }
    if (!time) { setErr(t('tasks.plan.needTime')); return }
    if (kind === 'professional' && !goalText.trim()) { setErr(t('tasks.form.needGoal')); return }
    setBusy(true); setErr('')
    const payload: StudyPlanInput = {
      theme: theme.trim(),
      skills,
      practice_type: kind,
      level: kind === 'casual' ? level : null,
      goal_type: kind === 'professional' ? goalType : null,
      goal_text: kind === 'professional' ? goalText.trim() : '',
      weekdays: [...weekdays].sort((a, b) => a - b),
      time,
      timezone: plan?.timezone || TZ,
      count: kind === 'casual' && countSource === 'user' ? parseInt(count, 10) || 10 : null,
      count_source: kind === 'casual' ? countSource : 'agent',
      reminders,
      active,
    }
    try {
      const state = plan ? await updateStudyPlan(plan.id, payload) : await createStudyPlan(payload)
      onSaved(state)
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('tasks.plan.saveFail'))
      setBusy(false)
    }
  }

  const labelStyle: React.CSSProperties = { display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--muted)', margin: '14px 0 6px' }
  const reminderRow = (
    key: keyof StudyPlanReminders, label: string, note: string,
  ) => (
    <div className="tasks-plan-reminder-row" key={key}>
      <div className="tasks-plan-reminder-text">
        <span className="tasks-plan-reminder-name">{label}</span>
        <span className="tasks-plan-reminder-note">{note}</span>
      </div>
      <PlanSwitch on={reminders[key]} label={label}
        onClick={() => setReminders((r) => ({ ...r, [key]: !r[key] }))} />
    </div>
  )

  return (
    <Dialog wide title={plan ? t('tasks.plan.edit') : t('tasks.plan.add')} busy={busy}
      confirmLabel={busy ? t('tasks.form.creating') : t('tasks.plan.save')}
      cancelLabel={t('common.cancel')}
      onConfirm={() => void submit()} onCancel={onClose}>
      <p style={{ fontSize: 12.5, color: 'var(--muted)', margin: 0 }}>{t('tasks.plan.sub')}</p>
      {err && <p className="err">{err}</p>}
      <div className="tasks-plan-form-grid">
      <div className="tasks-plan-form-col">
      <label style={labelStyle}>{t('tasks.plan.theme')}</label>
      <input className="inp" style={{ width: '100%' }} value={theme}
        onChange={(e) => setTheme(e.target.value)} placeholder={t('tasks.plan.themePlaceholder')} />

      <label style={labelStyle}>{t('tasks.form.kind')}</label>
      <div className="tasks-kind-seg" role="tablist" aria-label={t('tasks.form.kind')}>
        <button type="button" role="tab" aria-selected={kind === 'casual'}
          className={`tasks-kind-opt${kind === 'casual' ? ' active' : ''}`}
          onClick={() => setKind('casual')}>
          <span className="tasks-kind-name">{t('tasks.kindCasual')}</span>
          <span className="tasks-kind-body">{t('tasks.form.kindCasualBody')}</span>
        </button>
        <button type="button" role="tab" aria-selected={kind === 'professional'}
          className={`tasks-kind-opt${kind === 'professional' ? ' active' : ''}`}
          onClick={() => setKind('professional')}>
          <span className="tasks-kind-name">{t('tasks.kindProfessional')}</span>
          <span className="tasks-kind-body">{t('tasks.form.kindProBody')}</span>
        </button>
      </div>

      {kind === 'casual' ? (
        <>
          <label style={labelStyle}>{t('tasks.form.level')}</label>
          <Dropdown className="dd-full" value={level}
            options={CASUAL_LEVELS.map((lv) => ({ value: lv, label: t(`tasks.level.${lv}` as 'tasks.level.newbie') }))}
            onChange={setLevel} />

          <label style={labelStyle}>{t('tasks.form.countSource')}</label>
          <Dropdown className="dd-full" value={countSource}
            options={[
              { value: 'user', label: t('tasks.form.countMine') },
              { value: 'agent', label: t('tasks.form.countAgent') },
            ]}
            onChange={(v) => setCountSource(v as 'user' | 'agent')} />

          {countSource === 'user' ? (
            <>
              <label style={labelStyle}>{t('tasks.form.count')}</label>
              <Dropdown className="dd-full" value={count}
                options={[...new Set(['3', '5', '10', '15', '20', count])].sort((a, b) => Number(a) - Number(b))
                  .map((n) => ({ value: n, label: n }))}
                onChange={setCount} />
            </>
          ) : (
            <p className="tasks-muted tasks-rec-note">{t('tasks.plan.countAgent')}</p>
          )}
        </>
      ) : (
        <>
          <label style={labelStyle}>{t('tasks.form.goalType')}</label>
          <Dropdown className="dd-full" value={goalType}
            options={['certification', 'exam', 'olympiad', 'other'].map((g) => ({
              value: g, label: t(`tasks.goal.${g}` as 'tasks.goal.exam'),
            }))}
            onChange={setGoalType} />

          <label style={labelStyle}>{t('tasks.form.goalText')}</label>
          <input className="inp" style={{ width: '100%' }} value={goalText}
            onChange={(e) => setGoalText(e.target.value)}
            placeholder={t('tasks.form.goalPlaceholder')} />
          <p className="tasks-muted tasks-rec-note">{t('tasks.form.proNote')}</p>
        </>
      )}

      </div>
      <div className="tasks-plan-form-col">
      <label style={labelStyle}>{t('tasks.form.skills')}</label>
      <SkillChips skills={skills} onChange={setSkills} />
      <p className="tasks-muted tasks-rec-note">{t('tasks.form.skillsNote')}</p>

      <label style={labelStyle}>{t('tasks.plan.days')}</label>
      <div className="tasks-plan-days" role="group" aria-label={t('tasks.plan.days')}>
        {WEEKDAY_KEYS.map((key, day) => (
          <button key={key} type="button" aria-pressed={weekdays.includes(day)}
            className={`tasks-filter-chip tasks-plan-day${weekdays.includes(day) ? ' active' : ''}`}
            onClick={() => toggleDay(day)}>
            {t(key)}
          </button>
        ))}
      </div>

      <label style={labelStyle}>{t('tasks.plan.time')}</label>
      <span className="native-picker">
        <input className="inp" style={{ width: '100%' }} type="time" value={time}
          onChange={(e) => setTime(e.target.value)} />
        <span className="native-picker-icon" aria-hidden="true"><Icon name="clock" size={16} /></span>
      </span>

      <label style={labelStyle}>{t('tasks.plan.reminders')}</label>
      <div className="tasks-plan-reminders">
        {reminderRow('in_app', t('tasks.plan.reminderInApp'), t('tasks.plan.reminderInAppNote'))}
        {reminderRow('calendar', t('tasks.plan.reminderCalendar'), t('tasks.plan.reminderCalendarNote'))}
        {reminderRow('email', t('tasks.plan.reminderEmail'), t('tasks.plan.reminderEmailNote'))}
      </div>

      <div className="tasks-plan-reminder-row tasks-plan-active-row">
        <div className="tasks-plan-reminder-text">
          <span className="tasks-plan-reminder-name">{t('tasks.plan.active')}</span>
        </div>
        <PlanSwitch on={active} label={t('tasks.plan.active')} onClick={() => setActive((a) => !a)} />
      </div>
      </div>
      </div>
    </Dialog>
  )
}

function DailyBars({ daily, lang, compact = false }: {
  daily: PracticeAnalytics['daily']; lang: Lang; compact?: boolean
}) {
  const max = Math.max(1, ...daily.map((d) => d.reviews))
  const today = new Date().toDateString()
  return (
    <div className={`tasks-daily${compact ? ' compact' : ''}`}>
      {daily.map((d) => {
        const dt = new Date(`${d.date}T00:00:00`)
        const isToday = dt.toDateString() === today
        const label = dt.toLocaleDateString(lang === 'en' ? 'en-US' : 'id-ID', { day: 'numeric', month: 'short' })
        return (
          <div key={d.date} className={`tasks-day${isToday ? ' today' : ''}`} title={`${label}: ${d.reviews}`}>
            {d.reviews > 0 && <span className="tasks-day-value">{d.reviews}</span>}
            <div className="tasks-day-track">
              <div className="tasks-day-bar" style={{ height: `${Math.max(4, Math.round((100 * d.reviews) / max))}%` }} />
            </div>
            <span className="tasks-day-label">{dt.getDate()}</span>
          </div>
        )
      })}
    </div>
  )
}

// ── Voice practice UI: listening player, speaking recorder, streak,
// import dialog. Listening plays a real licensed recording stored on
// the instance (never TTS); the transcript stays hidden until review
// unless the learner explicitly chooses reading mode. Speaking
// records in the browser and is graded from its transcript; without
// a configured STT provider or microphone permission, typing the
// answer is the honest alternative.

function SkillChips({ skills, onChange }: {
  skills: string[]
  onChange: (skills: string[]) => void
}) {
  const { t } = useT()
  const toggle = (skill: string) =>
    onChange(skills.includes(skill)
      ? skills.filter((x) => x !== skill)
      : [...skills, skill])
  return (
    <div className="tasks-skill-chips" role="group" aria-label={t('tasks.form.skills')}>
      <button type="button" aria-pressed={skills.includes('listening')}
        className={`tasks-filter-chip${skills.includes('listening') ? ' active' : ''}`}
        onClick={() => toggle('listening')}>
        <Icon name="headphones" size={14} />{t('tasks.skillListening')}
      </button>
      <button type="button" aria-pressed={skills.includes('speaking')}
        className={`tasks-filter-chip${skills.includes('speaking') ? ' active' : ''}`}
        onClick={() => toggle('speaking')}>
        <Icon name="mic" size={14} />{t('tasks.skillSpeaking')}
      </button>
    </div>
  )
}

function StreakCard({ streak }: { streak: PracticeStreak | null }) {
  const { t } = useT()
  if (!streak) return null
  const note = streak.current === 0 && !streak.active_today
    ? t('tasks.streak.none')
    : streak.active_today
      ? t('tasks.streak.activeToday')
      : streak.plan_aware && !streak.scheduled_today
        ? t('tasks.streak.restDay')
        : t('tasks.streak.scheduledToday')
  return (
    <div className="tasks-streak-card">
      <span className={`tasks-streak-flame${streak.current > 0 ? ' lit' : ''}`}>
        <Icon name="flame" size={22} />
      </span>
      <div className="tasks-streak-text">
        <div className="tasks-streak-title">
          {t('tasks.streak.title')}: {t('tasks.streak.days', { count: streak.current })}
          <span className="tasks-muted"> · {t('tasks.streak.longest', { count: streak.longest })}</span>
        </div>
        <div className="tasks-muted">{note}</div>
      </div>
    </div>
  )
}

interface VoiceMeta {
  sessionId: string
  practiceType: 'casual' | 'professional'
  goalText: string
  standardBasis: string
}

function ListeningPlayer({ q, meta, mode, onMode }: {
  q: TaskQuestion
  meta: VoiceMeta
  mode: string
  onMode: (mode: string) => void
}) {
  const { t } = useT()
  const [playing, setPlaying] = useState(false)
  const [loading, setLoading] = useState(false)
  const [playsUsed, setPlaysUsed] = useState(0)
  const [maxPlays, setMaxPlays] = useState(0)
  const [err, setErr] = useState('')
  const [transcript, setTranscript] = useState('')
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const urlRef = useRef<string>('')
  const source = q.voice?.source

  useEffect(() => () => {
    audioRef.current?.pause()
    if (urlRef.current) URL.revokeObjectURL(urlRef.current)
  }, [])

  const play = async () => {
    if (loading || playing) return
    setLoading(true); setErr('')
    try {
      const res = await fetchListeningAudio(q.entry_id, {
        session_id: meta.sessionId,
        practice_type: meta.practiceType,
        goal_text: meta.goalText,
        standard_basis: meta.standardBasis,
      })
      setPlaysUsed(res.playsUsed)
      setMaxPlays(res.maxPlays)
      if (urlRef.current) URL.revokeObjectURL(urlRef.current)
      urlRef.current = res.url
      const audio = new Audio(res.url)
      audioRef.current = audio
      audio.onended = () => setPlaying(false)
      audio.onerror = () => { setPlaying(false); setErr(t('tasks.voice.audioMissing')) }
      setPlaying(true)
      await audio.play()
      if (mode !== 'reading_fallback') onMode('listening')
    } catch (ex) {
      setPlaying(false)
      if (ex instanceof VoiceApiError) {
        setPlaysUsed(ex.playsUsed)
        setMaxPlays(ex.maxPlays)
        setErr(ex.message)
      } else {
        setErr(ex instanceof Error ? ex.message : t('tasks.loadFail'))
      }
    } finally { setLoading(false) }
  }

  const readInstead = async () => {
    try {
      const res = await fetchReadingFallback(q.entry_id)
      setTranscript(res.transcript)
      onMode('reading_fallback')
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('tasks.loadFail'))
    }
  }

  const exhausted = maxPlays > 0 && playsUsed >= maxPlays && meta.practiceType === 'professional'
  return (
    <div className="tasks-voice-card">
      <div className="tasks-voice-row">
        <button type="button" className="btn-primary small tasks-voice-play"
          disabled={loading || playing || exhausted || !q.voice?.has_audio}
          onClick={() => void play()}>
          <Icon name={playing ? 'volume-2' : 'play'} size={15} />
          {playing ? t('tasks.voice.playing')
            : playsUsed > 0 ? t('tasks.voice.replay') : t('tasks.voice.play')}
        </button>
        <span className="tasks-muted">
          {meta.practiceType === 'professional' && maxPlays > 0
            ? t('tasks.voice.playsLeft', { left: Math.max(0, maxPlays - playsUsed), max: maxPlays })
            : t('tasks.voice.playsCasual')}
        </span>
      </div>
      {playing && (
        <div className="tasks-voice-bars" aria-hidden="true">
          <span /><span /><span /><span /><span />
        </div>
      )}
      {source && (source.name || source.license) && (
        <p className="tasks-muted tasks-voice-source">
          {t('tasks.voice.source', {
            name: source.name || source.title || '-',
            license: source.license || '-',
          })}
          {source.url && (
            <> · <a href={source.url} target="_blank" rel="noreferrer">{source.url}</a></>
          )}
        </p>
      )}
      <p className="tasks-muted tasks-voice-note">{t('tasks.voice.realAudioNote')}</p>
      {!q.voice?.has_audio && <p className="err">{t('tasks.voice.audioMissing')}</p>}
      {err && <p className="err">{err}</p>}
      {mode === 'reading_fallback' && transcript ? (
        <div className="tasks-sol-block tasks-voice-transcript">
          <div className="tasks-sol-label">{t('tasks.voice.transcript')}</div>
          <p className="tasks-muted">{t('tasks.voice.readingMode')}</p>
          <RichText text={transcript} />
        </div>
      ) : (
        <>
          <p className="tasks-muted tasks-voice-note">{t('tasks.voice.transcriptHidden')}</p>
          <button type="button" className="btn-ghost small" onClick={() => void readInstead()}>
            <Icon name="book-open" size={14} />{t('tasks.voice.readTranscript')}
          </button>
        </>
      )}
    </div>
  )
}

interface SpeakingDraft {
  blob: Blob | null
  duration: number
  typed: string
}

function SpeakingAnswer({ q, status, draft, onDraft, onMode }: {
  q: TaskQuestion
  status: VoiceStatus | null
  draft: SpeakingDraft
  onDraft: (draft: SpeakingDraft) => void
  onMode: (mode: string) => void
}) {
  const { t } = useT()
  const sttReady = status?.stt.configured ?? false
  const [typing, setTyping] = useState(!sttReady)
  const [recording, setRecording] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [err, setErr] = useState('')
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const startedRef = useRef(0)
  const timerRef = useRef<number | null>(null)

  useEffect(() => { if (status && !status.stt.configured) setTyping(true) }, [status])
  useEffect(() => () => {
    if (timerRef.current) window.clearInterval(timerRef.current)
    recorderRef.current?.stream.getTracks().forEach((track) => track.stop())
  }, [])

  const start = async () => {
    setErr('')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const recorder = new MediaRecorder(stream)
      chunksRef.current = []
      recorder.ondataavailable = (e) => { if (e.data.size) chunksRef.current.push(e.data) }
      recorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop())
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' })
        onDraft({ blob, duration: (Date.now() - startedRef.current) / 1000, typed: '' })
        onMode('voice')
        setRecording(false)
        if (timerRef.current) window.clearInterval(timerRef.current)
      }
      recorderRef.current = recorder
      startedRef.current = Date.now()
      setElapsed(0)
      recorder.start()
      setRecording(true)
      timerRef.current = window.setInterval(
        () => setElapsed((Date.now() - startedRef.current) / 1000), 250)
    } catch {
      setErr(t('tasks.voice.micDenied'))
      setTyping(true)
      onMode('typed')
    }
  }

  const stop = () => recorderRef.current?.stop()

  return (
    <div className="tasks-voice-card">
      {q.voice?.rubric && (
        <div className="tasks-sol-block">
          <div className="tasks-sol-label">{t('tasks.voice.rubric')}</div>
          <RichText text={q.voice.rubric} />
        </div>
      )}
      {status && !sttReady && (
        <p className="tasks-muted tasks-voice-note">{t('tasks.voice.notConfiguredStt')}</p>
      )}
      {err && <p className="err">{err}</p>}
      {!typing ? (
        <>
          <div className="tasks-voice-row">
            {recording ? (
              <button type="button" className="btn-primary small tasks-voice-recording" onClick={stop}>
                <Icon name="square" size={14} />
                {t('tasks.voice.stopRecord')} · {t('tasks.voice.recording', { time: fmtClock(elapsed) })}
              </button>
            ) : (
              <button type="button" className="btn-primary small" onClick={() => void start()}>
                <Icon name="mic" size={15} />
                {draft.blob ? t('tasks.voice.recordAgain') : t('tasks.voice.record')}
              </button>
            )}
            {draft.blob && !recording && (
              <span className="tasks-muted">{fmtClock(draft.duration)}</span>
            )}
            <button type="button" className="btn-ghost small"
              onClick={() => { setTyping(true); onMode('typed') }}>
              {t('tasks.voice.typeInstead')}
            </button>
          </div>
          {recording && (
            <div className="tasks-voice-bars recording" aria-hidden="true">
              <span /><span /><span /><span /><span />
            </div>
          )}
          <p className="tasks-muted tasks-voice-note">{t('tasks.voice.privacyNote')}</p>
        </>
      ) : (
        <>
          <EssayAnswer value={draft.typed} disabled={false}
            onChange={(value) => { onDraft({ blob: null, duration: 0, typed: value }); onMode('typed') }} />
          {sttReady && (
            <button type="button" className="btn-ghost small"
              onClick={() => setTyping(false)}>
              <Icon name="mic" size={14} />{t('tasks.voice.speakInstead')}
            </button>
          )}
        </>
      )}
    </div>
  )
}

const IMPORT_EXAMPLE = `## What time does the train leave?
type: listening
audio_url: https://example.org/recording.mp3
audio: The train to Bandung leaves at nine in the morning.
source: LibriVox
license: Public domain
A. Eight
B. Nine
C. Ten
answer: B
explanation: The announcer says nine.
---
## Describe your hometown.
type: speaking
rubric: Content, fluency, vocabulary and grammar; about one minute.
---
## What is the capital of France?
A. Paris
B. Rome
answer: A`

function ImportDialog({ lang, onClose, onImported }: {
  lang: Lang
  onClose: () => void
  onImported: () => void
}) {
  const { t } = useT()
  const [content, setContent] = useState('')
  const [filename, setFilename] = useState('')
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState<'casual' | 'professional'>('casual')
  const [level, setLevel] = useState('intermediate')
  const [goalText, setGoalText] = useState('')
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const payload = (): ImportPayload => ({
    content, filename, format: 'auto',
    title: title.trim() || t('tasks.import.title'),
    practice_type: kind,
    level: kind === 'casual' ? level : null,
    goal_type: kind === 'professional' ? 'exam' : null,
    goal_text: kind === 'professional' ? goalText.trim() : '',
    time_limit_minutes: null,
    standard_basis: '',
    language: lang,
  })

  const doPreview = async () => {
    if (!content.trim()) { setErr(t('tasks.import.needContent')); return }
    setBusy(true); setErr('')
    try {
      setPreview(await previewImport(payload()))
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('tasks.loadFail'))
    } finally { setBusy(false) }
  }

  const fresh = preview?.questions.filter((q) => !q.duplicate).length ?? 0
  const doCommit = async () => {
    setBusy(true); setErr('')
    try {
      const res = await commitImport(payload())
      toast({ kind: 'success', body: t('tasks.import.done', { count: res.imported }) })
      onImported()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('tasks.loadFail'))
      setBusy(false)
    }
  }

  const labelStyle: React.CSSProperties = {
    display: 'block', fontSize: 12, fontWeight: 600,
    color: 'var(--muted)', margin: '12px 0 5px',
  }
  return (
    <Dialog wide title={t('tasks.import.title')} busy={busy}
      confirmLabel={preview
        ? t('tasks.import.commit', { count: fresh })
        : busy ? t('tasks.import.previewing') : t('tasks.import.preview')}
      cancelLabel={t('common.cancel')}
      onConfirm={() => void (preview ? doCommit() : doPreview())}
      onCancel={onClose}>
      <p style={{ fontSize: 12.5, color: 'var(--muted)', margin: 0 }}>{t('tasks.import.note')}</p>
      {err && <p className="err">{err}</p>}
      <label style={labelStyle}>{t('tasks.import.setTitle')}</label>
      <input className="inp" style={{ width: '100%' }} value={title}
        onChange={(e) => setTitle(e.target.value)} />
      <label style={labelStyle}>{t('tasks.form.kind')}</label>
      <div className="tasks-kind-seg" role="tablist" aria-label={t('tasks.form.kind')}>
        <button type="button" role="tab" aria-selected={kind === 'casual'}
          className={`tasks-kind-opt${kind === 'casual' ? ' active' : ''}`}
          onClick={() => setKind('casual')}>
          <span className="tasks-kind-name">{t('tasks.kindCasual')}</span>
        </button>
        <button type="button" role="tab" aria-selected={kind === 'professional'}
          className={`tasks-kind-opt${kind === 'professional' ? ' active' : ''}`}
          onClick={() => setKind('professional')}>
          <span className="tasks-kind-name">{t('tasks.kindProfessional')}</span>
        </button>
      </div>
      {kind === 'casual' ? (
        <>
          <label style={labelStyle}>{t('tasks.form.level')}</label>
          <Dropdown className="dd-full" value={level}
            options={CASUAL_LEVELS.map((lv) => ({
              value: lv, label: t(`tasks.level.${lv}` as 'tasks.level.newbie'),
            }))}
            onChange={setLevel} />
        </>
      ) : (
        <>
          <label style={labelStyle}>{t('tasks.form.goalText')}</label>
          <input className="inp" style={{ width: '100%' }} value={goalText}
            onChange={(e) => setGoalText(e.target.value)}
            placeholder={t('tasks.form.goalPlaceholder')} />
        </>
      )}
      <label style={labelStyle}>{t('tasks.import.content')}</label>
      <textarea className="inp tasks-import-text" rows={9} value={content}
        onChange={(e) => { setContent(e.target.value); setPreview(null) }}
        placeholder={IMPORT_EXAMPLE} />
      <label style={labelStyle}>{t('tasks.import.file')}</label>
      <input type="file" accept=".md,.txt,.csv,.json"
        onChange={(e) => {
          const file = e.target.files?.[0]
          if (!file) return
          setFilename(file.name)
          void file.text().then((text) => { setContent(text); setPreview(null) })
        }} />
      <details className="tasks-import-example">
        <summary>{t('tasks.import.exampleTitle')}</summary>
        <pre>{IMPORT_EXAMPLE}</pre>
      </details>
      {preview && (
        <div className="tasks-import-preview">
          <p className="tasks-muted">
            {t('tasks.import.summary', {
              valid: preview.valid, duplicates: preview.duplicates,
              errors: preview.errors.length,
            })}
          </p>
          {preview.errors.map((e) => (
            <p key={e.row} className="err">
              {t('tasks.import.rowError', { row: e.row, message: e.message })}
            </p>
          ))}
          <ul className="tasks-import-list">
            {preview.questions.slice(0, 20).map((q, i) => (
              <li key={i} className={q.duplicate ? 'duplicate' : ''}>
                <span className="tasks-meta-chip">{q.question_type}</span>
                <span>{q.question}</span>
                {q.question_type === 'listening' && q.source && (
                  <span className="tasks-muted">
                    {q.source.name} · {q.source.license}
                  </span>
                )}
                {q.duplicate && (
                  <span className="tasks-meta-chip">{t('tasks.import.duplicate')}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Dialog>
  )
}

function CreateTaskForm({ lang, onClose, onCreated }: { lang: Lang; onClose: () => void; onCreated: () => void }) {
  const { t } = useT()
  const [kind, setKind] = useState<'casual' | 'professional'>('casual')
  const [title, setTitle] = useState('')
  const [topic, setTopic] = useState('')
  const [docs, setDocs] = useState<Array<{ id: string; filename: string }>>([])
  const [docId, setDocId] = useState('')
  const [count, setCount] = useState('5')
  const [countSource, setCountSource] = useState<'user' | 'agent'>('user')
  const [level, setLevel] = useState<string>('intermediate')
  const [goalType, setGoalType] = useState('exam')
  const [goalText, setGoalText] = useState('')
  const [rec, setRec] = useState<{ count: number; reviews: number; accuracy: string } | null>(null)
  const [recLoading, setRecLoading] = useState(false)
  const [due, setDue] = useState('')
  const [skills, setSkills] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    listLibrary(200)
      .then((entries) => setDocs(entries.filter((e) => !e.mime_type.startsWith('image/')).map((e) => ({ id: e.id, filename: e.filename }))))
      .catch(() => setDocs([]))
  }, [])

  // Agent recommendation: sized from the learner's own study habits
  // (reviews done, accuracy, questions per active day) server-side.
  useEffect(() => {
    if (kind !== 'casual' || countSource !== 'agent' || rec) return
    setRecLoading(true)
    getCasualRecommendation(TZ)
      .then((r) => {
        setRec({
          count: r.count,
          reviews: r.basis.total_reviews,
          accuracy: r.basis.accuracy_pct === null ? '-' : `${r.basis.accuracy_pct}%`,
        })
        setCount(String(r.count))
      })
      .catch(() => setRec(null))
      .finally(() => setRecLoading(false))
  }, [kind, countSource, rec])

  const submit = async () => {
    if (!topic.trim()) { setErr(t('tasks.form.needTopic')); return }
    if (kind === 'professional' && !goalText.trim()) { setErr(t('tasks.form.needGoal')); return }
    setBusy(true); setErr('')
    try {
      const doc = docs.find((d) => d.id === docId)
      await createTask({
        title: title.trim(), topic: topic.trim(),
        document_id: doc ? doc.id : null, document_title: doc ? doc.filename : '',
        count: parseInt(count, 10) || 5, difficulty: 'medium', due_date: due || null,
        language: lang,
        practice_type: kind,
        level: kind === 'casual' ? level : null,
        count_source: kind === 'casual' ? countSource : 'agent',
        recommendation_reason: kind === 'casual' && countSource === 'agent' && rec
          ? t('tasks.form.recommendation', { count: rec.count, reviews: rec.reviews, accuracy: rec.accuracy })
          : '',
        goal_type: kind === 'professional' ? goalType : null,
        goal_text: kind === 'professional' ? goalText.trim() : '',
        skills,
      })
      onCreated()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('tasks.loadFail'))
      setBusy(false)
    }
  }

  const labelStyle: React.CSSProperties = { display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--muted)', margin: '12px 0 5px' }
  return (
    <Dialog title={t('tasks.new')} busy={busy}
      confirmLabel={busy ? t('tasks.form.creating') : t('tasks.form.create')}
      cancelLabel={t('common.cancel')}
      onConfirm={() => void submit()} onCancel={onClose}>
      <p style={{ fontSize: 12.5, color: 'var(--muted)', margin: 0 }}>{t('tasks.form.note')}</p>
      {err && <p className="err">{err}</p>}

      <label style={labelStyle}>{t('tasks.form.kind')}</label>
      <div className="tasks-kind-seg" role="tablist" aria-label={t('tasks.form.kind')}>
        <button type="button" role="tab" aria-selected={kind === 'casual'}
          className={`tasks-kind-opt${kind === 'casual' ? ' active' : ''}`}
          onClick={() => setKind('casual')}>
          <span className="tasks-kind-name">{t('tasks.kindCasual')}</span>
          <span className="tasks-kind-body">{t('tasks.form.kindCasualBody')}</span>
        </button>
        <button type="button" role="tab" aria-selected={kind === 'professional'}
          className={`tasks-kind-opt${kind === 'professional' ? ' active' : ''}`}
          onClick={() => setKind('professional')}>
          <span className="tasks-kind-name">{t('tasks.kindProfessional')}</span>
          <span className="tasks-kind-body">{t('tasks.form.kindProBody')}</span>
        </button>
      </div>

      <label style={labelStyle}>{t('tasks.form.title')}</label>
      <input className="inp" style={{ width: '100%' }} value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('tasks.form.titlePlaceholder')} />

      <label style={labelStyle}>{t('tasks.form.topic')}</label>
      <textarea className="inp" style={{ width: '100%' }} rows={3} value={topic} onChange={(e) => setTopic(e.target.value)} placeholder={t('tasks.form.topicPlaceholder')} />

      <label style={labelStyle}>{t('tasks.form.doc')}</label>
      <Dropdown className="dd-full" value={docId}
        options={[{ value: '', label: t('tasks.form.noDoc') }, ...docs.map((d) => ({ value: d.id, label: d.filename }))]}
        onChange={setDocId} />

      {kind === 'casual' ? (
        <>
          <label style={labelStyle}>{t('tasks.form.level')}</label>
          <Dropdown className="dd-full" value={level}
            options={CASUAL_LEVELS.map((lv) => ({ value: lv, label: t(`tasks.level.${lv}` as 'tasks.level.newbie') }))}
            onChange={setLevel} />

          <label style={labelStyle}>{t('tasks.form.countSource')}</label>
          <Dropdown className="dd-full" value={countSource}
            options={[
              { value: 'user', label: t('tasks.form.countMine') },
              { value: 'agent', label: t('tasks.form.countAgent') },
            ]}
            onChange={(v) => setCountSource(v as 'user' | 'agent')} />

          {countSource === 'agent' ? (
            <p className="tasks-muted tasks-rec-note">
              {recLoading || !rec
                ? t('tasks.form.recommendationLoading')
                : t('tasks.form.recommendation', { count: rec.count, reviews: rec.reviews, accuracy: rec.accuracy })}
            </p>
          ) : (
            <>
              <label style={labelStyle}>{t('tasks.form.count')}</label>
              <Dropdown className="dd-full" value={count}
                options={['3', '5', '10', '15', '20'].map((n) => ({ value: n, label: n }))}
                onChange={setCount} />
            </>
          )}
        </>
      ) : (
        <>
          <label style={labelStyle}>{t('tasks.form.goalType')}</label>
          <Dropdown className="dd-full" value={goalType}
            options={['certification', 'exam', 'olympiad', 'other'].map((g) => ({
              value: g, label: t(`tasks.goal.${g}` as 'tasks.goal.exam'),
            }))}
            onChange={setGoalType} />

          <label style={labelStyle}>{t('tasks.form.goalText')}</label>
          <input className="inp" style={{ width: '100%' }} value={goalText}
            onChange={(e) => setGoalText(e.target.value)}
            placeholder={t('tasks.form.goalPlaceholder')} />
          <p className="tasks-muted tasks-rec-note">{t('tasks.form.proNote')}</p>
        </>
      )}

      <label style={labelStyle}>{t('tasks.form.skills')}</label>
      <SkillChips skills={skills} onChange={setSkills} />
      <p className="tasks-muted tasks-rec-note">{t('tasks.form.skillsNote')}</p>

      <label style={labelStyle}>{t('tasks.form.due')}</label>
      <span className="native-picker">
        <span className="native-picker">
          <input className="inp" style={{ width: '100%' }} type="date" value={due} onChange={(e) => setDue(e.target.value)} />
          <span className="native-picker-icon" aria-hidden="true"><Icon name="calendar" size={16} /></span>
        </span>
        <span className="native-picker-icon" aria-hidden="true"><Icon name="calendar" size={16} /></span>
      </span>
    </Dialog>
  )
}

async function recordReview(q: TaskQuestion, answer: string, selfReport: boolean, rating: Rating) {
  const attempt = (version: number) => practiceReview(q.entry_id, {
    answer, self_report: selfReport, request_id: requestId(), version, rating,
  })
  try {
    await attempt(q.state.version)
  } catch (ex) {
    // Version conflict (answered elsewhere): refetch state and retry once.
    const fresh = await getSanitizedQuestions([q.entry_id]).catch(() => [])
    if (!fresh.length) throw ex
    await attempt(fresh[0].state.version)
  }
}

function Runner({ runner, setRunner, onExit }: {
  runner: RunnerState
  setRunner: (r: RunnerState) => void
  onExit: () => void
}) {
  const { t, lang } = useT()
  const [confirmClose, setConfirmClose] = useState(false)
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus | null>(null)
  useEffect(() => {
    getVoiceStatus().then(setVoiceStatus).catch(() => setVoiceStatus(null))
  }, [])
  const patch = (p: Partial<RunnerState>) => setRunner({ ...runner, ...p })
  const hasAnswer = (q: TaskQuestion) =>
    !!(runner.answers[q.entry_id] ?? '').trim()
    || !!runner.speakingDrafts[q.entry_id]?.blob
  const answeredCount = runner.questions.filter(hasAnswer).length

  // Per-question timing: accumulate how long each question was open.
  // Professional sessions are time-based; casual records timing too
  // for analysis but has no forced limit.
  const durationsRef = useRef<Record<number, number>>({})
  const openedRef = useRef<{ entryId: number; at: number } | null>(null)
  const [nowTick, setNowTick] = useState(Date.now())
  const isPro = runner.practiceType === 'professional' && !!runner.timeLimitMinutes
  const deadline = isPro ? runner.startedAt + (runner.timeLimitMinutes as number) * 60000 : null

  useEffect(() => {
    if (runner.phase !== 'answer') return
    const q = runner.questions[runner.idx]
    if (!q) return
    openedRef.current = { entryId: q.entry_id, at: Date.now() }
    return () => {
      const open = openedRef.current
      if (open && open.entryId === q.entry_id) {
        durationsRef.current[q.entry_id] =
          (durationsRef.current[q.entry_id] ?? 0) + (Date.now() - open.at) / 1000
        openedRef.current = null
      }
    }
  }, [runner.idx, runner.phase, runner.questions])

  useEffect(() => {
    if (runner.phase !== 'answer') return
    const id = window.setInterval(() => setNowTick(Date.now()), 500)
    return () => window.clearInterval(id)
  }, [runner.phase])

  const finishRef = useRef<((timedOut: boolean) => Promise<void>) | null>(null)
  useEffect(() => {
    if (!deadline || runner.phase !== 'answer' || runner.busy) return
    if (nowTick >= deadline) void finishRef.current?.(true)
  }, [nowTick, deadline, runner.phase, runner.busy])

  const collectDurations = (): Record<number, number> => {
    const out = { ...durationsRef.current }
    const open = openedRef.current
    if (open) {
      out[open.entryId] = (out[open.entryId] ?? 0) + (Date.now() - open.at) / 1000
      openedRef.current = null
    }
    durationsRef.current = out
    return out
  }

  // Answers are collected for the whole session; nothing is checked or
  // recorded until the last question, so no verdict leaks mid-session.
  // A professional timeout ends the session legitimately with whatever
  // was collected; unanswered graded questions count as wrong.
  const finish = async (timedOut = false) => {
    if (!timedOut) {
      const firstOpen = runner.questions.findIndex((q) => !hasAnswer(q))
      if (firstOpen >= 0) { patch({ idx: firstOpen, err: t('tasks.answerFirst') }); return }
    }
    const durations = collectDurations()
    patch({ busy: true, err: timedOut ? t('tasks.timeUp') : '', phase: 'submitting', timedOut })
    try {
      const results: ResultItem[] = []
      for (const q of runner.questions) {
        let answer = (runner.answers[q.entry_id] ?? '').trim()
        const seconds = Math.round((durations[q.entry_id] ?? 0) * 10) / 10
        const mode = runner.modes[q.entry_id] ?? ''
        if (q.question_type === 'speaking') {
          const draft = runner.speakingDrafts[q.entry_id]
          let speaking: SpeakingResult | null = null
          if (draft?.blob || answer) {
            speaking = await submitSpeaking(q.entry_id, {
              audio: draft?.blob ?? null,
              transcript: draft?.blob ? '' : answer,
              durationSeconds: draft?.duration ?? 0,
              language: lang,
              practiceType: runner.practiceType,
              goalText: runner.goalText,
            }).catch(() => null)
            if (speaking) answer = speaking.transcript
          }
          const solution = await getTaskSolution(q.entry_id).catch(() => null)
          results.push({
            q, answer, correct: null, solution, recorded: false,
            rating: null, seconds, speaking,
            mode: speaking?.mode ?? mode,
          })
          continue
        }
        if (!answer && !isMc(q)) {
          const solution = await getTaskSolution(q.entry_id).catch(() => null)
          results.push({ q, answer, correct: null, solution, recorded: false, rating: null, seconds, mode })
          continue
        }
        const { correct } = await practiceCheck(q.entry_id, answer)
        let recorded = false
        if (correct !== null) {
          await recordReview(q, answer, false, correct ? 'good' : 'again')
          recorded = true
        }
        const solution = await getTaskSolution(q.entry_id).catch(() => null)
        results.push({ q, answer, correct, solution, recorded, rating: null, seconds, mode })
      }
      if (runner.taskId) {
        await recordSessionResult(runner.taskId, {
          results: results.map((r) => ({
            entry_id: r.q.entry_id, correct: r.correct,
            seconds: r.seconds, answered: !!r.answer.trim(),
          })),
          timed_out: timedOut,
          total_seconds: Math.round((Date.now() - runner.startedAt) / 100) / 10,
        }).catch(() => null)
      }
      patch({ busy: false, phase: 'summary', results, reviewIdx: null, timedOut })
    } catch {
      patch({ busy: false, phase: 'answer', err: t('tasks.saveFail') })
    }
  }
  finishRef.current = finish

  const rateEssay = async (i: number, rating: Rating) => {
    const item = runner.results[i]
    if (!item || item.recorded || runner.busy) return
    patch({ busy: true, err: '' })
    try {
      await recordReview(item.q, item.answer, true, rating)
      // Recording the review releases the listening transcript.
      const solution = await getTaskSolution(item.q.entry_id).catch(() => item.solution)
      const results = runner.results.map((r, j) =>
        (j === i ? { ...r, recorded: true, rating, solution } : r))
      patch({ busy: false, results })
    } catch {
      patch({ busy: false, err: t('tasks.saveFail') })
    }
  }

  if (runner.phase === 'summary') {
    return (
      <Summary runner={runner} setRunner={setRunner} onExit={onExit}
        onRate={(i, r) => void rateEssay(i, r)} />
    )
  }

  const q = runner.questions[runner.idx]
  if (!q) return null
  const mc = isMc(q)
  const current = runner.answers[q.entry_id] ?? ''
  const typeLabel = q.question_type === 'listening' ? t('tasks.typeListening')
    : q.question_type === 'speaking' ? t('tasks.typeSpeaking')
    : mc ? t('tasks.typeMc') : /essay|short|uraian/i.test(q.question_type) ? t('tasks.typeEssay') : t('tasks.typeQuestion')
  const last = runner.idx + 1 >= runner.questions.length
  const progressPct = Math.round((100 * answeredCount) / Math.max(1, runner.questions.length))

  const setAnswer = (value: string) =>
    patch({ answers: { ...runner.answers, [q.entry_id]: value }, err: '' })

  const goNext = () => {
    if (!hasAnswer(q)) {
      patch({ err: q.question_type === 'speaking' ? t('tasks.voice.needAnswer') : t('tasks.answerFirst') })
      return
    }
    if (last) { void finish(); return }
    patch({ idx: runner.idx + 1, err: '' })
  }

  return (
    <div className="tasks-scroll tasks-runner">
      <div className="tasks-runner-head">
        <button className="btn-ghost small tasks-icon-btn" aria-label={t('tasks.close')} title={t('tasks.close')}
          onClick={() => (answeredCount > 0 ? setConfirmClose(true) : onExit())}>
          <Icon name="x" size={15} />
        </button>
        <span className="tasks-runner-title">{runner.title}</span>
        <span className={`tasks-meta-chip ${runner.practiceType === 'professional' ? 'tasks-kind-pro' : 'tasks-kind-casual'}`}>
          {runner.practiceType === 'professional'
            ? t('tasks.chipPro', { minutes: runner.timeLimitMinutes ?? 0 })
            : t('tasks.chipCasual', { level: runner.level ?? 'casual' })}
        </span>
        {deadline !== null && (
          <span className={`tasks-timer${deadline - nowTick < 60000 ? ' urgent' : ''}`} role="timer">
            <Icon name="clock" size={14} />
            {t('tasks.timerLeft', { time: fmtClock((deadline - nowTick) / 1000) })}
          </span>
        )}
        <span className="tasks-muted">{t('tasks.runnerOf', { current: runner.idx + 1, total: runner.questions.length })}</span>
      </div>
      {runner.practiceType === 'professional' && runner.standardBasis && (
        <p className="tasks-muted tasks-standard-basis">{t('tasks.standardBasis', { basis: runner.standardBasis })}</p>
      )}
      <div className="tasks-bar"><div className="tasks-bar-fill" style={{ width: `${progressPct}%` }} /></div>
      <p className="tasks-muted tasks-collect-note">{t('tasks.collectNote', { answered: answeredCount, total: runner.questions.length })}</p>

      <div className="tasks-q" key={q.entry_id}>
        <div className="tasks-q-type">{typeLabel}{q.difficulty ? ` · ${q.difficulty}` : ''}</div>
        <RichText className="tasks-q-text" text={q.question} />

        {q.question_type === 'listening' && (
          <ListeningPlayer q={q}
            meta={{
              sessionId: runner.sessionId,
              practiceType: runner.practiceType,
              goalText: runner.goalText,
              standardBasis: runner.standardBasis,
            }}
            mode={runner.modes[q.entry_id] ?? ''}
            onMode={(mode) => patch({ modes: { ...runner.modes, [q.entry_id]: mode } })} />
        )}

        {q.question_type === 'speaking' ? (
          <SpeakingAnswer q={q} status={voiceStatus}
            draft={runner.speakingDrafts[q.entry_id] ?? { blob: null, duration: 0, typed: current }}
            onDraft={(draft) => patch({
              speakingDrafts: { ...runner.speakingDrafts, [q.entry_id]: draft },
              answers: { ...runner.answers, [q.entry_id]: draft.typed },
              err: '',
            })}
            onMode={(mode) => patch({ modes: { ...runner.modes, [q.entry_id]: mode } })} />
        ) : mc ? (
          <div className="tasks-options">
            {Object.entries(q.options ?? {}).map(([key, text]) => (
              <button key={key} type="button"
                className={`tasks-option${current === key ? ' selected' : ''}`}
                disabled={runner.busy}
                onClick={() => setAnswer(key)}>
                <span className="tasks-option-key">{key}</span>
                <RichText className="tasks-option-text" text={text} />
              </button>
            ))}
          </div>
        ) : (
          <EssayAnswer value={current} disabled={runner.busy} onChange={setAnswer} />
        )}

        {runner.err && <p className="err">{runner.err}</p>}

        <div className="tasks-nav-row">
          <button className="btn-ghost small" disabled={runner.idx === 0 || runner.busy}
            onClick={() => patch({ idx: runner.idx - 1, err: '' })}>
            <Icon name="chevron-left" size={15} />{t('tasks.prev')}
          </button>
          <button className="btn-primary tasks-nav-next" disabled={runner.busy} onClick={goNext}>
            {runner.busy ? t('tasks.checking') : last ? t('tasks.finishReview') : t('tasks.next')}
          </button>
        </div>
      </div>

      {confirmClose && (
        <Dialog title={t('tasks.leaveTitle')} danger confirmLabel={t('tasks.leaveConfirm')}
          onCancel={() => setConfirmClose(false)} onConfirm={onExit}>
          {t('tasks.leaveBody')}
        </Dialog>
      )}
    </div>
  )
}

const PIE_COLORS = ['#d97b3f', '#4f9d69', '#4a7fb5', '#b54a6e', '#8a6fc9', '#c9a13b', '#3fa8a0', '#9c6644']

function PieChart({ slices }: { slices: Array<{ label: string; value: number; color: string }> }) {
  const total = slices.reduce((s, x) => s + x.value, 0)
  if (!total) return null
  const r = 80
  const cx = 90
  const cy = 90
  let angle = -Math.PI / 2
  const paths = slices.filter((s) => s.value > 0).map((s) => {
    const sweep = (s.value / total) * Math.PI * 2
    const start = angle
    angle += sweep
    if (sweep >= Math.PI * 2 - 0.0001) {
      return <circle key={s.label} cx={cx} cy={cy} r={r} fill={s.color} />
    }
    const x1 = cx + r * Math.cos(start)
    const y1 = cy + r * Math.sin(start)
    const x2 = cx + r * Math.cos(angle)
    const y2 = cy + r * Math.sin(angle)
    const large = sweep > Math.PI ? 1 : 0
    return (
      <path key={s.label} fill={s.color}
        d={`M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`} />
    )
  })
  return (
    <svg className="tasks-pie" viewBox="0 0 180 180" role="img"
      aria-label={slices.map((s) => `${s.label}: ${s.value}`).join(', ')}>
      {paths}
    </svg>
  )
}

function Summary({ runner, setRunner, onExit, onRate }: {
  runner: RunnerState
  setRunner: (r: RunnerState) => void
  onExit: () => void
  onRate: (i: number, rating: Rating) => void
}) {
  const { t, lang } = useT()
  const [sessionDeep, setSessionDeep] = useState<ReportAnalysis | null>(null)
  const [sessionDeepLoading, setSessionDeepLoading] = useState(false)
  const sessionSig = JSON.stringify([
    runner.title, runner.practiceType, runner.level, runner.timedOut,
    runner.results.map((r) => [r.q.entry_id, r.correct, r.rating, r.seconds, r.answer]),
  ])
  const loadSessionDeep = useCallback((force = false) => {
    setSessionDeepLoading(true)
    getSessionAnalysis({
      language: lang, force,
      title: runner.title,
      practice_type: runner.practiceType,
      level: runner.level,
      goal_text: runner.goalText,
      standard_basis: runner.standardBasis,
      timed_out: runner.timedOut,
      results: runner.results.map((r) => ({
        question: r.q.question,
        category: categoryOf(r.q, runner.title),
        correct: r.correct,
        rating: r.rating,
        seconds: r.seconds,
        answered: !!r.answer.trim(),
        answer: r.answer,
        explanation: r.solution?.explanation ?? '',
        question_type: r.q.question_type,
        speaking_score: r.speaking?.grade.score ?? null,
        speaking_feedback: r.speaking?.grade.feedback ?? '',
        mode: r.mode ?? '',
      })),
    })
      .then(setSessionDeep)
      .catch(() => setSessionDeep({
        status: 'unavailable', reason: 'failed', cached: false,
        generated_at: null, analysis: null,
      }))
      .finally(() => setSessionDeepLoading(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionSig, lang])
  useEffect(() => { loadSessionDeep() }, [loadSessionDeep])
  const patch = (p: Partial<RunnerState>) => setRunner({ ...runner, ...p })
  const results = runner.results
  const graded = results.filter((r) => r.correct !== null)
  const hits = graded.filter((r) => r.correct).length
  const score = graded.length ? Math.round((100 * hits) / graded.length) : null

  const byCategory = new Map<string, { total: number; correct: number; graded: number }>()
  for (const r of results) {
    const cat = categoryOf(r.q, runner.title)
    const row = byCategory.get(cat) ?? { total: 0, correct: 0, graded: 0 }
    row.total += 1
    if (r.correct !== null) { row.graded += 1; if (r.correct) row.correct += 1 }
    byCategory.set(cat, row)
  }
  const categories = [...byCategory.entries()]

  const slices = categories.length > 1
    ? categories.map(([label, row], i) => ({ label, value: row.total, color: PIE_COLORS[i % PIE_COLORS.length] }))
    : graded.length
      ? [
          { label: t('tasks.legendCorrect'), value: hits, color: PIE_COLORS[1] },
          { label: t('tasks.legendWrong'), value: graded.length - hits, color: PIE_COLORS[3] },
        ].filter((s) => s.value > 0)
      : categories.map(([label, row], i) => ({ label, value: row.total, color: PIE_COLORS[i % PIE_COLORS.length] }))

  const review = runner.reviewIdx !== null ? results[runner.reviewIdx] : null

  return (
    <div className="tasks-scroll tasks-runner">
      <h2 className="tasks-title">{t('tasks.summaryTitle')}</h2>
      <p className="tasks-muted">
        {score !== null
          ? t('tasks.summaryBody', { answered: results.length, score })
          : t('tasks.summaryNoScore', { answered: results.length })}
      </p>

      <div className="tasks-summary-top">
        <PieChart slices={slices} />
        <div className="tasks-summary-side">
          {score !== null && (
            <div className="tasks-score-big">
              <span className="tasks-score-num">{score}</span>
              <span className="tasks-muted">{t('tasks.scoreOf', { correct: hits, total: graded.length })}</span>
            </div>
          )}
          <ul className="tasks-legend">
            {slices.map((s) => (
              <li key={s.label}>
                <span className="tasks-legend-dot" style={{ background: s.color }} />
                <span className="tasks-legend-label">{s.label}</span>
                <span className="tasks-muted">
                  {s.value} · {Math.round((100 * s.value) / Math.max(1, results.length))}%
                </span>
              </li>
            ))}
          </ul>
          {categories.length > 1 && (
            <ul className="tasks-cat-rows">
              {categories.map(([label, row]) => (
                <li key={label}>
                  <span>{label}</span>
                  <span className="tasks-muted">
                    {row.graded
                      ? t('tasks.catScore', { correct: row.correct, total: row.graded })
                      : t('tasks.catCount', { count: row.total })}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {(() => {
        const timed = results.filter((r) => r.seconds > 0)
        if (!timed.length) return null
        const avg = timed.reduce((sum, r) => sum + r.seconds, 0) / timed.length
        const slowRight = timed.filter((r) => r.correct === true && r.seconds >= 2 * avg).length
        const fastWrong = timed.filter((r) => r.correct === false && r.seconds <= 0.5 * avg).length
        const unanswered = results.filter((r) => !r.answer.trim()).length
        return (
          <div className="tasks-timing-card">
            <h3 className="tasks-h">{t('tasks.timingTitle')}</h3>
            <p className="tasks-muted">
              {t('tasks.timingAvg', {
                seconds: Math.round(avg),
                total: fmtClock(results.reduce((sum, r) => sum + r.seconds, 0)),
              })}
            </p>
            {slowRight > 0 && <p>{t('tasks.timingSlowRight', { count: slowRight })}</p>}
            {fastWrong > 0 && <p>{t('tasks.timingFastWrong', { count: fastWrong })}</p>}
            {unanswered > 0 && <p>{t('tasks.timingUnanswered', { count: unanswered })}</p>}
            {!slowRight && !fastWrong && !unanswered && <p>{t('tasks.timingSteady')}</p>}
            {runner.practiceType === 'professional' && runner.standardBasis && (
              <p className="tasks-muted">{t('tasks.standardBasis', { basis: runner.standardBasis })}</p>
            )}
          </div>
        )
      })()}

      <div className="tasks-session-analysis">
        <div className="tasks-report-card-head">
          <h3 className="tasks-h tasks-section-h-inline">{t('tasks.sessionAnalysisTitle')}</h3>
          {sessionDeep?.generated_at && (
            <span className="tasks-muted tasks-analysis-meta">
              {t('tasks.reportAnalysisAt', { when: new Date(sessionDeep.generated_at * 1000).toLocaleString(lang === 'id' ? 'id-ID' : 'en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) })}
              {sessionDeep.cached && <> · {t('tasks.reportAnalysisCached')}</>}
              <button type="button" className="btn-ghost small" disabled={sessionDeepLoading}
                onClick={() => loadSessionDeep(true)}>
                {t('tasks.reportAnalysisRefresh')}
              </button>
            </span>
          )}
        </div>
        {sessionDeepLoading && !sessionDeep ? (
          <div className="tasks-skeleton" aria-label={t('tasks.sessionAnalysisLoading')}>
            <p className="tasks-muted" style={{ margin: 0 }}>{t('tasks.sessionAnalysisLoading')}</p>
            <div className="tasks-skeleton-line" />
            <div className="tasks-skeleton-line mid" />
            <div className="tasks-skeleton-line short" />
          </div>
        ) : sessionDeep?.analysis ? (
          <>
            {sessionDeep.status === 'unavailable' && (
              <p className="tasks-muted" style={{ marginTop: 0 }}>{t('tasks.sessionAnalysisUnavailable')}</p>
            )}
            {sessionDeep.analysis.summary && (
              <p className="tasks-analysis-summary">{sessionDeep.analysis.summary}</p>
            )}
            {(sessionDeep.analysis.strengths?.length ?? 0) > 0 && (
              <>
                <div className="tasks-analysis-sub">{t('tasks.reportStrengths')}</div>
                <ul className="tasks-report-findings">
                  {sessionDeep.analysis.strengths?.map((f, i) => (
                    <li key={i} style={{ animationDelay: `${i * 60}ms` }}>{f}</li>
                  ))}
                </ul>
              </>
            )}
            <ul className="tasks-report-findings">
              {sessionDeep.analysis.weaknesses.map((f, i) => (
                <li key={i} style={{ animationDelay: `${i * 60}ms` }}>{f}</li>
              ))}
            </ul>
            {sessionDeep.analysis.patterns.length > 0 && (
              <>
                <div className="tasks-analysis-sub">{t('tasks.reportPatterns')}</div>
                <ul className="tasks-report-findings">
                  {sessionDeep.analysis.patterns.map((f, i) => (
                    <li key={i} style={{ animationDelay: `${i * 60}ms` }}>{f}</li>
                  ))}
                </ul>
              </>
            )}
            {sessionDeep.analysis.suggestions.length > 0 && (
              <>
                <div className="tasks-analysis-sub">{t('tasks.sessionNextSteps')}</div>
                <ul className="tasks-report-findings">
                  {sessionDeep.analysis.suggestions.map((sg, i) => (
                    <li key={i} style={{ animationDelay: `${i * 60}ms` }}>
                      <strong>{sg.title}</strong>{sg.detail ? <> — {sg.detail}</> : null}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        ) : (
          <p className="tasks-muted" style={{ margin: 0 }}>{t('tasks.sessionAnalysisUnavailable')}</p>
        )}
      </div>

      <h3 className="tasks-h">{t('tasks.reviewGridTitle')}</h3>
      <div className="tasks-grid">
        {results.map((r, i) => (
          <button key={r.q.entry_id} type="button"
            className={`tasks-grid-cell ${r.correct === null ? 'essay' : r.correct ? 'ok' : 'bad'}${runner.reviewIdx === i ? ' active' : ''}`}
            aria-label={t('tasks.reviewCell', { n: i + 1 })}
            onClick={() => patch({ reviewIdx: runner.reviewIdx === i ? null : i })}>
            <span>{i + 1}</span>
            <Icon name={r.correct === null ? 'square-pen' : r.correct ? 'check' : 'x'} size={13} />
          </button>
        ))}
      </div>

      {review && runner.reviewIdx !== null && (
        <div className="tasks-review-panel" key={review.q.entry_id}>
          <div className="tasks-review-head">
            <span className="tasks-q-type">
              {t('tasks.runnerOf', { current: runner.reviewIdx + 1, total: results.length })}
              {' · '}{categoryOf(review.q, runner.title)}
            </span>
            <button className="btn-ghost small tasks-icon-btn" aria-label={t('tasks.close')} title={t('tasks.close')}
              onClick={() => patch({ reviewIdx: null })}>
              <Icon name="x" size={15} />
            </button>
          </div>
          <RichText className="tasks-q-text" text={review.q.question} />

          {isMc(review.q) && (
            <div className="tasks-options">
              {Object.entries(review.q.options ?? {}).map(([key, text]) => {
                const mine = review.answer === key
                const keyAnswer = (review.solution?.correct_answer ?? '').trim()
                const isKey = keyAnswer === key || keyAnswer.startsWith(`${key}.`) || keyAnswer.startsWith(`${key})`)
                return (
                  <div key={key}
                    className={`tasks-option tasks-option-static${mine && review.correct ? ' is-correct' : ''}${mine && !review.correct ? ' is-wrong' : ''}${!mine && isKey ? ' is-key' : ''}`}>
                    <span className="tasks-option-key">{key}</span>
                    <RichText className="tasks-option-text" text={text} />
                    {mine && <span className="tasks-option-tag">{t('tasks.yourAnswer')}</span>}
                    {!mine && isKey && <span className="tasks-option-tag">{t('tasks.correctAnswer')}</span>}
                  </div>
                )
              })}
            </div>
          )}

          {review.correct !== null ? (
            <div className={`tasks-verdict ${review.correct ? 'ok' : 'bad'}`} style={{ marginTop: 'var(--sp-3)' }}>
              <Icon name={review.correct ? 'check' : 'x'} size={16} />
              {review.correct ? t('tasks.correct') : t('tasks.wrong')}
            </div>
          ) : (
            <div className="tasks-verdict" style={{ marginTop: 'var(--sp-3)' }}>
              <Icon name="square-pen" size={16} />
              {t('tasks.selfRated')}
            </div>
          )}
          {!isMc(review.q) && (
            <div className="tasks-sol-block">
              <div className="tasks-sol-label">{t('tasks.yourAnswer')}</div>
              <RichText text={review.answer} />
            </div>
          )}
          {review.solution?.correct_answer && !isMc(review.q) && (
            <div className="tasks-sol-block">
              <div className="tasks-sol-label">{t('tasks.correctAnswer')}</div>
              <RichText text={review.solution.correct_answer} />
            </div>
          )}
          {review.seconds > 0 && (
            <p className="tasks-muted tasks-q-time">
              {t('tasks.perQuestionTime', { seconds: Math.round(review.seconds) })}
            </p>
          )}
          <div className="tasks-sol-block">
            <div className="tasks-sol-label">{t('tasks.explanation')}</div>
            {review.solution?.explanation
              ? <RichText text={review.solution.explanation} />
              : <p className="tasks-muted" style={{ margin: 0 }}>{t('tasks.noExplanation')}</p>}
          </div>

          {review.solution?.transcript && (
            <div className="tasks-sol-block tasks-voice-transcript">
              <div className="tasks-sol-label">{t('tasks.voice.transcript')}</div>
              <RichText text={review.solution.transcript} />
              {(review.solution.source?.name || review.solution.source?.license) && (
                <p className="tasks-muted tasks-voice-source">
                  {t('tasks.voice.source', {
                    name: review.solution.source.name || '-',
                    license: review.solution.source.license || '-',
                  })}
                  {review.solution.source.attribution && <> · {review.solution.source.attribution}</>}
                  {review.solution.source.url && (
                    <> · <a href={review.solution.source.url} target="_blank" rel="noreferrer">
                      {review.solution.source.url}</a></>
                  )}
                </p>
              )}
            </div>
          )}
          {review.speaking && (
            <div className="tasks-sol-block tasks-speaking-grade">
              <div className="tasks-sol-label">
                {t('tasks.voice.gradeTitle', { score: review.speaking.grade.score })}
                {review.speaking.mode === 'typed' && (
                  <span className="tasks-muted"> · {t('tasks.voice.typedNote')}</span>
                )}
              </div>
              {([
                ['gradeContent', review.speaking.grade.content],
                ['gradeFluency', review.speaking.grade.fluency],
                ['gradeVocab', review.speaking.grade.vocabulary_grammar],
              ] as const).map(([key, value]) => (
                <div key={key} className="tasks-grade-row">
                  <span>{t(`tasks.voice.${key}` as 'tasks.voice.gradeContent')}</span>
                  <span className="tasks-grade-bar">
                    <span style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
                  </span>
                  <span>{value}</span>
                </div>
              ))}
              <RichText text={review.speaking.grade.feedback} />
              {review.speaking.grade.graded_by === 'basic' && (
                <p className="tasks-muted">{t('tasks.voice.gradeBasic')}</p>
              )}
              {review.speaking.grade.strengths.length > 0 && (
                <p className="tasks-muted">
                  {t('tasks.voice.strengths')}: {review.speaking.grade.strengths.join('; ')}
                </p>
              )}
              {review.speaking.grade.improvements.length > 0 && (
                <p className="tasks-muted">
                  {t('tasks.voice.improvements')}: {review.speaking.grade.improvements.join('; ')}
                </p>
              )}
            </div>
          )}

          {review.correct === null && !review.recorded && (
            <div className="tasks-rate">
              <div className="tasks-rate-prompt">
                {review.speaking ? t('tasks.voice.agentRating') : t('tasks.ratePrompt')}
              </div>
              <div className="tasks-rate-row">
                {RATINGS.map((r) => (
                  <button key={r} className="btn-ghost small" disabled={runner.busy}
                    onClick={() => onRate(runner.reviewIdx as number, r)}>
                    {t(`tasks.rate.${r}` as 'tasks.rate.again')}
                  </button>
                ))}
              </div>
            </div>
          )}
          {runner.err && <p className="err">{runner.err}</p>}

          <div className="tasks-nav-row">
            <button className="btn-ghost small" disabled={runner.reviewIdx === 0}
              onClick={() => patch({ reviewIdx: (runner.reviewIdx as number) - 1 })}>
              <Icon name="chevron-left" size={15} />{t('tasks.prev')}
            </button>
            <button className="btn-ghost small" disabled={runner.reviewIdx + 1 >= results.length}
              onClick={() => patch({ reviewIdx: (runner.reviewIdx as number) + 1 })}>
              {t('tasks.next')}<Icon name="chevron-right" size={15} />
            </button>
          </div>
        </div>
      )}

      <button className="btn-primary small" style={{ marginTop: 'var(--sp-5)' }} onClick={onExit}>
        {t('tasks.backToList')}
      </button>
    </div>
  )
}

// ── Report ───────────────────────────────────────────────────────────
// Deep analysis comes from the agent (cached server-side per
// learning-data fingerprint); the rule-based findings below are the
// fallback when no AI provider is available. Aggregation from
// GET /api/chiron/tasks/report. Categories are derived with the same
// patterns as the session summary; themes come from task topic/title.

interface AggRow {
  name: string
  questions: number
  reviews: number
  correct: number
  wrong: number
  due: number
  mistakes: number
}

const aggAccuracy = (r: AggRow): number | null =>
  r.correct + r.wrong > 0 ? Math.round((100 * r.correct) / (r.correct + r.wrong)) : null

function ReportPage({ tasks, queue, analytics, lang, disabledCats, dueTodayCount, onReview, onNewTask, onStartTask }: {
  tasks: ChironTask[]
  queue: ReviewQueueItem[]
  disabledCats: string[]
  dueTodayCount?: number
  analytics: PracticeAnalytics | null
  lang: Lang
  onReview: () => void
  onNewTask: () => void
  onStartTask: (task: ChironTask) => void
}) {
  const { t } = useT()
  const [report, setReport] = useState<PracticeReport | null>(null)
  const [failed, setFailed] = useState(false)
  const [deep, setDeep] = useState<ReportAnalysis | null>(null)
  const [deepLoading, setDeepLoading] = useState(false)

  const loadDeep = useCallback((force = false) => {
    setDeepLoading(true)
    getReportAnalysis(lang, TZ, force)
      .then((r) => setDeep(r))
      .catch(() => setDeep({ status: 'unavailable', reason: 'failed', cached: false, generated_at: null, analysis: null }))
      .finally(() => setDeepLoading(false))
  }, [lang])

  // Opening the Report asks the backend for the deep analysis; the
  // server answers from cache unless the learning data changed.
  useEffect(() => {
    // No answers yet: the backend would only say empty, so do not
    // even ask. The cards explain instead of showing a skeleton.
    const hasAnswers = (report?.total_reviews ?? 0) > 0
      || (report?.entries ?? []).some((e) => e.review_count > 0 || e.correct > 0 || e.wrong > 0)
      || tasks.some((x) => x.score !== null || x.answered > 0)
    if (report && report.entries.length > 0 && hasAnswers) loadDeep()
  }, [report, tasks, loadDeep])

  useEffect(() => {
    let alive = true
    getPracticeReport(TZ)
      .then((r) => { if (alive) setReport(r) })
      .catch(() => { if (alive) setFailed(true) })
    return () => { alive = false }
  }, [])

  const entries = report?.entries ?? []
  const now = Date.now() / 1000
  const totalCorrect = entries.reduce((s, e) => s + e.correct, 0)
  const totalWrong = entries.reduce((s, e) => s + e.wrong, 0)
  const accuracy = totalCorrect + totalWrong > 0
    ? Math.round((100 * totalCorrect) / (totalCorrect + totalWrong)) : null
  // Due counts match the review session: snoozed, excluded, and
  // category-off questions are not counted as due work.
  const isActiveDue = (e: ReportEntry) =>
    e.due_at !== null && e.due_at <= now && !e.excluded
    && !(e.snoozed_until && e.snoozed_until > now)
    && !disabledCats.includes(categoryOfText(e.question_type, e.question, e.has_options, e.task_title || e.topic))
  const dueCount = entries.filter(isActiveDue).length

  const aggregate = (keyOf: (e: ReportEntry) => string): AggRow[] => {
    const map = new Map<string, AggRow>()
    for (const e of entries) {
      const name = keyOf(e)
      const row = map.get(name) ?? { name, questions: 0, reviews: 0, correct: 0, wrong: 0, due: 0, mistakes: 0 }
      row.questions += 1
      row.reviews += e.review_count
      row.correct += e.correct
      row.wrong += e.wrong
      if (isActiveDue(e)) row.due += 1
      if (e.is_mistake) row.mistakes += 1
      map.set(name, row)
    }
    return [...map.values()].sort((a, b) => b.questions - a.questions)
  }

  const themes = aggregate((e) => e.topic || e.task_title || e.material_title || t('tasks.reportUntitledTheme'))
  const categories = aggregate((e) =>
    categoryOfText(e.question_type, e.question, e.has_options, e.task_title || e.topic))
  const gradedCats = categories.filter((c) => aggAccuracy(c) !== null)
  const weakestCat = gradedCats.length
    ? [...gradedCats].sort((a, b) => (aggAccuracy(a) ?? 100) - (aggAccuracy(b) ?? 100))[0] : null
  const strongestCat = gradedCats.length > 1
    ? [...gradedCats].sort((a, b) => (aggAccuracy(b) ?? 0) - (aggAccuracy(a) ?? 0))[0] : null
  const gradedThemes = themes.filter((x) => aggAccuracy(x) !== null)
  const weakestTheme = gradedThemes.length
    ? [...gradedThemes].sort((a, b) => (aggAccuracy(a) ?? 100) - (aggAccuracy(b) ?? 100))[0] : null
  const missed = entries.filter((e) => e.is_mistake)
  const mostMissed = missed.length
    ? [...missed].sort((a, b) => (b.wrong + b.lapses) - (a.wrong + a.lapses))[0] : null
  const scoredTasks = tasks.filter((x) => x.score !== null)
  const recent = (report?.daily_accuracy ?? []).slice(-14)
  const recentGraded = recent.reduce((s, d) => s + d.graded, 0)
  const recentCorrect = recent.reduce((s, d) => s + d.correct, 0)
  const totalReviews = report?.total_reviews ?? analytics?.totals.reviews ?? 0
  const noAnswers = entries.length > 0 && totalReviews === 0
    && totalCorrect + totalWrong === 0 && scoredTasks.length === 0
    && !entries.some((e) => e.review_count > 0)
  const analysisEmpty = noAnswers || deep?.status === 'empty'
  const firstReadyTask = tasks.find((x) => x.entry_ids.length > 0
    && x.status !== 'failed' && x.status !== 'generating')

  const findings: string[] = []
  if (weakestCat) findings.push(t('tasks.reportWeakCategory', {
    name: weakestCat.name, pct: aggAccuracy(weakestCat) ?? 0,
    correct: weakestCat.correct, wrong: weakestCat.wrong, total: weakestCat.questions,
  }))
  if (weakestTheme && weakestTheme.name !== weakestCat?.name) findings.push(t('tasks.reportWeakTheme', {
    name: weakestTheme.name, pct: aggAccuracy(weakestTheme) ?? 0,
    correct: weakestTheme.correct, wrong: weakestTheme.wrong,
  }))
  if (mostMissed) findings.push(t('tasks.reportMissed', {
    count: missed.length, question: mostMissed.question.slice(0, 90),
  }))
  if (dueCount > 0) findings.push(t('tasks.reportDueFinding', { count: dueCount }))
  if (strongestCat && strongestCat.name !== weakestCat?.name) findings.push(t('tasks.reportStrong', {
    name: strongestCat.name, pct: aggAccuracy(strongestCat) ?? 0,
  }))

  const suggestions: Array<{ text: string; action?: 'review' | 'new' }> = []
  if (dueCount > 0) suggestions.push({ text: t('tasks.reportSuggestReview', { count: dueCount }), action: 'review' })
  if (weakestCat) suggestions.push({ text: t('tasks.reportSuggestWeak', { name: weakestCat.name }), action: 'new' })
  if (weakestTheme) suggestions.push({ text: t('tasks.reportSuggestTheme', { name: weakestTheme.name }), action: 'new' })
  if (entries.length < 20) suggestions.push({ text: t('tasks.reportSuggestNew', { count: entries.length }), action: 'new' })
  if (!suggestions.length) suggestions.push({ text: t('tasks.reportSuggestKeep') })

  const rowMeta = (r: AggRow) => {
    const pct = aggAccuracy(r)
    return (
      <>
        <span>{t('tasks.reportThemeMeta', { questions: r.questions, reviews: r.reviews })}</span>
        <span>{pct !== null
          ? t('tasks.reportAccuracyOf', { pct, correct: r.correct, wrong: r.wrong })
          : t('tasks.reportNoGrade')}</span>
        {r.due > 0 && <span>{t('tasks.reportDueCount', { count: r.due })}</span>}
      </>
    )
  }

  return (
    <div className="tasks-scroll tasks-report">
      <div className="tasks-head tasks-home-head">
        <div>
          <h2 className="tasks-title">{t('tasks.historyTitle')}</h2>
          <p className="tasks-muted tasks-home-sub">{t('tasks.reportSub')}</p>
        </div>
        <div className="tasks-head-actions">
          <button className="btn-ghost small"
            onClick={() => void downloadPracticeExport('md', TZ, lang)}>
            <Icon name="download" size={15} />{t('tasks.export.md')}
          </button>
          <button className="btn-ghost small"
            onClick={() => void downloadPracticeExport('csv', TZ, lang)}>
            <Icon name="download" size={15} />{t('tasks.export.csv')}
          </button>
        </div>
      </div>
      <StreakCard streak={report?.streak ?? null} />
      {report?.speaking && report.speaking.attempts > 0 && (
        <section className="tasks-report-card tasks-speaking-report">
          <div className="tasks-report-card-head">
            <h3 className="tasks-section-h tasks-section-h-inline">
              <Icon name="mic" size={15} /> {t('tasks.report.speaking')}
            </h3>
          </div>
          <p className="tasks-muted">
            {t('tasks.report.speakingMeta', {
              attempts: report.speaking.attempts,
              average: report.speaking.avg_score ?? 0,
              latest: report.speaking.latest_score ?? 0,
            })}
          </p>
          {([
            ['gradeContent', report.speaking.avg_content],
            ['gradeFluency', report.speaking.avg_fluency],
            ['gradeVocab', report.speaking.avg_vocabulary_grammar],
          ] as const).map(([key, value]) => value !== null && value !== undefined && (
            <div key={key} className="tasks-grade-row">
              <span>{t(`tasks.voice.${key}` as 'tasks.voice.gradeContent')}</span>
              <span className="tasks-grade-bar">
                <span style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
              </span>
              <span>{value}</span>
            </div>
          ))}
        </section>
      )}

      {!report && !failed ? <p className="tasks-muted">{t('tasks.loading')}</p>
        : entries.length === 0 ? (
          <div className="tasks-empty">
            <span className="tasks-empty-icon"><Icon name="bar-chart-3" size={26} /></span>
            <p className="tasks-muted">{t('tasks.reportNoData')}</p>
            <button className="btn-primary small" onClick={onNewTask}>
              <Icon name="plus" size={15} />{t('tasks.new')}
            </button>
          </div>
        ) : (
          <div className="tasks-bento">
            <div className="tasks-stats tasks-bento-stats">
              <div className="tasks-stat">
                <span className="tasks-stat-num">{entries.length}</span>
                <span className="tasks-stat-label">{t('tasks.statBank')}</span>
              </div>
              <div className="tasks-stat">
                <span className="tasks-stat-num">{totalReviews}</span>
                <span className="tasks-stat-label">{t('tasks.statReviews')}</span>
              </div>
              <div className="tasks-stat">
                <span className="tasks-stat-num">{accuracy !== null ? `${accuracy}%` : '–'}</span>
                <span className="tasks-stat-label">{t('tasks.reportAccuracy')}</span>
              </div>
              <button type="button" className="tasks-stat" onClick={onReview}>
                <span className="tasks-stat-num">{dueTodayCount ?? dueCount}</span>
                <span className="tasks-stat-label">{t('tasks.statDue')}</span>
              </button>
            </div>

            {totalReviews > 0 && totalReviews < 20 && (
              <p className="tasks-muted tasks-report-early tasks-bento-wide">{t('tasks.reportEarly', { reviews: totalReviews })}</p>
            )}

            {analytics && analytics.totals.reviews > 0 && (
              <section className="tasks-report-card tasks-bento-activity" style={{ animationDelay: '60ms' }}>
                <div className="tasks-report-card-head">
                  <h3 className="tasks-section-h tasks-section-h-inline">{t('tasks.reportActivity')}</h3>
                  {recentGraded > 0 && (
                    <span className="tasks-muted">
                      {t('tasks.reportTrend', { pct: Math.round((100 * recentCorrect) / recentGraded), graded: recentGraded })}
                    </span>
                  )}
                </div>
                <DailyBars daily={analytics.daily.slice(-14)} lang={lang} />
              </section>
            )}

              <section className="tasks-report-card tasks-bento-themes" style={{ animationDelay: '120ms' }}>
                <div className="tasks-report-card-head">
                  <h3 className="tasks-section-h tasks-section-h-inline">{t('tasks.reportThemes')}</h3>
                </div>
                <ul className="tasks-report-rows">
                  {themes.map((r) => (
                    <li key={r.name}>
                      <div className="tasks-report-row-main">
                        <span className="tasks-report-row-name">{r.name}</span>
                        <span className="tasks-report-row-meta">{rowMeta(r)}</span>
                      </div>
                      {aggAccuracy(r) !== null && (
                        <div className="tasks-bar tasks-report-bar">
                          <div className="tasks-bar-fill" style={{ width: `${aggAccuracy(r)}%` }} />
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </section>

              <section className="tasks-report-card tasks-bento-categories" style={{ animationDelay: '180ms' }}>
                <div className="tasks-report-card-head">
                  <h3 className="tasks-section-h tasks-section-h-inline">{t('tasks.reportCategories')}</h3>
                </div>
                <div className="tasks-report-cat-top">
                  <PieChart slices={categories.map((c, i) => ({
                    label: c.name, value: c.questions, color: PIE_COLORS[i % PIE_COLORS.length],
                  }))} />
                  <ul className="tasks-legend">
                    {categories.map((c, i) => (
                      <li key={c.name}>
                        <span className="tasks-legend-dot" style={{ background: PIE_COLORS[i % PIE_COLORS.length] }} />
                        <span className="tasks-legend-label">{c.name}</span>
                        <span className="tasks-muted">{c.questions} · {Math.round((100 * c.questions) / Math.max(1, entries.length))}%</span>
                      </li>
                    ))}
                  </ul>
                </div>
                <ul className="tasks-report-rows">
                  {categories.map((r) => (
                    <li key={r.name}>
                      <div className="tasks-report-row-main">
                        <span className="tasks-report-row-name">{r.name}</span>
                        <span className="tasks-report-row-meta">{rowMeta(r)}</span>
                      </div>
                      {aggAccuracy(r) !== null && (
                        <div className="tasks-bar tasks-report-bar">
                          <div className="tasks-bar-fill" style={{ width: `${aggAccuracy(r)}%` }} />
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </section>

            {scoredTasks.length > 0 && (
              <section className="tasks-report-card tasks-bento-scores" style={{ animationDelay: '240ms' }}>
                <div className="tasks-report-card-head">
                  <h3 className="tasks-section-h tasks-section-h-inline">{t('tasks.reportScores')}</h3>
                </div>
                <ul className="tasks-report-rows">
                  {scoredTasks.map((task) => (
                    <li key={task.id}>
                      <div className="tasks-report-row-main">
                        <span className="tasks-report-row-name">{task.title}</span>
                        <span className="tasks-report-row-meta">
                          <span>{task.topic || task.document_title}</span>
                          <span>{t('tasks.reportScoreMeta', { answered: task.answered, total: task.total_questions || task.count })}</span>
                        </span>
                      </div>
                      <span className="tasks-report-score">{task.score}</span>
                      <button type="button" className="btn-ghost small" onClick={() => onStartTask(task)}>
                        {t('tasks.reviewAgain')}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}

              <section className="tasks-report-card tasks-bento-findings" style={{ animationDelay: '300ms' }}>
                <div className="tasks-report-card-head">
                  <h3 className="tasks-section-h tasks-section-h-inline">{t('tasks.reportFindings')}</h3>
                  {deep?.status === 'ok' && deep.generated_at && (
                    <span className="tasks-muted tasks-analysis-meta">
                      {t('tasks.reportAnalysisAt', { when: new Date(deep.generated_at * 1000).toLocaleString(lang === 'id' ? 'id-ID' : 'en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) })}
                      {deep.cached && <> · {t('tasks.reportAnalysisCached')}</>}
                      <button type="button" className="btn-ghost small" disabled={deepLoading}
                        onClick={() => loadDeep(true)}>
                        {t('tasks.reportAnalysisRefresh')}
                      </button>
                    </span>
                  )}
                </div>
                {analysisEmpty ? (
                  <>
                    <p className="tasks-muted" style={{ marginTop: 0 }}>{t('tasks.reportAnalysisNoAnswers')}</p>
                    <button type="button" className="btn-primary small tasks-report-action"
                      onClick={() => firstReadyTask ? onStartTask(firstReadyTask) : onNewTask()}>
                      {firstReadyTask ? t('tasks.reportStartFirst') : t('tasks.reportActionNew')}
                    </button>
                  </>
                ) : deepLoading && !deep ? (
                  <div className="tasks-skeleton" aria-label={t('tasks.reportAnalysisLoading')}>
                    <p className="tasks-muted" style={{ margin: 0 }}>{t('tasks.reportAnalysisLoading')}</p>
                    <div className="tasks-skeleton-line" />
                    <div className="tasks-skeleton-line mid" />
                    <div className="tasks-skeleton-line short" />
                  </div>
                ) : deep?.status === 'ok' && deep.analysis ? (
                  <>
                    {deep.analysis.summary && <p className="tasks-analysis-summary">{deep.analysis.summary}</p>}
                    {(deep.analysis.strengths?.length ?? 0) > 0 && (
                      <>
                        <div className="tasks-analysis-sub">{t('tasks.reportStrengths')}</div>
                        <ul className="tasks-report-findings">
                          {deep.analysis.strengths?.map((f, i) => (
                            <li key={i} style={{ animationDelay: `${i * 60}ms` }}>{f}</li>
                          ))}
                        </ul>
                      </>
                    )}
                    <ul className="tasks-report-findings">
                      {deep.analysis.weaknesses.map((f, i) => (
                        <li key={i} style={{ animationDelay: `${i * 60}ms` }}>{f}</li>
                      ))}
                    </ul>
                    {deep.analysis.patterns.length > 0 && (
                      <>
                        <div className="tasks-analysis-sub">{t('tasks.reportPatterns')}</div>
                        <ul className="tasks-report-findings">
                          {deep.analysis.patterns.map((f, i) => (
                            <li key={i} style={{ animationDelay: `${i * 60}ms` }}>{f}</li>
                          ))}
                        </ul>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    {deep?.status === 'unavailable' && (
                      <p className="tasks-muted" style={{ marginTop: 0 }}>{t('tasks.reportAnalysisUnavailable')}</p>
                    )}
                    <ul className="tasks-report-findings">
                      {findings.map((f, i) => (
                        <li key={i} style={{ animationDelay: `${i * 60}ms` }}>{f}</li>
                      ))}
                    </ul>
                  </>
                )}
              </section>
              <section className="tasks-report-card tasks-bento-suggestions" style={{ animationDelay: '360ms' }}>
                <div className="tasks-report-card-head">
                  <h3 className="tasks-section-h tasks-section-h-inline">{t('tasks.reportSuggestions')}</h3>
                </div>
                {analysisEmpty ? (
                  <>
                    <p className="tasks-muted" style={{ marginTop: 0 }}>{t('tasks.reportSuggestionsNoAnswers')}</p>
                    <button type="button" className="btn-primary small tasks-report-action"
                      onClick={() => firstReadyTask ? onStartTask(firstReadyTask) : onNewTask()}>
                      {firstReadyTask ? t('tasks.reportStartFirst') : t('tasks.reportActionNew')}
                    </button>
                  </>
                ) : deepLoading && !deep ? (
                  <div className="tasks-skeleton" aria-label={t('tasks.reportAnalysisLoading')}>
                    <div className="tasks-skeleton-line" />
                    <div className="tasks-skeleton-line mid" />
                    <div className="tasks-skeleton-line short" />
                  </div>
                ) : deep?.status === 'ok' && deep.analysis ? (
                  <ul className="tasks-report-findings">
                    {deep.analysis.suggestions.map((s, i) => (
                      <li key={i} style={{ animationDelay: `${i * 60}ms` }}>
                        <span><strong>{s.title}</strong>{s.detail ? <> — {s.detail}</> : null}</span>
                        {s.action === 'review' && queue.length > 0 && (
                          <button type="button" className="btn-primary small tasks-report-action" onClick={onReview}>
                            {t('tasks.reportActionReview')}
                          </button>
                        )}
                        {s.action === 'new' && (
                          <button type="button" className="btn-ghost small tasks-report-action" onClick={onNewTask}>
                            {t('tasks.reportActionNew')}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <ul className="tasks-report-findings">
                    {suggestions.map((s, i) => (
                      <li key={i} style={{ animationDelay: `${i * 60}ms` }}>
                        <span>{s.text}</span>
                        {s.action === 'review' && queue.length > 0 && (
                          <button type="button" className="btn-primary small tasks-report-action" onClick={onReview}>
                            {t('tasks.reportActionReview')}
                          </button>
                        )}
                        {s.action === 'new' && (
                          <button type="button" className="btn-ghost small tasks-report-action" onClick={onNewTask}>
                            {t('tasks.reportActionNew')}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
          </div>
        )}
    </div>
  )
}

// Essay answer with formula help: insert patterns at the cursor and a
// live RichText preview once the answer contains a $...$ formula.
// Visual formula editor for essay answers. The learner types plain
// text and uses the toolbar for subscripts, superscripts, reaction
// arrows, and symbols; everything renders as a real formula in the
// answer area itself. Behind the scenes the answer is serialized to
// the same text/LaTeX form as before ($_{2}$, $^{2}$, unicode
// symbols) so grading and the final review render unchanged, and
// older answers stored as $...$ LaTeX open rendered, not raw.

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// Stored text -> editor HTML. Math spans lose their dollar signs and
// TeX commands become the visual elements the learner sees.
function answerToHtml(value: string): string {
  const renderMath = (tex: string): string => {
    let out = ''
    let i = 0
    while (i < tex.length) {
      if (tex.startsWith('\\rightarrow', i)) { out += ' → '; i += 11; continue }
      if (tex.startsWith('\\to', i)) { out += ' → '; i += 3; continue }
      if (tex.startsWith('\\times', i)) { out += ' × '; i += 6; continue }
      if (tex.startsWith('\\div', i)) { out += ' ÷ '; i += 4; continue }
      if (tex.startsWith('\\sqrt', i)) { out += '√'; i += 5; continue }
      if (tex.startsWith('\\pi', i)) { out += 'π'; i += 3; continue }
      const sub = /^_\{([^}]*)\}/.exec(tex.slice(i)) ?? /^_(\S)/.exec(tex.slice(i))
      if (sub) { out += `<sub>${escapeHtml(sub[1])}</sub>`; i += sub[0].length; continue }
      const sup = /^\^\{([^}]*)\}/.exec(tex.slice(i)) ?? /^\^(\S)/.exec(tex.slice(i))
      if (sup) { out += `<sup>${escapeHtml(sup[1])}</sup>`; i += sup[0].length; continue }
      if (tex[i] === '{' || tex[i] === '}') { i++; continue }
      if (tex[i] === '\\') {
        const cmd = /^\\[a-zA-Z]+/.exec(tex.slice(i))
        if (cmd) { i += cmd[0].length; continue }
      }
      out += escapeHtml(tex[i])
      i++
    }
    return out
  }
  let html = ''
  let rest = value
  for (;;) {
    const match = /\$\$?([^$]+)\$\$?/.exec(rest)
    if (!match) { html += escapeHtml(rest).replace(/\n/g, '<br>'); break }
    html += escapeHtml(rest.slice(0, match.index)).replace(/\n/g, '<br>')
    html += renderMath(match[1])
    rest = rest.slice(match.index + match[0].length)
  }
  return html
}

// Editor DOM -> stored text. Sub/superscripts serialize back to
// $_{...}$ / $^{...}$ so RichText renders them in the final review;
// everything else stays plain text with unicode symbols.
function serializeAnswer(root: HTMLElement): string {
  let out = ''
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) { out += node.textContent ?? ''; return }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as HTMLElement
    const tag = el.tagName.toLowerCase()
    if (tag === 'br') { out += '\n'; return }
    if (tag === 'sub' || tag === 'sup') {
      const inner = (el.textContent ?? '').trim()
      if (inner) out += tag === 'sub' ? `$_{${inner}}$` : `$^{${inner}}$`
      return
    }
    const block = tag === 'div' || tag === 'p'
    if (block && out && !out.endsWith('\n')) out += '\n'
    el.childNodes.forEach(walk)
    if (block && !out.endsWith('\n')) out += '\n'
  }
  root.childNodes.forEach(walk)
  return out.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+\n/g, '\n').trim()
}

function EssayAnswer({ value, disabled, onChange }: {
  value: string
  disabled: boolean
  onChange: (value: string) => void
}) {
  const { t } = useT()
  const ref = useRef<HTMLDivElement | null>(null)
  const [empty, setEmpty] = useState(!value.trim())

  // The editor DOM is the source of truth while typing; it is only
  // rewritten when the stored value changes from outside (switching
  // questions, restored session state) and differs from what is on
  // screen, so delete-all-then-retype can never lose the rendering.
  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (serializeAnswer(el) !== value) {
      el.innerHTML = answerToHtml(value)
    }
    setEmpty(!value.trim())
  }, [value])

  const emit = () => {
    const el = ref.current
    if (!el) return
    const next = serializeAnswer(el)
    setEmpty(!next)
    onChange(next)
  }

  const exec = (command: string, arg?: string) => {
    const el = ref.current
    if (!el || disabled) return
    el.focus()
    document.execCommand(command, false, arg)
    emit()
  }

  const tools: Array<{ label: string; title: string; run: () => void }> = [
    { label: 'x₂', title: t('tasks.formulaSub'), run: () => exec('subscript') },
    { label: 'x²', title: t('tasks.formulaSuper'), run: () => exec('superscript') },
    { label: '→', title: t('tasks.formulaArrow'), run: () => exec('insertText', ' → ') },
    ...['+', '=', '×', '÷', '√', 'π', '°'].map((sym) => ({
      label: sym, title: sym, run: () => exec('insertText', ` ${sym} `),
    })),
  ]

  return (
    <div className="tasks-essay-wrap">
      <div className="tasks-formula-bar" role="toolbar" aria-label={t('tasks.formulaInsert')}>
        {tools.map((tool) => (
          <button key={tool.label} type="button" className="tasks-formula-btn"
            title={tool.title} aria-label={tool.title} disabled={disabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={tool.run}>
            {tool.label}
          </button>
        ))}
      </div>
      <div ref={ref} className={`inp tasks-essay-editor${empty ? ' is-empty' : ''}`}
        contentEditable={!disabled} suppressContentEditableWarning
        role="textbox" aria-multiline="true" aria-label={t('tasks.answerPlaceholder')}
        data-placeholder={t('tasks.answerPlaceholder')}
        onInput={emit}
        onPaste={(e) => {
          e.preventDefault()
          const text = e.clipboardData.getData('text/plain')
          document.execCommand('insertText', false, text)
        }} />
      <p className="tasks-muted tasks-formula-hint">{t('tasks.formulaHint')}</p>
    </div>
  )
}
