import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanParam, createPayload, fillParams, previewText, TEMPLATE_FOR, TEMPLATES, USES, filledLength, MAX_BODY } from './templates';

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
  assert.equal(TEMPLATES.gcm_marks_update.category, 'UTILITY');
  assert.equal(TEMPLATES.gcm_fee_reminder.category, 'UTILITY');
});

test('a marks statement fills the template from the same variables as the WAHA message', () => {
  const def = TEMPLATES.gcm_marks_update;
  const params = fillParams(def, {
    student_name: 'Aarav Sharma', section: '5TH A', class: '5TH', period: 'Marks added on 12 Dec 2026',
    marks: '• Maths (10 Dec): 18/20\n• Science (11 Dec): 15/20', total: '33', max: '40', percent: '82.5', rank_line: '',
  });
  assert.deepEqual(params, ['Aarav Sharma', '5TH A', 'Marks added on 12 Dec 2026', 'Maths (10 Dec): 18/20; Science (11 Dec): 15/20', '33 / 40 (82.5%)',
    'Class rank is shared once the whole class has been marked.']);
  const text = previewText(def, params);
  assert.ok(text.startsWith('Dear Parent,\n\nThis is an academic update from the school for Aarav Sharma, class 5TH A.\n\nUpdate: Marks added on 12 Dec 2026\nMarks: Maths'));
  assert.ok(text.includes('\nRemarks: Class rank is shared once the whole class has been marked.\n'));
  assert.ok(text.endsWith('GCM Convent School'));
  assert.ok(!text.includes('{{'));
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
  for (const name of ['gcm_marks_update', 'gcm_marks_weekly', 'gcm_marks_summary']) {
    const def = TEMPLATES[name];
    const params = fillParams(def, {
      student_name: 'Aarav Pratap Singh Sandhu', section: '10TH A', class: '10TH', period: 'Marks added 4 Dec 2026 – 17 Dec 2026',
      marks: long, total: '368', max: '480', percent: '76.7', rank_line: 'x'.repeat(400),
    });
    assert.ok(filledLength(def.body, params) <= MAX_BODY, `${name}: ${filledLength(def.body, params)}`);
    assert.ok(params[3].endsWith('…') && params[3].length > 300, `${name}: marks kept as long as fits`);
    assert.ok(params[5].length <= 160, `${name}: remark capped`);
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
  for (const name of ['gcm_marks_update', 'gcm_birthday_wish']) {
    const text = previewText(TEMPLATES[name], fillParams(TEMPLATES[name], vars));
    assert.ok(text.includes('Aarav Sharma, class not on record.'), name);
    assert.ok(!/class class/.test(text), name);
  }
  const fee = TEMPLATES.gcm_fee_reminder;
  assert.ok(previewText(fee, fillParams(fee, { amount: '₹1', student_name: 'Aarav', class: '', fee_list: 'Tuition', due_date: '' })).includes('Aarav, class not on record.'));
});
