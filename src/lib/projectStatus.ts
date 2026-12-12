import { useEffect } from 'react'
import { liveQuery } from 'dexie'
import { toast } from 'sonner'
import { db, put } from '@/db/db'
import { dayKey } from './utils'

/**
 * Projects past their deadline leave the "Đang chạy" tab by themselves:
 * all tasks done → "Xong", otherwise → "Tạm dừng". Each project is handled once per
 * deadline (`autoStatusFor`), so reopening one by hand sticks until its deadline changes.
 */
async function sweep() {
  const today = dayKey()
  const projects = (await db.projects.toArray()).filter((p) => !p.deleted && p.status === 'active' && p.deadline && p.deadline < today && p.autoStatusFor !== p.deadline)
  if (!projects.length) return
  const tasks = (await db.tasks.toArray()).filter((t) => !t.deleted && !t.parentId)
  for (const p of projects) {
    const ts = tasks.filter((t) => t.projectId === p.id)
    const allDone = ts.length > 0 && ts.every((t) => t.status === 'done')
    await put('projects', { id: p.id, status: allDone ? 'done' : 'paused', autoStatusFor: p.deadline })
    toast(allDone ? `✅ "${p.name}" → Xong` : `⏸️ "${p.name}" → Tạm dừng`, {
      description: allDone ? 'Đã qua deadline và xong 100% task.' : `Quá hạn, còn ${ts.filter((t) => t.status !== 'done').length} task chưa xong. Mở lại hoặc dời deadline nếu vẫn làm tiếp.`,
      duration: 8000,
    })
  }
}

export function useProjectAutoStatus() {
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined
    const run = () => {
      clearTimeout(t)
      t = setTimeout(() => void sweep().catch(() => undefined), 1500)
    }
    // re-check when projects or tasks change, and once an hour (date rollover)
    const sub = liveQuery(async () => [await db.projects.count(), await db.tasks.count()]).subscribe(run)
    const iv = setInterval(run, 60 * 60_000)
    return () => {
      clearTimeout(t)
      clearInterval(iv)
      sub.unsubscribe()
    }
  }, [])
}
