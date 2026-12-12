import { DEFAULT_GOOGLE_CLIENT_ID } from '@/config'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { addDays } from 'date-fns'
import { db, put } from '@/db/db'
import { dayKey, hhmmToMin } from '@/lib/utils'
import type { JournalBlock, PlanBlock } from '@/db/types'
import { useSettings } from '@/stores/settings'

/** Google Calendar integration — 100% in the browser via Google Identity Services */

const SCOPES = 'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly'
const API = 'https://www.googleapis.com/calendar/v3'
const PULL_PAST_DAYS = 7
const PULL_FUTURE_DAYS = 60
const PUSH_DAYS = 30

export interface GEvent {
  id: string
  calendarId: string
  title: string
  start: number
  end: number
  allDay: boolean
  /** YYYY-MM-DD for all-day events */
  date?: string
  endDate?: string
  color: string
  link?: string
}

export interface GCalendar {
  id: string
  summary: string
  color: string
  primary?: boolean
  canWrite: boolean
}

interface GState {
  clientId: string
  connected: boolean
  email?: string
  calendars: GCalendar[]
  /** calendars whose events are imported */
  selected: string[]
  /** push task plan blocks as events */
  exportEnabled: boolean
  exportCalendarId: string
  events: GEvent[]
  lastSync?: number
  /** what the last sync wrote to Google */
  lastPush?: PushStats
  status: 'idle' | 'syncing' | 'error' | 'need-auth'
  error?: string
  set: (p: Partial<Omit<GState, 'set'>>) => void
}

export const useGCal = create<GState>()(
  persist(
    (set) => ({
      clientId: DEFAULT_GOOGLE_CLIENT_ID,
      connected: false,
      calendars: [],
      selected: [],
      exportEnabled: true,
      exportCalendarId: 'primary',
      events: [],
      status: 'idle',
      set: (p) => set(p),
    }),
    {
      name: 'mwa-gcal',
      partialize: (s) => ({ ...s, status: 'idle' as const, error: undefined }),
      merge: (persisted, current) => {
        const m = { ...current, ...(persisted as object) }
        // the built-in client replaces an older one saved here (the previous client was deleted)
        if (current.clientId && m.clientId !== current.clientId) m.clientId = current.clientId
        return m
      },
    },
  ),
)

// ---------- auth ----------

interface TokenResponse {
  access_token?: string
  expires_in?: number
  error?: string
  error_description?: string
}
interface TokenClient {
  requestAccessToken: (o?: { prompt?: string }) => void
  callback: (r: TokenResponse) => void
}
declare global {
  interface Window {
    google?: { accounts: { oauth2: { initTokenClient: (c: { client_id: string; scope: string; hint?: string; callback: (r: TokenResponse) => void; error_callback?: (e: { type: string; message?: string }) => void }) => TokenClient; revoke: (t: string, cb?: () => void) => void } } }
  }
}

let gisLoading: Promise<void> | null = null
function loadGis() {
  if (window.google?.accounts?.oauth2) return Promise.resolve()
  gisLoading ??= new Promise((res, rej) => {
    const s = document.createElement('script')
    s.src = 'https://accounts.google.com/gsi/client'
    s.async = true
    s.onload = () => res()
    s.onerror = () => {
      gisLoading = null
      rej(new Error('Không tải được Google Sign-In (kiểm tra mạng / trình chặn quảng cáo).'))
    }
    document.head.appendChild(s)
  })
  return gisLoading
}

const TOKEN_KEY = 'mwa-gcal-token'
function cachedToken(): string | null {
  try {
    const t = JSON.parse(localStorage.getItem(TOKEN_KEY) ?? 'null') as { token: string; exp: number } | null
    return t && t.exp > Date.now() + 60_000 ? t.token : null
  } catch {
    return null
  }
}

