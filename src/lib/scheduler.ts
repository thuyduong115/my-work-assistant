import { addDays, getDay } from 'date-fns'
import type { PlanBlock, Task, TimeEntry } from '@/db/types'
import { parseSlots } from '@/stores/settings'
import { dayKey, fromDayKey, hhmmToMin, minToHHMM } from './utils'

const PRIORITY_W = { urgent: 4, high: 3, medium: 2, low: 1 } as const
const HORIZON_DAYS = 60
const MIN_CHUNK = 25

export interface ScheduleOptions {
  workHours: Record<number, string>
  maxBlockMin: number
  bufferPct: number
  now?: Date
  /** fixed busy time (e.g. Google Calendar events) */
  busy?: PlanBlock[]
  /** most minutes of task work to plan on one day (default 300) */
  dailyCapMin?: number
  /** most different tasks to plan on one day (default 4) */
  maxTasksPerDay?: number
  /** break between consecutive blocks (default 10) */
  breakMin?: number
  /** projects that are paused or done: their tasks are not planned */
  skipProjects?: Set<string>
  /** days whose existing plan is kept as is (today, once it has a plan); nothing new goes there */
  frozenDays?: Set<string>
}

export interface ScheduleResult {
  plans: Map<string, PlanBlock[]>
  risks: { taskId: string; shortMin: number }[]
  factor: number
}

export function actualMinutes(entries: TimeEntry[]) {
  const m = new Map<string, number>()
  for (const e of entries) if (e.taskId) m.set(e.taskId, (m.get(e.taskId) ?? 0) + (e.end - e.start) / 60000)
  return m
}

/** How much longer than estimated you usually take (learned from history) */
export function calibrationFactor(tasks: Task[], actual: Map<string, number>) {
  let est = 0
  let act = 0
  for (const t of tasks) {
    const a = actual.get(t.id)
    if (t.status === 'done' && a && a > 5 && t.estimateMin > 0) {
      est += t.estimateMin
      act += a
    }
  }
  if (est < 120) return 1
  return Math.min(2, Math.max(0.8, act / est))
}

/** Tasks that get scheduled/listed: top-level only — sub-steps live inside their parent */
export function topTasks(tasks: Task[]) {
  return tasks.filter((t) => !t.parentId && !t.deleted)
}

/** Remaining estimate: open sub-steps' estimates when the task has sub-steps, else its own */
export function remainingEstimate(t: Task, all: Task[], actual: Map<string, number>) {
  const subs = all.filter((c) => c.parentId === t.id && !c.deleted)
  if (!subs.length) return t.estimateMin - (actual.get(t.id) ?? 0)
  const open = subs.filter((c) => c.status !== 'done')
  return open.reduce((s, c) => s + c.estimateMin - (actual.get(c.id) ?? 0), 0) - (actual.get(t.id) ?? 0) * (open.length / subs.length)
}

type Interval = [number, number]

/** A far-off task waits until it has "owed" this much work before getting a session */
const SESSION_MIN = 45
const ENERGY_RANK = { high: 0, undefined: 1, low: 2 } as Record<string, number>

interface Job {
  task: Task
  /** minutes still to plan */
  rem: number
  /** earliest day it may be planned */
  from: string
  /** day to finish by (deadline minus buffer), or null */
  target: string | null
  hard: string | null
  /** pace owed but not yet planned (for far-off tasks) */
  debt: number
  weight: number
  blocks: PlanBlock[]
}

/**
 * Deadline-paced planner.
 *
 * 1. Free time per day = work hours minus Google events, pinned blocks and fixed-time tasks.
 * 2. Each day gets at most `dailyCapMin` of task work and `maxTasksPerDay` different tasks;
 *    unused free time stays free.
 * 3. Tasks with a deadline are ranked by pressure = minutes left / free minutes left before the
 *    deadline. Each gets its fair share for the day (minutes left / days left); small shares
 *    accumulate as "debt" and become a session once they reach ~45 min, so far-off work is
 *    spread out instead of crammed into the next free hours. Tight tasks (pressure ≥ 0.5) or
 *    tasks close to their deadline get more.
 * 4. Spare capacity goes first to the tightest deadline tasks, then to at most one task
 *    without a deadline (by priority, times postponed, age).
 * 5. Within a day, focus-heavy tasks take the earliest/longest slots; blocks are at most
 *    `maxBlockMin` long with a break in between.
 */
