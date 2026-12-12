import { useEffect } from 'react'
import { create } from 'zustand'
import { db, putMany } from '@/db/db'
import { useProjects, useTasks } from '@/db/hooks'
import type { Task } from '@/db/types'
import { useSettings } from '@/stores/settings'
import { schedule } from './scheduler'
import { addDays } from 'date-fns'
import { dayKey } from './utils'
import { busyBlocks, useGCal } from '@/gcal/gcal'

interface RiskState {
  risks: { taskId: string; shortMin: number }[]
  factor: number
  lastRun?: number
}
export const useSchedule = create<RiskState>(() => ({ risks: [], factor: 1 }))

const samePlan = (a?: Task['plan'], b?: Task['plan']) => JSON.stringify(a ?? []) === JSON.stringify(b ?? [])

/**
 * Plan the next few days. Today's plan is frozen once it exists (only `force`, the
 * "Xếp lịch tự động" button, reshuffles it); new work goes to tomorrow onward and
 * nothing is placed beyond `planDays`. Risks still look at the whole horizon.
 */
export async function runSchedule(opts: { force?: boolean } = {}) {
  const tasks = (await db.tasks.toArray()).filter((t) => !t.deleted)
  const entries = (await db.timeEntries.toArray()).filter((e) => !e.deleted)
  const s = useSettings.getState()
  const today = dayKey()
  const last = dayKey(addDays(new Date(), Math.max(1, s.planDays ?? 3)))
  const todayPlanned = tasks.some((t) => t.status !== 'done' && !t.pinned && t.plan?.some((b) => b.date === today))
  const frozenDays = new Set(!opts.force && todayPlanned ? [today] : [])
  const skipProjects = new Set((await db.projects.toArray()).filter((p) => !p.deleted && p.status !== 'active').map((p) => p.id))
  const r = schedule(tasks, entries, {
    skipProjects,
    workHours: s.workHours,
    maxBlockMin: s.maxBlockMin,
    bufferPct: s.bufferPct,
    busy: busyBlocks(useGCal.getState().events),
    dailyCapMin: s.dailyCapMin,
    maxTasksPerDay: s.maxTasksPerDay,
    breakMin: s.breakMin,
    frozenDays,
  })
  const worked = new Set(entries.filter((e) => e.taskId).map((e) => e.taskId + '@' + dayKey(new Date(e.start))))
  const changed: (Partial<Task> & { id: string })[] = []
  for (const t of tasks) {
    if (t.status === 'done' || (t.pinned && t.plan?.length)) continue
    const next = (r.plans.get(t.id) ?? []).filter((b) => b.date <= last)
    // keep a little past history for missed-plan detection
    const past = (t.plan ?? []).filter((b) => b.date < today)
    const plan = [...past.slice(-3), ...next]
    // a planned day that passed with no work logged counts as a postponement
    const missed = past.filter((b) => b.date > (t.lastMissed ?? '') && !worked.has(t.id + '@' + b.date))
    const patch: Partial<Task> & { id: string } = { id: t.id }
    if (!samePlan(t.plan, plan)) patch.plan = plan
    if (missed.length) {
      patch.postponeCount = (t.postponeCount || 0) + 1
      patch.lastMissed = missed[missed.length - 1].date
    }
    if (Object.keys(patch).length > 1) changed.push(patch)
  }
  if (changed.length) await putMany('tasks', changed)
  useSchedule.setState({ risks: r.risks, factor: r.factor, lastRun: Date.now() })
  return { changed: changed.length, risks: r.risks }
}

/** Re-plan automatically when the set of open tasks meaningfully changes */
export function useAutoSchedule() {
  const tasks = useTasks()
  const projects = useProjects()
  const { autoSchedule, workHours, maxBlockMin, bufferPct, dailyCapMin, maxTasksPerDay, breakMin, planDays } = useSettings()
  const gEvents = useGCal((s) => s.events)
  const sig = tasks
    ? JSON.stringify([
        tasks.map((t) => [t.id, t.status, t.estimateMin, t.deadline, t.scheduledDate, t.scheduledTime, t.priority, t.pinned, t.parentId, t.pinned ? t.plan : 0]),
        workHours,
        maxBlockMin,
        bufferPct,
        projects.map((p) => p.id + p.status),
        dailyCapMin,
        maxTasksPerDay,
        breakMin,
        planDays,
        dayKey(),
        busyBlocks(gEvents),
      ])
    : ''
  useEffect(() => {
    if (!sig || !autoSchedule) return
    const id = setTimeout(() => void runSchedule(), 1200)
    return () => clearTimeout(id)
  }, [sig, autoSchedule])
}