/** Get an access token. Interactive = may open Google's popup (must follow a click). */
export async function getToken(interactive: boolean): Promise<string> {
  const c = cachedToken()
  if (c) return c
  if (!interactive) {
    useGCal.getState().set({ status: 'need-auth' })
    throw new Error('NEED_AUTH')
  }
  const { clientId } = useGCal.getState()
  if (!clientId) throw new Error('Chưa nhập Google OAuth Client ID (Cài đặt → Google Calendar).')
  await loadGis()
  return new Promise((resolve, reject) => {
    const client = window.google!.accounts.oauth2.initTokenClient({
      client_id: clientId.trim(),
      scope: SCOPES,
      // pre-selects the connected account so renewing is one click
      hint: useGCal.getState().email,
      callback: (r) => {
        if (r.error || !r.access_token)
          return reject(
            new Error(
              r.error === 'access_denied'
                ? 'Google từ chối quyền truy cập. Nếu ứng dụng OAuth đang ở chế độ "Testing": Google Cloud → OAuth consent screen → Test users → thêm email của bạn.'
                : r.error_description || r.error || 'Google từ chối đăng nhập',
            ),
          )
        localStorage.setItem(TOKEN_KEY, JSON.stringify({ token: r.access_token, exp: Date.now() + (r.expires_in ?? 3600) * 1000 }))
        resolve(r.access_token)
      },
      error_callback: (e) =>
        reject(
          new Error(
            e.type === 'popup_closed'
              ? 'Bạn đã đóng cửa sổ đăng nhập Google.'
              : e.type === 'popup_failed_to_open'
                ? 'Trình duyệt chặn cửa sổ đăng nhập Google — cho phép popup cho trang này (biểu tượng ở cuối thanh địa chỉ) rồi thử lại.'
                : e.message || e.type,
          ),
        ),
    })
    client.requestAccessToken({ prompt: useGCal.getState().connected ? '' : 'consent' })
  })
}

async function api<T>(path: string, init: RequestInit = {}, interactive = false): Promise<T> {
  const token = await getToken(interactive)
  const res = await fetch(API + path, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) } })
  if (res.status === 401) {
    localStorage.removeItem(TOKEN_KEY)
    useGCal.getState().set({ status: 'need-auth' })
    throw new Error('NEED_AUTH')
  }
  if (res.status === 204) return undefined as T
  const j = await res.json().catch(() => ({}))
  if (!res.ok) {
    const msg: string = j?.error?.message ?? `HTTP ${res.status}`
    if (/has not been used|disabled/i.test(msg)) throw new Error('Chưa bật Google Calendar API trong Google Cloud project. ' + msg)
    throw new Error(msg)
  }
  return j as T
}

export async function connect() {
  await getToken(true)
  const s = useGCal.getState()
  const r = await api<{ items: { id: string; summary: string; backgroundColor?: string; primary?: boolean; accessRole: string }[] }>('/users/me/calendarList?minAccessRole=reader')
  const calendars: GCalendar[] = r.items.map((c) => ({ id: c.id, summary: c.summary, color: c.backgroundColor ?? '#4285f4', primary: c.primary, canWrite: ['owner', 'writer'].includes(c.accessRole) }))
  const primary = calendars.find((c) => c.primary)
  s.set({
    connected: true,
    email: primary?.id,
    calendars,
    selected: s.selected.length ? s.selected.filter((id) => calendars.some((c) => c.id === id)) : primary ? [primary.id] : [],
    status: 'idle',
    error: undefined,
  })
  await syncGcal(true)
}

export function disconnect() {
  const t = cachedToken()
  if (t) window.google?.accounts.oauth2.revoke(t)
  localStorage.removeItem(TOKEN_KEY)
  useGCal.getState().set({ connected: false, events: [], calendars: [], email: undefined, status: 'idle' })
}

// ---------- pull ----------

interface ApiEvent {
  id: string
  status?: string
  summary?: string
  htmlLink?: string
  description?: string
  start: { dateTime?: string; date?: string }
  end: { dateTime?: string; date?: string }
  transparency?: string
  colorId?: string
  extendedProperties?: { private?: Record<string, string> }
}