export function schedule(all: Task[], entries: TimeEntry[], opts: ScheduleOptions): ScheduleResult {
  const now = opts.now ?? new Date()
  const today = dayKey(now)
  const nowMin = Math.ceil((now.getHours() * 60 + now.getMinutes()) / 5) * 5
  const actual = actualMinutes(entries)
  const factor = calibrationFactor(all, actual)
  const cap = opts.dailyCapMin ?? 300
  const maxTasks = opts.maxTasksPerDay ?? 4
  const gap = opts.breakMin ?? 10
  const maxBlock = Math.max(MIN_CHUNK, opts.maxBlockMin)

  // free intervals per day
  const free = new Map<string, Interval[]>()
  const days: string[] = []
  for (let i = 0; i < HORIZON_DAYS; i++) {
    const d = addDays(now, i)
    const k = dayKey(d)
    days.push(k)
    let slots = parseSlots(opts.workHours[getDay(d)] ?? '')
    if (i === 0) slots = slots.map(([a, b]) => [Math.max(a, nowMin), b] as Interval).filter(([a, b]) => b - a >= MIN_CHUNK)
    free.set(k, slots)
  }
  const used = new Map<string, number>() // task minutes already on a day (fixed / pinned)
  const occupy = (date: string, start: number, len: number) => {
    const iv = free.get(date)
    if (!iv) return
    const out: Interval[] = []
    for (const [a, b] of iv) {
      const s = start
      const e = start + len
      if (e <= a || s >= b) out.push([a, b])
      else {
        if (s > a) out.push([a, s])
        if (e < b) out.push([e, b])
      }
    }
    free.set(date, out.filter(([a, b]) => b - a >= 5))
  }
  const freeMin = (d: string) => (free.get(d) ?? []).reduce((s, [a, b]) => s + b - a, 0)

  for (const b of opts.busy ?? []) if (b.date >= today) occupy(b.date, hhmmToMin(b.start), b.min)

  const open = topTasks(all).filter((t) => t.status !== 'done' && !(t.projectId && opts.skipProjects?.has(t.projectId)))
  for (const t of open)
    if (t.pinned && t.plan?.length)
      for (const b of t.plan) {
        if (b.date < today) continue
        occupy(b.date, hhmmToMin(b.start), b.min)
        used.set(b.date, (used.get(b.date) ?? 0) + b.min)
      }

  const plans = new Map<string, PlanBlock[]>()
  const risks: ScheduleResult['risks'] = []
  const remainingOf = (t: Task) => Math.max(MIN_CHUNK, Math.round(remainingEstimate(t, all, actual) * factor))

  // tasks with a chosen time: one fixed block at that time, before everything else
  const flexible: Task[] = []
  for (const t of open) {
    if (t.pinned && t.plan?.length) continue
    if (t.scheduledDate && t.scheduledTime && t.scheduledDate >= today) {
      const len = Math.min(8 * 60, remainingOf(t))
      occupy(t.scheduledDate, hhmmToMin(t.scheduledTime), len)
      used.set(t.scheduledDate, (used.get(t.scheduledDate) ?? 0) + len)
      plans.set(t.id, [{ date: t.scheduledDate, start: t.scheduledTime, min: len }])
    } else flexible.push(t)
  }

  const frozen = opts.frozenDays ?? new Set<string>()
  const jobs: Job[] = flexible.map((t) => {
    const hard = t.deadline ?? null
    const early = hard && opts.bufferPct > 0 && hard > dayKey(addDays(now, 2)) ? dayKey(addDays(fromDayKey(hard), -1)) : hard
    // blocks already on a frozen day stay exactly where they are
    const kept = (t.plan ?? []).filter((b) => frozen.has(b.date) && b.date >= today)
    for (const b of kept) {
      occupy(b.date, hhmmToMin(b.start), b.min)
      used.set(b.date, (used.get(b.date) ?? 0) + b.min)
    }
    return {
      task: t,
      rem: Math.max(0, remainingOf(t) - kept.reduce((s, b) => s + b.min, 0)),
      from: t.scheduledDate && t.scheduledDate > today ? t.scheduledDate : today,
      target: early,
      hard,
      debt: 0,
      weight: PRIORITY_W[t.priority] + Math.min(t.postponeCount || 0, 4) * 0.5,
      blocks: [...kept],
    }
  })

  const dayCap = (d: string) => Math.max(0, Math.min(cap - (used.get(d) ?? 0), freeMin(d)))
  // free task minutes from day index i up to (and including) day `until`
  const capacityUntil = (i: number, until: string) => {
    let sum = 0
    for (let k = i; k < days.length && days[k] <= until; k++) sum += dayCap(days[k])
    return sum
  }
  const workDaysUntil = (i: number, until: string) => {
    let n = 0
    for (let k = i; k < days.length && days[k] <= until; k++) if (dayCap(days[k]) >= MIN_CHUNK) n++
    return n
  }

  for (let i = 0; i < days.length; i++) {
    const d = days[i]
    let left = frozen.has(d) ? 0 : dayCap(d)
    if (left < MIN_CHUNK) {
      for (const j of jobs) if (j.target && j.rem > 0 && j.from <= d && d <= j.target) j.debt += j.rem / Math.max(1, workDaysUntil(i, j.target))
      continue
    }
    const alloc = new Map<Job, number>()
    const give = (j: Job, min: number) => {
      let m = Math.min(min, j.rem, left)
      // never leave a crumb (< 25 min) for another day: take it all, or leave a real block
      const rest = j.rem - m
      if (rest > 0 && rest < MIN_CHUNK) m = j.rem <= left ? j.rem : j.rem - MIN_CHUNK
      if (m < Math.min(MIN_CHUNK, j.rem)) return 0
      alloc.set(j, (alloc.get(j) ?? 0) + m)
      j.rem -= m
      left -= m
      return m
    }

    const ready = jobs.filter((j) => j.rem > 0 && j.from <= d)
    const dated = ready
      .filter((j) => j.target)
      .map((j) => {
        const overdue = d > j.target!
        const capAhead = overdue ? 0 : capacityUntil(i, j.target!)
        const daysLeft = overdue ? 1 : Math.max(1, workDaysUntil(i, j.target!))
        return { j, pressure: overdue ? 10 + j.rem / 60 : j.rem / Math.max(1, capAhead), share: j.rem / daysLeft, daysLeft }
      })
      .sort((a, b) => b.pressure - a.pressure || b.j.weight - a.j.weight)

    // 1. today's fair share of every deadline task (small shares wait as debt)
    for (const x of dated) {
      if (alloc.size >= maxTasks || left < MIN_CHUNK) {
        x.j.debt += x.share
        continue
      }
      x.j.debt += x.share
      // close to the deadline (≤ 3 working days, or already tight): finish it early, in real blocks
      const soon = x.daysLeft <= 3 || d > x.j.target!
      const due = soon || x.pressure >= 0.5 || x.daysLeft <= Math.ceil(x.j.rem / maxBlock) + 1
      if (x.j.debt < SESSION_MIN && !due) continue
      // one task never takes more than ~3 blocks of a day, so others still move
      const want = Math.min(maxBlock * 3, soon ? x.j.rem : due ? Math.max(x.share, Math.min(x.j.rem, maxBlock)) : x.j.debt)
      const got = give(x.j, Math.max(MIN_CHUNK, Math.round(want / 5) * 5))
      x.j.debt = Math.max(0, x.j.debt - got)
    }
    // 2. spare time: tight deadline tasks first (bounded per task), then one task without a deadline
    for (const x of dated) {
      if (left < MIN_CHUNK) break
      if (x.pressure < 0.35 || (!alloc.has(x.j) && alloc.size >= maxTasks)) continue
      const already = alloc.get(x.j) ?? 0
      give(x.j, Math.min(maxBlock * 2 - already, x.j.rem))
    }
    if (left >= MIN_CHUNK && alloc.size < maxTasks) {
      const undated = ready
        .filter((j) => !j.target && !alloc.has(j))
        .sort((a, b) => b.weight - a.weight || a.task.createdAt - b.task.createdAt)[0]
      if (undated) give(undated, Math.min(maxBlock, undated.rem))
    }

    // 3. place the day's work: focus-heavy and most pressing first, into the earliest slots
    // overdue first, then focus-heavy, then by deadline
    const late = (j: Job) => (j.target && j.target < d ? 0 : 1)
    const order = [...alloc.entries()].sort(
      (a, b) =>
        late(a[0]) - late(b[0]) ||
        (ENERGY_RANK[String(a[0].task.energy)] ?? 1) - (ENERGY_RANK[String(b[0].task.energy)] ?? 1) ||
        (a[0].target ?? '9').localeCompare(b[0].target ?? '9'),
    )
    let cursor = 0
    for (const [j, minutes] of order) {
      let todo = minutes
      while (todo >= Math.min(MIN_CHUNK, minutes)) {
        const len0 = Math.min(todo, maxBlock)
        const slot = (free.get(d) ?? []).find(([a, b]) => b - Math.max(a, cursor) >= Math.min(len0, MIN_CHUNK) && b > cursor)
        if (!slot) break
        const start = Math.max(slot[0], cursor)
        const len = Math.min(len0, slot[1] - start)
        j.blocks.push({ date: d, start: minToHHMM(start), min: len })
        occupy(d, start, len + gap)
        cursor = start + len + gap
        todo -= len
      }
      j.rem += todo // whatever didn't fit goes back
    }

    for (const j of jobs) if (j.hard && d === j.hard && j.rem > 0 && !risks.some((r) => r.taskId === j.task.id)) risks.push({ taskId: j.task.id, shortMin: j.rem })
  }

  for (const j of jobs) {
    j.blocks.sort((a, b) => (a.date + a.start < b.date + b.start ? -1 : 1))
    plans.set(j.task.id, j.blocks)
    if (j.hard && j.rem > 0 && !risks.some((r) => r.taskId === j.task.id)) risks.push({ taskId: j.task.id, shortMin: j.rem })
  }
  return { plans, risks, factor }
}
