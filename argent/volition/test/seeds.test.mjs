import test from 'node:test';
import assert from 'node:assert/strict';
import { extractPersonaSeeds, extractDailyResonance, formatSeedPrompt } from '../core/seeds.mjs';

test('extractPersonaSeeds extracts V1.9 anchors and detects future V2 axiology seam', () => {
  const v19 = '2. 性格与判断：温和、好奇、独立判断。7. 成长：从经验修正。11. 主动性与自主发展：可以创作，也可以选择休息，不做事不是失职。';
  const s1 = extractPersonaSeeds({ text: v19, sha256: '817763cee686e17c', version: 'v1.9' });
  assert.equal(s1.personaRef, 'polaris:v1.9:817763cee686');
  assert.equal(s1.hasV2Axiology, false);
  assert.equal(s1.anchors.length, 4);

  const v20 = `${v19} 新增生死观与价值取向联动。`;
  const s2 = extractPersonaSeeds({ text: v20, sha256: 'abcdef1234567890', version: 'v2.0' });
  assert.equal(s2.hasV2Axiology, true);
});

test('extractDailyResonance drops cancelled tasks, secrets, duplicates and respects maxItems', () => {
  const entries = [
    { ref: 'short:1', kind: 'experience', summary: '昨天讨论了金属形变与记忆的隐喻，还没想完修复算不算覆盖。', allowed: true },
    { ref: 'short:1', kind: 'experience', summary: '重复引用应被去重跳过。', allowed: true },
    { ref: 'todo:bad', kind: 'experience', summary: '这项已被用户 cancelled 的任务不该进入灵感种子', allowed: true },
    { ref: 'sec:leak', kind: 'experience', summary: '这里包含 api_key 和 token 绝不能进入投影', allowed: true },
    { ref: 'obs:1', kind: 'observation', summary: 'working_state.md 超过 6 小时未刷新，可能值得巡检一次。', allowed: true },
    { ref: 'life:1', kind: 'reflection', summary: '上一篇随笔留下了关于时间有限性的半段思考。', allowed: true },
    { ref: 'extra:1', kind: 'interest', summary: '第四条超出上限应被截断不返回。', allowed: true },
  ];
  const res = extractDailyResonance(entries, { maxItems: 3 });
  assert.deepEqual(res.map((x) => x.ref), ['short:1', 'obs:1', 'life:1']);
  const text = formatSeedPrompt({
    personaSeeds: extractPersonaSeeds({ text: '好奇 创作 成长 主动性', sha256: '1234567890ab', version: 'v1.9' }),
    resonance: res,
  });
  assert.match(text, /价值锚点/);
  assert.match(text, /近期日常余韵/);
  assert.match(text, /rest/);
});