async function pullEvents() {
  const s = useGCal.getState()
  const timeMin = addDays(new Date(), -PULL_PAST_DAYS).toISOString()
  const timeMax = addDays(new Date(), PULL_FUTURE_DAYS).toISOString()
  const out: GEvent[] = []
  // our log events that lost their hidden marker (recognised by the description we write)
  const orphans: { calId: string; e: ApiEvent }[] = []
  for (const calId of s.selected) {
    const cal = s.calendars.find((c) => c.id === calId)
    let pageToken: string | undefined
    do {
      const q = new URLSearchParams({ timeMin, timeMax, singleEvents: 'true', orderBy: 'startTime', maxResults: '250', ...(pageToken ? { pageToken } : {}) })
      const r = await api<{ items: ApiEvent[]; nextPageToken?: string }>(`/calendars/${encodeURIComponent(calId)}/events?${q}`)
      for (const e of r.items) {
        if (e.status === 'cancelled' || e.extendedProperties?.private?.mwa) continue // skip events the app wrote (any version)
        if (/My Work Assistant/.test(e.description ?? '')) {
          if (e.start.dateTime && !(e.summary ?? '').startsWith('✅')) orphans.push({ calId, e })
          continue
        }
        const allDay = !!e.start.date
        out.push({
          id: e.id,
          calendarId: calId,
          title: e.summary ?? '(Không tiêu đề)',
          start: allDay ? new Date(e.start.date + 'T00:00').getTime() : new Date(e.start.dateTime!).getTime(),
          end: allDay ? new Date(e.end.date + 'T00:00').getTime() : new Date(e.end.dateTime!).getTime(),
          allDay,
          date: e.start.date,
          endDate: e.end.date,
          color: cal?.color ?? '#4285f4',
          link: e.htmlLink,
        })
      }
      pageToken = r.nextPageToken
    } while (pageToken)
  }
  s.set({ events: out })
  if (orphans.length) await adoptOrphans(orphans)
}

/**
 * Work-log events written by the app but missing their marker: they really happened, so put
 * them back into the bullet journal as "Làm việc" blocks and re-mark them so the log manages
 * them again (no duplicates on the next push).
 */
async function adoptOrphans(orphans: { calId: string; e: ApiEvent }[]) {
  const map = new Map<string, ApiEvent>()
  for (const { calId, e } of orphans) {
    const date = dayKey(new Date(e.start.dateTime!))
    const key = `blk:${date}:g-${e.id}`
    map.set(key, e)
    await api(`/calendars/${encodeURIComponent(calId)}/events/${e.id}`, { method: 'PATCH', body: JSON.stringify({ extendedProperties: { private: { mwa: '2', key } } }) }).catch(() => undefined)
  }
  await restoreBlocksFromGoogle(map)
}

// ---------- push ----------


function toRFC(date: string, min: number) {
  const d = new Date(`${date}T00:00`)
  d.setMinutes(min)
  return d.toISOString()
}

const LOG_DAYS = 30

/**
 * Google Calendar as a log of time actually spent working (last 30 days):
 * - every "Làm việc" (work) block you put on a bullet-journal day, titled with its label
 * - every timer session on a task, merged when the same task continues within 10 minutes,
 *   titled "<Project>: <Task>" whether or not the task is finished
 * Older events made by the app (planned "✅" blocks, finished-task entries) are removed.
 */
