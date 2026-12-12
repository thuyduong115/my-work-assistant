import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { ProjectTemplate } from '@/lib/templates'
import { DEFAULT_SUPABASE_KEY, DEFAULT_SUPABASE_URL } from '@/config'

export type Theme = 'light' | 'dark' | 'system'
export type Accent = 'violet' | 'pink' | 'teal' | 'orange' | 'blue' | 'green'
export type AIProvider = 'gemini' | 'groq' | 'openrouter' | 'none'

export interface Reminders {
  enabled: boolean
  /** minutes before a planned block */
  beforeMin: number
  deadlines: boolean
  /** morning plan / evening review prompts */
  rituals: boolean
  morning: string // HH:mm
  evening: string // HH:mm
}

export interface Settings {
  theme: Theme
  accent: Accent
  /** weekday (0=CN) → "19:00-22:00, 08:00-11:00" */
  workHours: Record<number, string>
  bufferPct: number
  autoSchedule: boolean
  maxBlockMin: number
  ai: { provider: AIProvider; keys: Partial<Record<AIProvider, string>>; model: Partial<Record<AIProvider, string>> }
  supabase: { url: string; anonKey: string }
  pomodoro: { focus: number; short: number; long: number; longEvery: number; autoBreak: boolean; sound: boolean }
  dailyGoalMin: number
  /** auto-scheduling: most minutes of task work per day, most different tasks per day, break between blocks */
  dailyCapMin: number
  maxTasksPerDay: number
  breakMin: number
  /** how many days ahead the planner places blocks (today is kept once planned) */
  planDays: number
  reminders: Reminders
  /** warn when leaving the tab during a focus session */
  focusGuard: { enabled: boolean; graceSec: number }
  /** user-saved project templates (local to this device) */
  templates: ProjectTemplate[]
  set: (patch: Partial<Omit<Settings, 'set'>>) => void
}

export const DEFAULT_MODELS: Record<AIProvider, string> = {
  gemini: 'gemini-2.5-flash',
  groq: 'llama-3.3-70b-versatile',
  openrouter: 'meta-llama/llama-3.3-70b-instruct:free',
  none: '',
}

export const useSettings = create<Settings>()(
  persist(
    (set) => ({
      theme: 'system',
      accent: 'violet',
      workHours: {
        0: '09:00-11:00',
        1: '19:00-22:00',
        2: '19:00-22:00',
        3: '19:00-22:00',
        4: '19:00-22:00',
        5: '19:00-22:00',
        6: '08:30-11:30, 14:00-17:00',
      },
      bufferPct: 20,
      autoSchedule: true,
      maxBlockMin: 90,
      ai: { provider: 'gemini', keys: {}, model: {} },
      supabase: { url: DEFAULT_SUPABASE_URL, anonKey: DEFAULT_SUPABASE_KEY },
      pomodoro: { focus: 25, short: 5, long: 15, longEvery: 4, autoBreak: true, sound: true },
      dailyGoalMin: 120,
      dailyCapMin: 300,
      maxTasksPerDay: 4,
      breakMin: 10,
      planDays: 3,
      reminders: { enabled: true, beforeMin: 10, deadlines: true, rituals: true, morning: '07:30', evening: '21:30' },
      focusGuard: { enabled: true, graceSec: 30 },
      templates: [],
      set: (patch) => set(patch),
    }),
    {
      name: 'mwa-settings',
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<Settings>
        const merged = { ...current, ...p }
        // build-time Supabase config fills blanks
        // built-in project fills blanks, and its current key replaces an older one saved here
        if (DEFAULT_SUPABASE_URL && (!merged.supabase?.url || merged.supabase.url.trim().replace(/\/$/, '') === DEFAULT_SUPABASE_URL.replace(/\/$/, ''))) merged.supabase = current.supabase
        return merged
      },
    },
  ),
)

export function parseSlots(s: string): [number, number][] {
  return s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const [a, b] = x.split('-').map((y) => y.trim())
      const [ah, am] = (a ?? '').split(':').map(Number)
      const [bh, bm] = (b ?? '').split(':').map(Number)
      return [(ah || 0) * 60 + (am || 0), (bh || 0) * 60 + (bm || 0)] as [number, number]
    })
    .filter(([a, b]) => b > a)
}

export function applyTheme(theme: Theme, accent: Accent) {
  const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.classList.toggle('dark', dark)
  document.documentElement.dataset.accent = accent
  try {
    localStorage.setItem('mwa-theme', theme)
    localStorage.setItem('mwa-accent', accent)
  } catch {
    /* ignore */
  }
}
