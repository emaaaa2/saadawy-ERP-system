/**
 * Retention policy (grandfather-father-son). Keeps: every archive of the last `keepHours`; the newest archive of each
 * day for `keepDays`; the newest of each week for `keepWeeks`; manual and pre-restore archives for `keepManualDays`.
 * The newest good archive and the newest verified one are never removed, whatever their age.
 */
export interface RetentionPolicy {
  keepHours: number;
  keepDays: number;
  keepWeeks: number;
  keepManualDays: number;
}
export interface RetentionRow {
  id: string;
  kind: string;
  status: string;
  startedAt: Date;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const cairoDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Shop-local calendar day (Africa/Cairo) and the Monday-based week it belongs to. */
export function dayAndWeek(d: Date) {
  const day = cairoDay.format(d); // YYYY-MM-DD
  const daysSinceEpoch = Math.floor(Date.parse(`${day}T00:00:00Z`) / DAY);
  // 1970-01-01 was a Thursday: +3 makes weeks start on Monday.
  return { day, week: Math.floor((daysSinceEpoch + 3) / 7) };
}

export function pickToPrune(rows: RetentionRow[], p: RetentionPolicy, now = new Date()): string[] {
  const good = rows.filter((r) => (r.status === 'SUCCESS' || r.status === 'VERIFIED') && r.kind !== 'RESTORE').sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
  const keep = new Set<string>();
  if (good[0]) keep.add(good[0].id);
  const verified = good.find((r) => r.status === 'VERIFIED');
  if (verified) keep.add(verified.id);
  const days = new Set<string>();
  const weeks = new Set<number>();
  for (const r of good) {
    const age = now.getTime() - r.startedAt.getTime();
    if (r.kind === 'MANUAL' || r.kind === 'PRE_RESTORE') {
      if (age <= p.keepManualDays * DAY) keep.add(r.id);
      continue;
    }
    const { day, week } = dayAndWeek(r.startedAt);
    if (age <= p.keepHours * HOUR) keep.add(r.id);
    if (!days.has(day)) {
      days.add(day);
      if (age <= p.keepDays * DAY) keep.add(r.id);
    }
    if (!weeks.has(week)) {
      weeks.add(week);
      if (age <= p.keepWeeks * 7 * DAY) keep.add(r.id);
    }
  }
  return good.filter((r) => !keep.has(r.id)).map((r) => r.id);
}