/** All events the app wrote with a given marker version in a time window */
async function listOwn(cal: string, marker: string, timeMin: string, timeMax: string) {
  const out: ApiEvent[] = []
  let pageToken: string | undefined
  do {
    const q = new URLSearchParams({ privateExtendedProperty: `mwa=${marker}`, timeMin, timeMax, singleEvents: 'true', showDeleted: 'false', maxResults: '250', ...(pageToken ? { pageToken } : {}) })
    const r = await api<{ items: ApiEvent[]; nextPageToken?: string }>(`/calendars/${cal}/events?${q}`)
    out.push(...r.items.filter((e) => e.status !== 'cancelled'))
    pageToken = r.nextPageToken
  } while (pageToken)
  return out
}

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`

/** Put back journal "Làm việc" blocks that still exist as our Google events but were lost locally */
async function restoreBlocksFromGoogle(have: Map<string, ApiEvent>) {
  const byDay = new Map<string, JournalBlock[]>()
  for (const [key, e] of have) {
    const m = /^blk:(\d{4}-\d{2}-\d{2}):(.+)$/.exec(key)
    if (!m || !e.start.dateTime || !e.end.dateTime) continue
    const [, date, id] = m
    const start = new Date(e.start.dateTime)
    const end = new Date(e.end.dateTime)
    const list = byDay.get(date) ?? []
    list.push({ id, kind: 'work', label: e.summary ?? 'Làm việc', start: hhmm(start), end: dayKey(end) > date ? '24:00' : hhmm(end) })
    byDay.set(date, list)
  }
  let restored = 0
  for (const [date, blocks] of byDay) {
    const j = await db.journal.get(`j-${date}`)
    const live = j && !j.deleted ? j : undefined
    const known = new Set([...(live?.blocks ?? []).map((b) => b.id), ...(live?.removed ?? [])])
    const missing = blocks.filter((b) => !known.has(b.id))
    if (!missing.length) continue
    await put('journal', { id: `j-${date}`, date, blocks: [...(live?.blocks ?? []), ...missing].sort((a, b) => (a.start < b.start ? -1 : 1)) })
    restored += missing.length
  }
  return restored
}

export interface PushStats {
  created: number
  updated: number
  deleted: number
  at: number
}

async function pushPlan(): Promise<PushStats | undefined> {
  const s = useGCal.getState()
  if (!s.exportEnabled) return
  const cal = encodeURIComponent(s.exportCalendarId || 'primary')
  const since = Date.now() - LOG_DAYS * 86_400_000
  const sinceDay = dayKey(new Date(since))
  const tasks = new Map((await db.tasks.toArray()).filter((t) => !t.deleted).map((t) => [t.id, t]))
  const projects = new Map((await db.projects.toArray()).filter((p) => !p.deleted).map((p) => [p.id, p.name]))
  const want = new Map<string, { title: string; start: string; end: string; taskId?: string; note: string }>()
  const iso = (ms: number) => new Date(ms).toISOString()

  let crossDeleted = 0
  // the log lives in ONE calendar: remove our events from any other writable calendar
  // (left there when the target calendar was changed, or by a device set to another one)
  const target = s.exportCalendarId || 'primary'
  const targetIds = new Set([target, ...(target === 'primary' ? s.calendars.filter((c) => c.primary).map((c) => c.id) : [])])
  for (const c of s.calendars.filter((c) => c.canWrite && !targetIds.has(c.id) && !(c.primary && target === 'primary'))) {
    const other = encodeURIComponent(c.id)
    for (const marker of ['2', '1'])
      for (const e of await listOwn(other, marker, iso(Date.now() - 120 * 86_400_000), addDays(new Date(), 120).toISOString()).catch(() => [] as ApiEvent[])) {
        await api(`/calendars/${other}/events/${e.id}`, { method: 'DELETE' }).catch(() => undefined)
        crossDeleted++
      }
  }

  const have = new Map<string, ApiEvent>()
  for (const e of await listOwn(cal, '2', iso(since - 86_400_000), addDays(new Date(), PUSH_DAYS + 1).toISOString())) have.set(e.extendedProperties?.private?.key ?? e.id, e)

  // 0. a "Làm việc" event whose block vanished from the journal without being deleted there
  //    (e.g. overwritten by a stale device) is put back into the journal, not removed from Google
  await restoreBlocksFromGoogle(have)

  // 1. work blocks from the bullet journal
  for (const j of await db.journal.toArray()) {
    if (j.deleted || !j.id.startsWith('j-') || j.date < sinceDay) continue
    for (const b of j.blocks ?? []) {
      if (b.kind !== 'work') continue
      want.set(`blk:${j.date}:${b.id}`, { title: b.label || 'Làm việc', start: toRFC(j.date, hhmmToMin(b.start)), end: toRFC(j.date, hhmmToMin(b.end)), note: 'Khối "Làm việc" trong Bullet Journal' })
    }
  }

  // 2. timer sessions, per task (sub-steps count toward their parent)
  const top = (id: string) => {
    let t = tasks.get(id)
    while (t?.parentId && tasks.get(t.parentId)) t = tasks.get(t.parentId)
    return t
  }
  const entries = (await db.timeEntries.toArray()).filter((e) => !e.deleted && e.taskId && e.end > since && e.end - e.start >= 60_000).sort((a, b) => a.start - b.start)
  const spans = new Map<string, [number, number][]>()
  for (const e of entries) {
    const t = top(e.taskId!)
    if (!t) continue
    const list = spans.get(t.id) ?? []
    const last = list[list.length - 1]
    if (last && e.start - last[1] <= 10 * 60_000) last[1] = Math.max(last[1], e.end)
    else list.push([e.start, e.end])
    spans.set(t.id, list)
  }
  for (const [taskId, list] of spans) {
    const t = tasks.get(taskId)!
    const title = t.projectId && projects.get(t.projectId) ? `${projects.get(t.projectId)}: ${t.title}` : t.title
    for (const [a, b] of list)
      want.set(`log:${taskId}:${a}`, { title, start: iso(a), end: iso(b), taskId, note: `Đếm giờ ${Math.round((b - a) / 60_000)} phút${t.status === 'done' ? ' · task đã xong' : ''}` })
  }

  const stats: PushStats = { created: 0, updated: 0, deleted: crossDeleted, at: Date.now() }

  // events from earlier app versions (marker mwa=1: planned "✅" blocks, finished-task entries):
  // remove them all, over a wide window. New events use mwa=2, which old versions never see.
  for (const e of await listOwn(cal, '1', iso(Date.now() - 120 * 86_400_000), addDays(new Date(), 120).toISOString())) {
    await api(`/calendars/${cal}/events/${e.id}`, { method: 'DELETE' })
    stats.deleted++
  }

  for (const [key, e] of have) {
    const w = want.get(key)
    if (!w || e.colorId) {
      await api(`/calendars/${cal}/events/${e.id}`, { method: 'DELETE' })
      have.delete(key)
      stats.deleted++
    } else if (e.summary !== w.title || new Date(e.start.dateTime ?? 0).toISOString() !== new Date(w.start).toISOString() || new Date(e.end.dateTime ?? 0).toISOString() !== new Date(w.end).toISOString())
    {
      await api(`/calendars/${cal}/events/${e.id}`, { method: 'PATCH', body: JSON.stringify({ summary: w.title, start: { dateTime: w.start }, end: { dateTime: w.end } }) })
      stats.updated++
    }
  }
  for (const [key, w] of want) {
    if (have.has(key)) continue
    await api(`/calendars/${cal}/events`, {
      method: 'POST',
      body: JSON.stringify({
        summary: w.title,
        description: `${w.note}\nGhi lại bởi My Work Assistant — https://thuyduong115.github.io/my-work-assistant/`,
        start: { dateTime: w.start },
        end: { dateTime: w.end },
        reminders: { useDefault: false, overrides: [] },
        extendedProperties: { private: { mwa: '2', key, ...(w.taskId ? { taskId: w.taskId } : {}) } },
      }),
    })
    stats.created++
  }
  return stats
}

