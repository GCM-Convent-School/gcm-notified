import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanParam, createPayload, fillParams, previewText, TEMPLATE_FOR, TEMPLATES, USES } from './templates';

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
  assert.ok(text.startsWith('Dear Parent,\n\nMarks update for Aarav Sharma (5TH A)\nMarks added on 12 Dec 2026:'));
  assert.ok(text.endsWith('GCM Convent School'));
  assert.ok(!text.includes('{{'));
});
