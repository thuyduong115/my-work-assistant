import Dexie, { type EntityTable } from 'dexie'
import type { Course, Habit, HabitLog, Journal, Project, Role, Task, TimeEntry, TableName, Base } from './types'

export interface Snapshot {
  sid?: number
  rowId: string
  at: number
  /** why it was taken: 'edit' | 'sync' | 'merge' | 'restore' */
  reason: string
  data: Record<string, unknown>
}

export class AppDB extends Dexie {
  roles!: EntityTable<Role, 'id'>
  projects!: EntityTable<Project, 'id'>
  tasks!: EntityTable<Task, 'id'>
  timeEntries!: EntityTable<TimeEntry, 'id'>
  habits!: EntityTable<Habit, 'id'>
  habitLogs!: EntityTable<HabitLog, 'id'>
  journal!: EntityTable<Journal, 'id'>
  courses!: EntityTable<Course, 'id'>
  /** local-only history of bullet-journal days (never synced) */
  snapshots!: EntityTable<Snapshot, 'sid'>

  constructor() {
    super('my-work-assistant')
    this.version(1).stores({
      roles: 'id, dirty, updatedAt',
      projects: 'id, roleId, dirty, updatedAt',
      tasks: 'id, projectId, roleId, parentId, status, deadline, dirty, updatedAt',
      timeEntries: 'id, taskId, start, dirty, updatedAt',
      habits: 'id, dirty, updatedAt',
      habitLogs: 'id, habitId, date, dirty, updatedAt',
    })
    this.version(2).stores({ journal: 'id, date, dirty, updatedAt' })
    this.version(3).stores({ courses: 'id, status, dirty, updatedAt' })
    this.version(4).stores({ snapshots: '++sid, rowId, at' })
  }
}

export const db = new AppDB()

type Listener = () => void
const listeners = new Set<Listener>()
/** Fires after any local write (used by the sync engine) */
export function onLocalChange(fn: Listener) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
function notify() {
  listeners.forEach((l) => l())
}

interface Rows {
  roles: Role
  projects: Project
  tasks: Task
  timeEntries: TimeEntry
  habits: Habit
  habitLogs: HabitLog
  journal: Journal
  courses: Course
}
type Row<T extends TableName> = Rows[T]

/** Insert or patch a record, marking it dirty for sync */
export async function put<T extends TableName>(table: T, rec: Partial<Row<T>> & { id: string }) {
  const t = db[table] as unknown as EntityTable<Base & Record<string, unknown>, 'id'>
  const existing = await t.get(rec.id)
  const next = { ...(existing ?? { deleted: 0 }), ...rec, updatedAt: Date.now(), dirty: 1 } as Base &
    Record<string, unknown>
  if (table === 'journal' && existing) await snapshotDay(existing, next, 'edit')
  await t.put(next)
  notify()
  return next as unknown as Row<T>
}

export async function putMany<T extends TableName>(table: T, recs: (Partial<Row<T>> & { id: string })[]) {
  const t = db[table] as unknown as EntityTable<Base & Record<string, unknown>, 'id'>
  await db.transaction('rw', t, async () => {
    for (const rec of recs) {
      const existing = await t.get(rec.id)
      await t.put({ ...(existing ?? { deleted: 0 }), ...rec, updatedAt: Date.now(), dirty: 1 } as Base &
        Record<string, unknown>)
    }
  })
  notify()
}

/** Soft delete (so deletions sync) */
export async function remove(table: TableName, id: string) {
  const t = db[table] as unknown as EntityTable<Base, 'id'>
  await t.update(id, { deleted: 1, dirty: 1, updatedAt: Date.now() })
  notify()
}

export const DEFAULT_ROLE_ID = 'role-personal'

/** First-run seed. Old updatedAt so that remote edits/deletions always win. */
export async function seed() {
  if (localStorage.getItem('mwa-seeded')) return
  const now = Date.now()
  const base = { updatedAt: 1, deleted: 0 as const, dirty: 1 as const }
  if (!(await db.roles.get(DEFAULT_ROLE_ID))) {
    await db.roles.put({ id: DEFAULT_ROLE_ID, name: 'Cá nhân', color: '#8b5cf6', icon: '🌸', description: 'Cuộc sống, sức khoẻ, học tập cá nhân', ...base })
  }
  const habits: [string, string, string, string][] = [
    ['habit-water', 'Uống đủ 2L nước', '💧', '#06b6d4'],
    ['habit-read', 'Đọc sách 20 phút', '📚', '#f97316'],
    ['habit-move', 'Vận động 30 phút', '🏃', '#22c55e'],
  ]
  for (const [i, [id, name, icon, color]] of habits.entries()) {
    if (!(await db.habits.get(id)))
      await db.habits.put({ id, name, icon, color, target: 1, days: [0, 1, 2, 3, 4, 5, 6], createdAt: now, order: i, ...base })
  }
  localStorage.setItem('mwa-seeded', '1')
  notify()
}

/* ---------- bullet-journal day history (local, never synced) ---------- */

const LISTS = ['blocks', 'bullets', 'studies'] as const
const itemIds = (row: Record<string, unknown> | undefined) => new Set(LISTS.flatMap((k) => ((row?.[k] as { id: string }[] | undefined) ?? []).map((x) => x.id)))
const hasContent = (row: Record<string, unknown>) => itemIds(row).size > 0 || ['score', 'mood', 'note', 'win', 'title'].some((k) => row[k] !== undefined)

/**
 * Keep the previous version of a bullet-journal day before it changes — always when the
 * change drops blocks/bullets/study sessions, otherwise at most every 10 minutes. Up to
 * 60 versions per day are kept on this device.
 */
export async function snapshotDay(prev: Record<string, unknown>, next: Record<string, unknown> | undefined, reason: string) {
  const id = String(prev.id ?? '')
  if (!id.startsWith('j-') || prev.deleted || !hasContent(prev)) return
  const before = itemIds(prev)
  const after = itemIds(next)
  const drops = [...before].some((x) => !after.has(x))
  const last = await db.snapshots.where('rowId').equals(id).last()
  if (!drops && last && Date.now() - last.at < 10 * 60_000) return
  const data = { ...prev }
  delete data.dirty
  if (last && JSON.stringify(last.data) === JSON.stringify(data)) return
  await db.snapshots.add({ rowId: id, at: Date.now(), reason, data })
  const all = await db.snapshots.where('rowId').equals(id).sortBy('at')
  if (all.length > 60) await db.snapshots.bulkDelete(all.slice(0, all.length - 60).map((x) => x.sid!))
}
