import { useEffect, useState } from 'react'
import { History, Loader2, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { db } from '@/db/db'
import { journalId, updateJournal } from '@/db/actions'
import type { Journal, JournalBlock } from '@/db/types'
import { getClient, useSync } from '@/sync/sync'
import { cn } from '@/lib/utils'
import { Dialog } from './ui/dialog'
import { Button } from './ui/button'

interface Version {
  key: string
  at: number
  source: 'Máy này' | 'Máy chủ'
  data: Partial<Journal>
}

const count = (v: Partial<Journal>) => (v.blocks?.length ?? 0) + (v.bullets?.length ?? 0) + (v.studies?.length ?? 0)

/** Bring back everything a past version had that the current day lacks (nothing is removed) */
async function restore(date: string, v: Partial<Journal>) {
  await updateJournal(date, (cur) => {
    const pick = <T extends { id: string }>(now: T[] | undefined, old: T[] | undefined) => {
      const have = new Set((now ?? []).map((x) => x.id))
      return [...(now ?? []), ...(old ?? []).filter((x) => !have.has(x.id))]
    }
    const back = new Set([...(v.blocks ?? []), ...(v.bullets ?? []), ...(v.studies ?? [])].map((x) => x.id))
    const out: Partial<Journal> = {
      blocks: pick(cur?.blocks, v.blocks).sort((a: JournalBlock, b: JournalBlock) => (a.start < b.start ? -1 : 1)),
      bullets: pick(cur?.bullets, v.bullets),
      studies: pick(cur?.studies, v.studies),
      removed: (cur?.removed ?? []).filter((id) => !back.has(id)),
    }
    for (const k of ['title', 'score', 'mood', 'note', 'win', 'top3', 'energy', 'intention'] as const) if (cur?.[k] === undefined && v[k] !== undefined) (out as Record<string, unknown>)[k] = v[k]
    return out
  })
}

export function JournalHistory({ date }: { date: string }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [versions, setVersions] = useState<Version[]>([])
  const [serverNote, setServerNote] = useState<string | null>(null)
  const session = useSync((s) => s.session)

  useEffect(() => {
    if (!open) return
    let alive = true
    void (async () => {
      setBusy(true)
      const id = journalId(date)
      const local: Version[] = (await db.snapshots.where('rowId').equals(id).toArray()).map((s) => ({ key: `l${s.sid}`, at: s.at, source: 'Máy này', data: s.data as Partial<Journal> }))
      let remote: Version[] = []
      const sb = getClient()
      if (sb && session) {
        const { data, error } = await sb.from('items_history').select('data,updated_at,saved_at').eq('id', id).order('saved_at', { ascending: false }).limit(60)
        if (error) setServerNote(/items_history|does not exist|schema cache/i.test(error.message) ? 'Chưa bật lịch sử trên máy chủ — chạy lại đoạn SQL trong Cài đặt → Đồng bộ Supabase.' : error.message)
        else {
          setServerNote(null)
          remote = (data ?? []).map((r, i) => ({ key: `s${i}`, at: new Date(r.saved_at as string).getTime(), source: 'Máy chủ', data: r.data as Partial<Journal> }))
        }
      } else setServerNote('Đăng nhập đồng bộ để xem thêm lịch sử lưu trên máy chủ.')
      if (alive) setVersions([...local, ...remote].filter((v) => count(v.data) > 0 || v.data.note || v.data.score).sort((a, b) => b.at - a.at))
      setBusy(false)
    })()
    return () => {
      alive = false
    }
  }, [open, date, session])

  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)} title="Xem và khôi phục các phiên bản trước của trang này">
        <History /> Lịch sử
      </Button>
      <Dialog open={open} onOpenChange={setOpen} title="Lịch sử trang ngày" description="Khôi phục sẽ GỘP: thêm lại những khối / ghi chú / buổi học mà phiên bản đó có, không xoá gì của trang hiện tại." className="max-w-2xl">
        {busy ? (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Đang tải…
          </div>
        ) : (
          <div className="grid gap-2">
            {serverNote && <p className="rounded-lg bg-muted p-2 text-xs text-muted-foreground">{serverNote}</p>}
            {versions.length === 0 && <p className="py-4 text-sm text-muted-foreground">Chưa có phiên bản cũ nào được lưu cho ngày này.</p>}
            {versions.map((v) => (
              <div key={v.key} className="grid gap-1.5 rounded-xl border p-3">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <b className="tabular">{new Date(v.at).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })}</b>
                  <span className={cn('rounded px-1.5 text-[11px]', v.source === 'Máy chủ' ? 'bg-sky-500/15 text-sky-600' : 'bg-muted text-muted-foreground')}>{v.source}</span>
                  <span className="text-xs text-muted-foreground">
                    {v.data.blocks?.length ?? 0} khối · {v.data.bullets?.length ?? 0} ghi chú · {v.data.studies?.length ?? 0} buổi học
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    className="ml-auto"
                    onClick={async () => {
                      await restore(date, v.data)
                      toast.success('Đã khôi phục (gộp) phiên bản này')
                      setOpen(false)
                    }}
                  >
                    <RotateCcw /> Khôi phục
                  </Button>
                </div>
                {(v.data.blocks ?? []).length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {v.data.blocks!.map((b) => (
                      <span key={b.id} className="rounded bg-muted px-1.5 py-0.5 text-[11px]">
                        {b.start}–{b.end} {b.label}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Dialog>
    </>
  )
}
