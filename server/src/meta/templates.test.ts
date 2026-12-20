import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanParam, createPayload, fillButton, fillParams, previewText, TEMPLATE_FOR, TEMPLATES, USES, filledLength, MAX_BODY } from './templates';

test('parameters become one clean line, never empty', () => {
  assert.equal(cleanParam('• Maths (10 Dec): 18/20\n• Science (11 Dec): 15/20'), 'Maths (10 Dec): 18/20; Science (11 Dec): 15/20');
  assert.equal(cleanParam('a\tb      c'), 'a b c');
  assert.equal(cleanParam('   ', 'n/a'), 'n/a');
  assert.equal(cleanParam('x'.repeat(50), '-', 10).length, 10);
});

test('every template is valid for Meta: numbered 1..n, params match, examples given, no variable at the very start or end', () => {
  for (const def of Object.values(TEMPLATES)) {
    const nums = [...def.body.matchAll(/{{(\d+)}}/g)].map((m) => Number(m[1]));
    assert.deepEqual(nums, def.params.map((_, i) => i + 1), def.name);
    assert.ok(!/^\s*{{/.test(def.body) && !/}}\s*$/.test(def.body), `${def.name} starts or ends with a variable`);
    assert.ok(def.body.length <= 1024 && (def.footer ?? '').length <= 60, def.name);
    assert.match(def.name, /^[a-z0-9_]+$/);
    const p = createPayload(def);
    assert.equal(p.components[0].example!.body_text[0].length, def.params.length);
  }
  for (const u of USES) assert.ok(TEMPLATES[TEMPLATE_FOR[u]], u);
  assert.equal(TEMPLATES.gcm_marks_report.category, 'UTILITY');
  assert.equal(TEMPLATES.gcm_fee_reminder.category, 'UTILITY');
});

test('a marks report fills the template from the same variables as the WAHA message, with the score card button', () => {
  const def = TEMPLATES.gcm_marks_report;
  const vars = {
    student_name: 'Aarav Sharma', section: '5TH A', class: '5TH', period: '7 Dec 2026 – 13 Dec 2026',
    marks: '• *Maths* – Weekly Test (10 Dec): 18/20 (90%) · rank 3 of 32\n• *Science* – average 16.5/20 (83%) over 2 tests', total: '51', max: '60', percent: '85',
    rank_text: '', month_text: "84% (Excellent) — ▲ up 12% from last month's 72% (Average → Excellent)", scorecard_token: 'k3Jd8sLq0pXa2mNv7RtY4wZe',
  };
  const params = fillParams(def, vars);
  assert.deepEqual(params, ['Aarav Sharma', '5TH A', '7 Dec 2026 – 13 Dec 2026',
    '*Maths* – Weekly Test (10 Dec): 18/20 (90%) · rank 3 of 32; *Science* – average 16.5/20 (83%) over 2 tests', '51 / 60 (85%)',
    'shared once the whole class has been marked', "84% (Excellent) — ▲ up 12% from last month's 72% (Average → Excellent)"]);
  const button = fillButton(def, vars);
  assert.equal(button, 'k3Jd8sLq0pXa2mNv7RtY4wZe');
  const text = previewText(def, params, button);
  assert.ok(text.startsWith('Dear Parent,\n\nThis is the marks report from the school for Aarav Sharma, class 5TH A.\n\nPeriod: 7 Dec 2026 – 13 Dec 2026\nSubject-wise marks: *Maths*'));
  assert.ok(text.includes('\nClass standing: shared once the whole class has been marked\nMonthly average: 84%'));
  assert.ok(text.endsWith('GCM Convent School\n\n🔗 View score card: http://localhost:3000/s/k3Jd8sLq0pXa2mNv7RtY4wZe'), text);
  assert.ok(!text.includes('{{'));
  assert.equal(fillButton(TEMPLATES.gcm_fee_reminder, vars), null);
});

