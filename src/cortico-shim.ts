/**
 * 零外部依赖的 Cortico 时间工具兼容层（供 esbuild 静态替换 cortico/core/util.ts）。
 * 行为与 Cortico 核心完全一致，确保 dsh-world-humanlike 独立运行无需安装 cortico。
 */

const ISO_OFFSET = /(?:[zZ]|[+-]\d{2}:\d{2})$/
const OFFSET_FORMATS = new Map<string, Intl.DateTimeFormat>()

export function getTimezoneOffsetMinutes(timezone: string, d: Date): number {
  let format = OFFSET_FORMATS.get(timezone)
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    OFFSET_FORMATS.set(timezone, format)
  }
  const parts: Record<string, number> = {}
  for (const p of format.formatToParts(d)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value)
  }
  const asUtc = Date.UTC(
    parts.year,
    (parts.month ?? 1) - 1,
    parts.day ?? 1,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
  )
  return Math.round((d.getTime() - asUtc) / 60_000)
}

export function nowIso(timezone: string, d: Date = new Date()): string {
  const fmt = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
  const parts = `${fmt.format(d).replace(' ', 'T')}.${String(d.getMilliseconds()).padStart(3, '0')}`
  const offMin = -getTimezoneOffsetMinutes(timezone, d)
  const sign = offMin >= 0 ? '+' : '-'
  const abs = Math.abs(offMin)
  const hh = String(Math.floor(abs / 60)).padStart(2, '0')
  const mm = String(abs % 60).padStart(2, '0')
  return `${parts}${sign}${hh}:${mm}`
}

export function parseTimeIn(timezone: string, text: string): number {
  const s = text.trim()
  if (ISO_OFFSET.test(s)) return Date.parse(s)
  const wall = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : `${s}Z`)
  if (Number.isNaN(wall)) return NaN
  const guess = wall + getTimezoneOffsetMinutes(timezone, new Date(wall)) * 60_000
  return wall + getTimezoneOffsetMinutes(timezone, new Date(guess)) * 60_000
}
