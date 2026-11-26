import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ageOn, assignWishes, birthdayKeys, rotatingBody } from './birthday';
import { renderMessage } from '../campaigns/render';
import { BIRTHDAY_TEMPLATES } from '../settings/settings.service';

test('Feb 29 birthdays are wished on Feb 28 in other years', () => {
  assert.deepEqual(birthdayKeys('2027-02-28'), ['02-28', '02-29']);
  assert.deepEqual(birthdayKeys('2028-02-28'), ['02-28']);
  assert.deepEqual(birthdayKeys('2028-02-29'), ['02-29']);
  assert.deepEqual(birthdayKeys('2026-11-26'), ['11-26']);
});

test('age only when the date of birth is believable', () => {
  assert.deepEqual(ageOn('2014-11-26', '2026-11-26'), { age: '12', age_th: '12th' });
  assert.deepEqual(ageOn('2015-03-01', '2026-03-01'), { age: '11', age_th: '11th' });
  assert.deepEqual(ageOn('2005-03-01', '2026-03-01'), { age: '21', age_th: '21st' });
  assert.deepEqual(ageOn('2023-03-01', '2026-03-01'), { age: '3', age_th: '3rd' });
  assert.deepEqual(ageOn('1900-01-01', '2026-01-01'), { age: '', age_th: '' });
  assert.deepEqual(ageOn('2026-01-01', '2026-01-01'), { age: '', age_th: '' });
});

test('wishes rotate evenly and siblings never share one', () => {
  const kids = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, father_phone: `91900000000${i}`, mother_phone: null as string | null }));
  kids.push({ id: 11, father_phone: '919000000003', mother_phone: null });        // twin of child 4
  const w = assignWishes(kids, 5);
  const counts = [0, 0, 0, 0, 0];
  for (const v of w.values()) counts[v]++;
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, `uneven: ${counts}`);
  assert.notEqual(w.get(4), w.get(11));
  assert.equal(assignWishes(kids, 1).get(4), 0);
});

test('each row renders exactly its own wish, with age only when known', () => {
  const body = rotatingBody(BIRTHDAY_TEMPLATES);
  const vars = { first_name: 'Aarav', student_name: 'Aarav Sharma', class: '5TH', age: '10', age_th: '10th' };
  for (let i = 1; i <= 5; i++) {
    const text = renderMessage(body, { ...vars, [`wish_${i}`]: '1' });
    assert.ok(text.includes('Aarav'), `wish ${i}`);
    assert.ok(!text.includes('{{'), `wish ${i} left a placeholder`);
    assert.equal(BIRTHDAY_TEMPLATES.filter((_, j) => renderMessage(BIRTHDAY_TEMPLATES[j], vars) === text).length, 1);
  }
  assert.ok(renderMessage(body, { ...vars, wish_1: '1' }).includes('this 10th birthday'));
  assert.ok(renderMessage(body, { ...vars, age: '', age_th: '', wish_1: '1' }).includes('this special day'));
  assert.ok(renderMessage(body, { ...vars, age: '', age_th: '', wish_4: '1' }).includes("Here's to many"));
});
