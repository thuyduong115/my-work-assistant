import { addDays } from 'date-fns'
import type { Task } from '@/db/types'
import { dayKey, fmtMin } from './utils'
import { topTasks } from './scheduler'

export interface TodayItem {
  task: Task
  planLabel?: string
  sort: string
}

export function todayView(all: Task[], today = dayKey()) {
  const leaves = topTasks(all)
  const items: TodayItem[] = []
  const missed: Task[] = []
  const overdue: Task[] = []
  const upcoming: Task[] = []
  const doneToday = all.filter((t) => t.status === 'done' && t.doneAt && dayKey(new Date(t.doneAt)) === today)
  const week = dayKey(addDays(new Date(), 7))

  for (const t of leaves) {
    if (t.status === 'done') continue
    if (t.deadline && t.deadline < today) {
      overdue.push(t)
      continue
    }
    const block = t.plan?.find((b) => b.date === today)
    if (block) {
      items.push({ task: t, planLabel: `${block.start} · ${fmtMin(block.min)}`, sort: '1' + block.start })
    } else if (t.scheduledDate === today || t.deadline === today) {
      items.push({ task: t, sort: '0' + (t.deadline === today ? '0' : '1') + t.priority })
    } else if ((t.plan?.length && t.plan.every((b) => b.date < today)) || (t.scheduledDate && t.scheduledDate < today && !t.plan?.some((b) => b.date > today))) {
      missed.push(t)
    } else if (t.deadline && t.deadline <= week) {
      upcoming.push(t)
    }
  }
  items.sort((a, b) => (a.sort < b.sort ? -1 : 1))
  overdue.sort((a, b) => (a.deadline! < b.deadline! ? -1 : 1))
  upcoming.sort((a, b) => (a.deadline! < b.deadline! ? -1 : 1))
  return { items, missed, overdue, upcoming, doneToday }
}

export function inboxTasks(all: Task[]) {
  return all.filter((t) => t.status !== 'done' && !t.parentId && !t.projectId && !t.deadline && !t.scheduledDate && !t.plan?.length)
}

export function subCounts(all: Task[]) {
  const m = new Map<string, { done: number; total: number }>()
  for (const t of all) {
    if (!t.parentId) continue
    const c = m.get(t.parentId) ?? { done: 0, total: 0 }
    c.total++
    if (t.status === 'done') c.done++
    m.set(t.parentId, c)
  }
  return m
}

/**
 * Rank open top-level tasks for "what to do today", consistent with the planner:
 * overdue first, then what the plan put on today (earliest first), then by how close the
 * deadline is, priority and how often it was postponed. Returns tasks with a short reason.
 */
export function rankSuggestions(all: Task[], today = dayKey(), inactiveProjects?: Set<string>) {
  const W = { urgent: 4, high: 3, medium: 2, low: 1 } as const
  const days = (d: string) => Math.round((new Date(`${d}T00:00`).getTime() - new Date(`${today}T00:00`).getTime()) / 86_400_000)
  return topTasks(all)
    .filter((t) => t.status !== 'done' && !(t.projectId && inactiveProjects?.has(t.projectId)))
    .map((t) => {
      const block = t.plan?.find((b) => b.date === today)
      const left = t.deadline ? days(t.deadline) : null
      let score = W[t.priority] * 5 + Math.min(t.postponeCount || 0, 5) * 3
      const why: string[] = []
      if (left !== null && left < 0) {
        score += 100
        why.push(`quá hạn ${-left} ngày`)
      } else if (left !== null && left <= 7) {
        score += (8 - left) * 6
        why.push(left === 0 ? 'hạn hôm nay' : `còn ${left} ngày`)
      }
      if (block) {
        score += 50 - hhmmToMinSafe(block.start) / 60
        why.push(`lịch ${block.start}`)
      }
      if ((t.postponeCount || 0) >= 2) why.push(`đã dời ${t.postponeCount} lần`)
      return { task: t, score, why: why.join(' · ') || (t.priority === 'urgent' || t.priority === 'high' ? 'ưu tiên cao' : 'nên làm sớm') }
    })
    .sort((a, b) => b.score - a.score)
}

const hhmmToMinSafe = (s: string) => {
  const [h, m] = s.split(':').map(Number)
  return (h || 0) * 60 + (m || 0)
}