test('the marks template is submitted with a link button whose code is the last part of the URL', () => {
  const p = createPayload(TEMPLATES.gcm_marks_report, 'https://notify.example.in');
  assert.deepEqual(p.components.map((c) => c.type), ['BODY', 'FOOTER', 'BUTTONS']);
  assert.deepEqual(p.components[2].buttons, [{ type: 'URL', text: 'View score card', url: 'https://notify.example.in/s/{{1}}', example: ['https://notify.example.in/s/k3Jd8sLq0pXa2mNv7RtY4wZe'] }]);
  assert.equal(createPayload(TEMPLATES.gcm_fee_reminder).components.length, 2);   // no button
});

test('every template is UTILITY, uses each {{n}} once and in order, and has an example per slot', () => {
  for (const def of Object.values(TEMPLATES)) {
    assert.equal(def.category, 'UTILITY', def.name);
    const slots = [...def.body.matchAll(/{{(\d+)}}/g)].map((m) => Number(m[1]));
    assert.deepEqual(slots, def.params.map((_, i) => i + 1), def.name);
    assert.ok(!/^{{|}}$/.test(def.body.trim()), `${def.name}: Meta refuses a body that starts or ends with a slot`);
    assert.equal(createPayload(def).components[0].example!.body_text[0].length, def.params.length, def.name);
  }
});

test('no two {{slots}} sit next to each other: real words between every pair (Meta rejects adjacent variables)', () => {
  for (const def of Object.values(TEMPLATES)) {
    const between = def.body.split(/{{\d+}}/).slice(1, -1);
    for (const gap of between) assert.match(gap, /[A-Za-z]{2,}/, `${def.name}: "${gap}" between two slots`);
  }
});

test('a filled template never goes over Meta\'s 1024-character body limit: the long list is shortened instead', () => {
  const long = Array.from({ length: 40 }, (_, i) => `• Subject number ${i + 1} Unit Test (10 Dec): 18/20`).join('\n');
  for (const name of ['gcm_marks_report']) {
    const def = TEMPLATES[name];
    const params = fillParams(def, {
      student_name: 'Aarav Pratap Singh Sandhu', section: '10TH A', class: '10TH', period: 'Marks added 4 Dec 2026 – 17 Dec 2026',
      marks: long, total: '368', max: '480', percent: '76.7', rank_text: 'x'.repeat(400), month_text: 'y'.repeat(400),
    });
    assert.ok(filledLength(def.body, params) <= MAX_BODY, `${name}: ${filledLength(def.body, params)}`);
    assert.ok(params[3].endsWith('…') && params[3].length > 250, `${name}: marks kept as long as fits`);
    assert.ok(params[5].length <= 200 && params[6].length <= 160, `${name}: rank and monthly lines capped`);
  }
  const fee = TEMPLATES.gcm_fee_reminder;
  const fp = fillParams(fee, { amount: '₹6,000', student_name: 'Aarav', class: '5TH', fee_list: 'Tuition ₹100; '.repeat(200), due_date: '10 Dec 2026' });
  assert.ok(filledLength(fee.body, fp) <= MAX_BODY);
});

test('every template fits within 1024 characters even when each slot is filled to its maximum', () => {
  for (const def of Object.values(TEMPLATES)) {
    const full = def.params.map((p) => 'x'.repeat(p.max ?? 60));
    if (def.params.every((p) => p.max)) assert.ok(filledLength(def.body, full) <= MAX_BODY, `${def.name}: ${filledLength(def.body, full)}`);
  }
  assert.equal(filledLength(TEMPLATES.gcm_reply_followup.body, ['x'.repeat(876)]), MAX_BODY);
});

test('a student with no class on record reads "class not on record", never "class class"', () => {
  const vars = { student_name: 'Aarav Sharma', section: '', class: '', period: '', marks: '• Maths: 18/20', total: '18', max: '20', percent: '90', rank_line: '' };
  for (const name of ['gcm_marks_report', 'gcm_birthday_wish']) {
    const text = previewText(TEMPLATES[name], fillParams(TEMPLATES[name], vars));
    assert.ok(text.includes('Aarav Sharma, class not on record.'), name);
    assert.ok(!/class class/.test(text), name);
  }
  const fee = TEMPLATES.gcm_fee_reminder;
  assert.ok(previewText(fee, fillParams(fee, { amount: '₹1', student_name: 'Aarav', class: '', fee_list: 'Tuition', due_date: '' })).includes('Aarav, class not on record.'));
});
