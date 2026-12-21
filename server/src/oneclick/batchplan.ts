// Batch planner: spreads classes over the week so each day's marks summary covers about the same number of students.
// Pure functions (no database, no UpMark) so they are unit-tested. The plan is only a proposal: applying it saves
// ordinary batch schedules (SchedulesService.save), which the existing scheduler then runs.
//
// Rules: a class is never split (all its sections go out on one day), each class goes out once a week, Monday to
// Saturday, about 150–200 students a day. Pre-primary classes are left out. Where it costs little balance, a class
// goes on the day after its tests are usually approved, so its summary is not a week late.

export const PLAN_DAYS = [1, 2, 3, 4, 5, 6];            // Monday … Saturday (0 = Sunday)
export const PLAN_TARGET = { min: 150, max: 200 };     // students a day
export const PLAN_WEEKS = 8;                           // how far back approval days are looked at
export const DEFAULT_EXCLUDE = ['Nursery', 'LKG', 'UKG'];
const DELAY_WEIGHT = 2;                                // cost of one student waiting one extra day, against balance (squared students)

export interface PlanClass {
  name: string;
  students: number;
  approvals: number[];   // approved tests in the last weeks, by weekday of approval (0 = Sunday … 6 = Saturday)
}
export interface PlannedDay { day: number; classes: string[]; students: number; fixed: number }

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
/** Nursery, Pre-Nursery, LKG, L.K.G., UKG … (and any other names given). */
export function isExcluded(name: string, exclude: string[] = DEFAULT_EXCLUDE): boolean {
  const n = norm(name);
  return exclude.map(norm).filter(Boolean).some((x) => n === x || n.startsWith(x) || (x === 'nursery' && n.includes('nursery')));
}

/** The day to send on: the first planning day after the weekday most of the class's tests are approved. Null = no pattern. */
export function preferredDay(approvals: number[], days: number[] = PLAN_DAYS): number | null {
  const total = approvals.reduce((a, b) => a + b, 0);
  if (total < 2) return null;
  const top = approvals.indexOf(Math.max(...approvals));
  for (let k = 1; k <= 7; k++) if (days.includes((top + k) % 7)) return (top + k) % 7;
  return null;
}

/** Extra days a class waits on `day` compared with its preferred day (0 when it has no pattern). */
export const delayOn = (pref: number | null, day: number) => (pref === null ? 0 : (day - pref + 7) % 7);

/**
 * Assigns every class to one day. `fixed` = students already sent on a day by batches that exist (they count
 * towards that day but are not moved). Greedy largest-first, then single moves and swaps while they help.
 */
export function planBatches(classes: PlanClass[], fixed: Record<number, number> = {}, days: number[] = PLAN_DAYS): PlannedDay[] {
  const list = [...classes].sort((a, b) => b.students - a.students || a.name.localeCompare(b.name));
  const pref = new Map(list.map((c) => [c.name, preferredDay(c.approvals, days)]));
  const total = list.reduce((a, c) => a + c.students, 0) + days.reduce((a, d) => a + (fixed[d] ?? 0), 0);
  const avg = total / days.length;
  const load = new Map(days.map((d) => [d, fixed[d] ?? 0]));
  const at = new Map<string, number>();

  const dayCost = (n: number) => (n - avg) ** 2 + 4 * Math.max(0, n - PLAN_TARGET.max) ** 2;
  const delayCost = (c: PlanClass, d: number) => DELAY_WEIGHT * c.students * delayOn(pref.get(c.name)!, d);
  const cost = () => days.reduce((a, d) => a + dayCost(load.get(d)!), 0) + list.reduce((a, c) => a + delayCost(c, at.get(c.name)!), 0);
  const put = (c: PlanClass, d: number) => { const o = at.get(c.name); if (o !== undefined) load.set(o, load.get(o)! - c.students); at.set(c.name, d); load.set(d, load.get(d)! + c.students); };

  // Largest first, each on the day where it adds the least cost
  for (const c of list) {
    let best = days[0], bestCost = Infinity;
    for (const d of days) {
      const l = load.get(d)!;
      const delta = dayCost(l + c.students) - dayCost(l) + delayCost(c, d);
      if (delta < bestCost - 1e-9) { best = d; bestCost = delta; }
    }
    put(c, best);
  }
  // Improve: the best single move or swap, while one lowers the cost
  for (let round = 0; round < 500; round++) {
    const base = cost();
    let gain = 1e-6, apply: (() => void) | null = null;
    for (const c of list) {
      const from = at.get(c.name)!;
      for (const d of days) {
        if (d === from) continue;
        put(c, d); const g = base - cost(); put(c, from);
        if (g > gain) { gain = g; apply = () => put(c, d); }
      }
    }
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j], da = at.get(a.name)!, db = at.get(b.name)!;
        if (da === db) continue;
        put(a, db); put(b, da); const g = base - cost(); put(a, da); put(b, db);
        if (g > gain) { gain = g; apply = () => { put(a, db); put(b, da); }; }
      }
    }
    if (!apply) break;
    apply();
  }
  return days.map((d) => ({
    day: d, fixed: fixed[d] ?? 0, students: load.get(d)!,
    classes: list.filter((c) => at.get(c.name) === d).map((c) => c.name).sort(classOrder),
  }));
}

/** "1ST" < "2ND" < … < "12TH", then by name. */
export function classOrder(a: string, b: string) {
  const n = (s: string) => { const m = s.match(/\d+/); return m ? Number(m[0]) : 99; };
  return n(a) - n(b) || a.localeCompare(b);
}

/** Days outside 150–200, as plain sentences for the preview. */
export function planWarnings(days: PlannedDay[], names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']): string[] {
  const out: string[] = [];
  const total = days.reduce((a, d) => a + d.students, 0);
  const avg = Math.round(total / (days.length || 1));
  if (avg > PLAN_TARGET.max) out.push(`${total} students over ${days.length} days is about ${avg} a day — more than ${PLAN_TARGET.max} on average whatever the split.`);
  if (avg < PLAN_TARGET.min) out.push(`${total} students over ${days.length} days is about ${avg} a day — fewer than ${PLAN_TARGET.min}, which is fine.`);
  for (const d of days) {
    if (d.students > PLAN_TARGET.max && avg <= PLAN_TARGET.max) out.push(`${names[d.day]} has ${d.students} students — one class is large, and classes are never split.`);
  }
  return out;
}