let running: Promise<void> | null = null
/** Pull Google events, then push task blocks. Non-interactive unless asked. */
export function syncGcal(interactive = false): Promise<void> {
  const s = useGCal.getState()
  if (!s.connected) return Promise.resolve()
  if (running) return running
  running = (async () => {
    s.set({ status: 'syncing', error: undefined })
    try {
      if (interactive) await getToken(true)
      await pullEvents()
      // re-plan around the fresh busy time before pushing blocks back to Google
      const { runSchedule } = await import('@/lib/autoSchedule')
      if (useSettings.getState().autoSchedule) await runSchedule()
      const pushed = await pushPlan()
      useGCal.getState().set({ status: 'idle', lastSync: Date.now(), ...(pushed ? { lastPush: pushed } : {}) })
    } catch (e) {
      const msg = (e as Error).message
      useGCal.getState().set(msg === 'NEED_AUTH' ? { status: 'need-auth' } : { status: 'error', error: msg })
    } finally {
      running = null
    }
  })()
  return running
}

/** Google events overlapping a given day (for calendar views / scheduler) */
export function eventsOn(events: GEvent[], k: string) {
  const start = new Date(`${k}T00:00`).getTime()
  const end = start + 86_400_000
  return events.filter((e) => e.start < end && e.end > start)
}

/** Busy intervals per day in minutes from midnight (timed events only) */
export function busyBlocks(events: GEvent[]): PlanBlock[] {
  const out: PlanBlock[] = []
  for (const e of events) {
    if (e.allDay) continue
    const s = new Date(e.start)
    const k = dayKey(s)
    const startMin = s.getHours() * 60 + s.getMinutes()
    const min = Math.min((e.end - e.start) / 60000, 24 * 60 - startMin)
    out.push({ date: k, start: `${String(Math.floor(startMin / 60)).padStart(2, '0')}:${String(startMin % 60).padStart(2, '0')}`, min })
  }
  return out
}
