import { liveQuery } from 'dexie'
import { db } from '@/db/db'
import { useSettings, type Settings } from '@/stores/settings'
import { useGCal } from '@/gcal/gcal'
import { syncNow, useSync } from './sync'

/**
 * Settings follow your account: a "meta-settings" row (synced like any other record)
 * holds AI keys, work hours, pomodoro, reminders, look, templates and Google Calendar
 * choices. The last device to change a setting wins. A fresh device with untouched
 * defaults never overwrites what another device saved — it only downloads.
 * (Supabase URL/key can't live here: they are needed to reach the account.)
 */
const ROW_ID = 'meta-settings'
const AT_KEY = 'mwa-prefs-at'

const SETTINGS_KEYS = ['theme', 'accent', 'workHours', 'bufferPct', 'autoSchedule', 'maxBlockMin', 'ai', 'pomodoro', 'dailyGoalMin', 'reminders', 'focusGuard', 'templates'] as const
const GCAL_KEYS = ['clientId', 'selected', 'exportEnabled', 'exportCalendarId'] as const

type Prefs = { settings: Partial<Settings>; gcal: Record<string, unknown> }

const getAt = () => Number(localStorage.getItem(AT_KEY) ?? 0) || 0
const setAt = (n: number) => localStorage.setItem(AT_KEY, String(n))

function collect(): Prefs {
  const s = useSettings.getState()
  const g = useGCal.getState()
  return {
    settings: Object.fromEntries(SETTINGS_KEYS.map((k) => [k, s[k]])) as Partial<Settings>,
    gcal: Object.fromEntries(GCAL_KEYS.map((k) => [k, g[k]])),
  }
}

let applying = false
function apply(p: Prefs) {
  applying = true
  try {
    if (p.settings) useSettings.getState().set(p.settings)
    if (p.gcal) {
      const { clientId, ...rest } = p.gcal as { clientId?: string }
      useGCal.getState().set({ ...rest, ...(clientId && !useGCal.getState().clientId ? { clientId } : {}) } as never)
    }
  } finally {
    applying = false
  }
}

async function write(at: number) {
  // written straight to the table so updatedAt is the time of the change (last change wins)
  await db.journal.put({ id: ROW_ID, date: 'meta', prefs: collect(), updatedAt: at, deleted: 0, dirty: 1 } as never)
  void syncNow()
}

/** A device that was set up before this feature: its settings count as real, but older than any later change */
function hasOwnSetup() {
  const s = useSettings.getState()
  return Object.values(s.ai.keys ?? {}).some(Boolean) || useGCal.getState().selected.length > 0
}

let started = false
export function startPrefsSync() {
  if (started) return
  started = true
  if (!getAt() && hasOwnSetup()) setAt(1)

  // after each sync: upload ours if newer, or take the account's if newer
  let lastSync = 0
  useSync.subscribe(async (st) => {
    if (st.status !== 'idle' || !st.lastSync || st.lastSync === lastSync) return
    lastSync = st.lastSync
    const row = (await db.journal.get(ROW_ID)) as { updatedAt: number; prefs?: Prefs; dirty: 0 | 1 } | undefined
    const at = getAt()
    if (row?.prefs && row.updatedAt > at) {
      apply(row.prefs)
      setAt(row.updatedAt)
    } else if (at > 0 && (!row || row.updatedAt < at)) await write(at)
  })

  // a change pulled from another device while the app is open
  liveQuery(() => db.journal.get(ROW_ID)).subscribe((row) => {
    const r = row as { updatedAt: number; prefs?: Prefs; dirty: 0 | 1 } | undefined
    if (r?.prefs && !r.dirty && r.updatedAt > getAt()) {
      apply(r.prefs)
      setAt(r.updatedAt)
    }
  })

  // your own changes on this device
  let t: ReturnType<typeof setTimeout> | undefined
  const onChange = () => {
    if (applying) return
    clearTimeout(t)
    t = setTimeout(() => {
      const now = Date.now()
      setAt(now)
      void write(now)
    }, 1500)
  }
  const pick = () => JSON.stringify(collect())
  let prev = pick()
  const check = () => {
    const cur = pick()
    if (cur !== prev) {
      prev = cur
      onChange()
    }
  }
  useSettings.subscribe(check)
  useGCal.subscribe(check)
}
