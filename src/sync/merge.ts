
type Row = Record<string, unknown> & { id: string; updatedAt: number }

const LISTS = ['blocks', 'bullets', 'studies'] as const

/**
 * Merge two copies of one bullet-journal day written on different devices.
 * Lists (timeline blocks, quick bullets, study sessions) are united by item id so
 * nothing one device added is lost; ids in `removed` (deleted on either side) stay
 * gone. Other fields take the newer copy's value when it has one.
 */
export function mergeJournal(a: Row, b: Row): Row {
  const [newer, older] = a.updatedAt >= b.updatedAt ? [a, b] : [b, a]
  const out: Row = { ...older }
  for (const [k, v] of Object.entries(newer)) if (v !== undefined) out[k] = v
  const removed = new Set([...((older.removed as string[] | undefined) ?? []), ...((newer.removed as string[] | undefined) ?? [])])
  for (const key of LISTS) {
    const byId = new Map<string, { id: string }>()
    for (const it of ((older[key] as { id: string }[] | undefined) ?? [])) byId.set(it.id, it)
    for (const it of ((newer[key] as { id: string }[] | undefined) ?? [])) byId.set(it.id, it)
    const list = [...byId.values()].filter((it) => !removed.has(it.id))
    if (key === 'blocks') list.sort((x, y) => ((x as { start?: string }).start ?? '').localeCompare((y as { start?: string }).start ?? ''))
    out[key] = list.length ? list : undefined
  }
  out.removed = removed.size ? [...removed] : undefined
  return out
}

export const isDayRow = (kind: string, id: string) => kind === 'journal' && id.startsWith('j-')
