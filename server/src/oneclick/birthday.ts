// Birthday wishes: who has a birthday on a day, how old they turn, and which of the wishes each child gets.

/** Month-day keys that count as a birthday on `day`: Feb 29 children are wished on Feb 28 in other years. */
export function birthdayKeys(day: string): string[] {
  const md = day.slice(5);
  const y = Number(day.slice(0, 4));
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return md === '02-28' && !leap ? ['02-28', '02-29'] : [md];
}

const ordinal = (n: number) => {
  const t = n % 100;
  return `${n}${t >= 11 && t <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
};

/** Age turned on `day`, only when the date of birth is believable for a school child (else the wish leaves the age out). */
export function ageOn(dob: string, day: string): { age: string; age_th: string } {
  const age = Number(day.slice(0, 4)) - Number(dob.slice(0, 4));
  return age >= 2 && age <= 25 ? { age: String(age), age_th: ordinal(age) } : { age: '', age_th: '' };
}

/**
 * Which wish (0-based) each child gets. Siblings sharing a parent's number are kept together so twins never get the
 * same words; across the day the wishes rotate from a random start, so parents in the same class groups see different texts.
 */
export function assignWishes<T extends { id: number; father_phone?: string | null; mother_phone?: string | null }>(
  kids: T[], count: number, rand = Math.random,
): Map<number, number> {
  const family = (k: T) => k.father_phone || k.mother_phone || `#${k.id}`;
  const shuffled = kids.map((k) => ({ k, r: rand() })).sort((a, b) => a.r - b.r).map((x) => x.k);
  const order = [...shuffled].sort((a, b) => family(a).localeCompare(family(b)));
  const start = Math.floor(rand() * count);
  return new Map(order.map((k, i) => [k.id, (start + i) % count]));
}

/** One campaign body holding every wish; each row switches on its own with {{#if wish_N}}. */
export function rotatingBody(templates: string[]): string {
  return templates.map((t, i) => `{{#if wish_${i + 1}}}${t}{{/if}}`).join('');
}
