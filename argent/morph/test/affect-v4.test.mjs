import test from 'node:test';
import assert from 'node:assert/strict';

import {
  V4_SCHEMA_VERSION,
  LEGACY_SCHEMA,
  AFFECT_DIMS,
  REST_ANCHOR,
  HOT_TTL_MS,
  REAWAKEN_TTL_MS,
  REAWAKEN_COOLDOWN_MS,
  MAX_ACTIVE_THREADS,
  createInitialV4State,
  migrateV3ToV4State,
  defaultBiasForKind,
  computeThreadBias,
  advanceAffect,
  applyEmotionEvent,
  applyVolitionDigestion,
  applyVolitionLifeActivity,
  upsertThreadV4,
  foldArchiveRecords,
  pruneArchive,
  evaluateReentryReadOnly,
  projectToLegacyV2Fields,
} from '../core/affect-math-v4.mjs';

import {
  LEVEL1_MAX_CHARS,
  LEVEL2_MAX_CHARS,
  ENGINEERING_IMMUNITY_LINE,
  computeDeviation,
  containsRawNumbersOrEnglishKeys,
  projectAffectGuidance,
} from '../core/affect-projection-v4.mjs';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 13, 0, 0, 0);

// ---------------------------------------------------------------------------
// S-01: 吵架后隔 10 天重逢 & 跨 72h 休眠边界分段精确积分（B-01 + B-02）
// ---------------------------------------------------------------------------
test('S-01a: piecewise exact decay matches hourly stepping across 72h dormancy boundary (10 days)', () => {
  let state = createInitialV4State(T0);
  const up = upsertThreadV4(
    state,
    {
      audienceScope: 'private',
      threadId: 'ht-disagreement',
      kind: 'unsettled_friction',
      attribution: 'other',
      intensity: 0.9,
      entities: ['model-switch', 'memory'],
      myFeeling: '刚吵完心里很堵',
      myInterpretation: '分歧还没说开',
      sharedMatter: { status: 'open_needs_both', summary: '要不要切换新架构双方未定', settlementRef: null },
      sourceRef: 'events:test-s01-0',
    },
    T0,
  );
  assert.equal(up.accepted, true);
  state = up.state;

  const ev = applyEmotionEvent(
    state,
    {
      audienceScope: 'private',
      sourceRef: 'events:test-s01-conflict',
      confidence: 0.95,
      attribution: 'other',
      reason: '发生明显争执',
      touchHumanTurn: true,
      delta: { brightness: -0.45, arousal: 0.45, stance: 0.45, openness: -0.40, interest: -0.15 },
    },
    T0,
  );
  assert.equal(ev.accepted, true);
  const conflictState = ev.state;

  const jumped = advanceAffect(conflictState, T0 + 10 * DAY);

  let stepped = conflictState;
  for (let h = 1; h <= 240; h++) {
    stepped = advanceAffect(stepped, T0 + h * HOUR).state;
  }

  for (const dim of AFFECT_DIMS) {
    assert.ok(
      Math.abs(jumped.state.baseline[dim] - stepped.baseline[dim]) <= 0.002,
      `baseline.${dim} drift: jump=${jumped.state.baseline[dim]} vs step=${stepped.baseline[dim]}`,
    );
    assert.ok(
      Math.abs(jumped.state.wave[dim] - stepped.wave[dim]) <= 0.002,
      `wave.${dim} drift: jump=${jumped.state.wave[dim]} vs step=${stepped.wave[dim]}`,
    );
  }

  assert.ok(Math.abs(jumped.effective.arousal - REST_ANCHOR.arousal) < 0.01);
  assert.ok(jumped.state.baseline.brightness > REST_ANCHOR.brightness - 0.08);
  assert.equal(jumped.state.threads.length, 0);
  assert.equal(jumped.transitionedToDormant.length, 1);
  assert.equal(jumped.transitionedToDormant[0].lifecycle, 'dormant');
});

test('S-01b: 10-day reunion with Day-1 VOLITION digestion reawakens cooled thread without settling sharedMatter', () => {
  let state = createInitialV4State(T0);
  state = upsertThreadV4(
    state,
    {
      audienceScope: 'private',
      threadId: 'ht-10day',
      kind: 'unsettled_friction',
      attribution: 'mutual',
      intensity: 0.85,
      entities: ['architecture', 'timeline'],
      myFeeling: '意见不合心里发堵',
      myInterpretation: '还没对齐节奏',
      sharedMatter: { status: 'open_needs_both', summary: '上线节奏待双方确认', settlementRef: null },
      sourceRef: 'events:s01b-0',
    },
    T0,
  ).state;

  state = applyEmotionEvent(
    state,
    {
      audienceScope: 'private',
      sourceRef: 'events:s01b-1',
      confidence: 0.9,
      touchHumanTurn: true,
      delta: { brightness: -0.45, arousal: 0.40, stance: 0.40, openness: -0.35, interest: 0 },
    },
    T0,
  ).state;

  const preWave = { ...state.wave };
  const dig = applyVolitionDigestion(
    state,
    {
      threadId: 'ht-10day',
      noteRef: 'volition:note:day1',
      summary: '冷静下来发现沟通节奏也有我的问题，火气消了大半',
      newFeeling: '火气退了大半，只剩想找机会平和谈完',
      emotionShift: { brightness: 0.25, arousal: -0.20, stance: -0.25, openness: 0.15, interest: 0.05 },
    },
    T0 + 26 * HOUR,
  );
  assert.equal(dig.accepted, true);
  assert.ok(Math.abs(dig.state.wave.brightness) <= Math.abs(preWave.brightness) + 0.001);
  assert.equal(dig.state.threads[0].sharedMatter.status, 'open_needs_both');
  assert.equal(dig.state.threads[0].lifecycle, 'digesting');
  state = dig.state;

  const adv4 = advanceAffect(state, T0 + 4 * DAY);
  const archive = [...adv4.transitionedToDormant];
  assert.equal(archive.length, 1);
  assert.equal(archive[0].lifecycle, 'dormant');
  state = adv4.state;

  const life = applyVolitionLifeActivity(
    state,
    { activity: 'write_life_note', sourceRef: 'volition:note:day5' },
    T0 + 5 * DAY,
  );
  assert.equal(life.accepted, true);
  state = life.state;

  const proj = projectAffectGuidance(state, {
    audience: 'private',
    now: T0 + 10 * DAY,
    archiveRecords: archive,
    queryEntities: ['weather'],
  });
  assert.equal(proj.level, 2);
  assert.ok(proj.reawakenedThread);
  assert.equal(proj.reawakenedThread.threadId, 'ht-10day');
  assert.equal(proj.reawakenedThread.lifecycle, 'reawakened');
  assert.ok(proj.reawakenedThread.intensity <= 0.45);
  assert.equal(proj.reawakenedThread.sharedMatter.status, 'open_needs_both');
  assert.ok(proj.inboxEvent && proj.inboxEvent.kind === 'reentry_reawaken');
  assert.ok(proj.text.includes('约 10 天'));
  assert.ok(proj.text.includes('不单方替双方结案'));
  assert.ok(proj.text.includes(ENGINEERING_IMMUNITY_LINE));
  assert.ok(proj.text.length <= LEVEL2_MAX_CHARS, `len=${proj.text.length}`);
  assert.equal(containsRawNumbersOrEnglishKeys(proj.text), false);
});

// ---------------------------------------------------------------------------
// B-02: reawakened 24h auto-collapse + 7d cooldown + 0.5x bias weight
// ---------------------------------------------------------------------------
test('B-02: reawakened thread has 0.5x bias, collapses after 24h untouched, respects 7d cooldown', () => {
  let state = createInitialV4State(T0);
  const reawakened = {
    threadId: 'ht-re',
    createdAt: T0 - 10 * DAY,
    updatedAt: T0,
    lastTouchedByHumanAt: T0 - 10 * DAY,
    reawakenedAt: T0,
    reawakenCooldownUntil: null,
    originEnd: 'tg-dm',
    audienceScope: 'private_owner_only',
    kind: 'unsettled_friction',
    lifecycle: 'reawakened',
    attribution: 'other',
    biasDirection: defaultBiasForKind('unsettled_friction', 'other'),
    entities: ['topic-a'],
    intensity: 0.4,
    myFeeling: '淡淡余波',
    myInterpretation: '还没完全翻篇',
    sharedMatter: { status: 'open_needs_both', summary: '待谈', settlementRef: null },
    resolutionMode: null,
    digestionCount: 1,
    lastDigestedAt: T0 - 9 * DAY,
    digestionLog: [],
    sourceRef: 'reentry:ht-re',
  };

  const biasHot = computeThreadBias([{ ...reawakened, lifecycle: 'hot' }]);
  const biasRe = computeThreadBias([reawakened]);
  assert.ok(Math.abs(biasRe.brightness - biasHot.brightness * 0.5) < 0.001);

  state = { ...state, threads: [reawakened] };
  const legacyView = projectToLegacyV2Fields(state, T0);
  assert.equal(legacyView.hotThreads[0].expiresAt, T0 + REAWAKEN_TTL_MS);

  const adv25 = advanceAffect(state, T0 + 25 * HOUR);
  assert.equal(adv25.state.threads.length, 0);
  assert.equal(adv25.collapsedReawakened.length, 1);
  const collapsed = adv25.collapsedReawakened[0];
  assert.equal(collapsed.lifecycle, 'dormant');
  assert.equal(collapsed.reawakenCooldownUntil, T0 + REAWAKEN_TTL_MS + REAWAKEN_COOLDOWN_MS);

  const blockedReentry = evaluateReentryReadOnly(adv25.state, [collapsed], {
    queryEntities: ['topic-a'],
    now: T0 + 3 * DAY,
  });
  assert.equal(blockedReentry.reawakenedThread, null);

  const allowedReentry = evaluateReentryReadOnly(adv25.state, [collapsed], {
    queryEntities: ['topic-a'],
    now: T0 + 9 * DAY,
  });
  assert.ok(allowedReentry.reawakenedThread);
  assert.equal(allowedReentry.reawakenedThread.threadId, 'ht-re');
});

// ---------------------------------------------------------------------------
// S-02: 委屈（attribution='other'）vs 愧疚（attribution='self'）明确区分
// ---------------------------------------------------------------------------
test('S-02: distinguishes guilt (self) vs grievance (other) under identical withdrawn negative state', () => {
  const makeState = (attribution) => {
    let s = createInitialV4State(T0);
    s = upsertThreadV4(
      s,
      {
        audienceScope: 'private',
        threadId: `ht-${attribution}`,
        kind: 'unsettled_friction',
        attribution,
        intensity: 0.7,
        myFeeling: attribution === 'self' ? '这次确实是我疏忽了' : '觉得被误会了有点难过',
        myInterpretation: attribution === 'self' ? '理亏' : '希望被理解',
        sourceRef: `events:s02-${attribution}`,
      },
      T0,
    ).state;
    return applyEmotionEvent(
      s,
      {
        audienceScope: 'private',
        sourceRef: `events:s02-ev-${attribution}`,
        confidence: 0.9,
        attribution,
        delta: { brightness: -0.35, arousal: -0.05, stance: -0.35, openness: -0.25, interest: -0.1 },
      },
      T0,
    ).state;
  };

  const projSelf = projectAffectGuidance(makeState('self'), { audience: 'private', now: T0 });
  const projOther = projectAffectGuidance(makeState('other'), { audience: 'private', now: T0 });

  assert.equal(projSelf.level, 2);
  assert.equal(projOther.level, 2);
  assert.ok(projSelf.text.includes('理亏') || projSelf.text.includes('认账'), projSelf.text);
  assert.ok(projOther.text.includes('委屈') || projOther.text.includes('介意'), projOther.text);
  assert.notEqual(projSelf.text, projOther.text);
  assert.equal(containsRawNumbersOrEnglishKeys(projSelf.text), false);
  assert.equal(containsRawNumbersOrEnglishKeys(projOther.text), false);
});

// ---------------------------------------------------------------------------
// S-03: 反反刍护栏（24h 限频 + openness 限幅 + 第 2/3 次单调收敛 + 满 3 次分流）
// ---------------------------------------------------------------------------
test('S-03: anti-rumination enforces 24h cooldown, openness clamp, monotonic convergence on 2nd/3rd digestion, and auto-transition', () => {
  let state = createInitialV4State(T0);
  state = upsertThreadV4(
    state,
    {
      audienceScope: 'private',
      threadId: 'ht-rum',
      kind: 'unsettled_friction',
      attribution: 'other',
      intensity: 0.65,
      myFeeling: '有点气闷',
      myInterpretation: '还没消化完',
      sharedMatter: { status: 'n/a', summary: '', settlementRef: null },
      sourceRef: 'events:s03-0',
    },
    T0,
  ).state;

  state = applyEmotionEvent(
    state,
    {
      audienceScope: 'private',
      sourceRef: 'events:s03-1',
      confidence: 0.95,
      delta: { brightness: -0.45, arousal: 0.35, stance: 0.45, openness: -0.40, interest: -0.20 },
    },
    T0,
  ).state;

  const d1 = applyVolitionDigestion(
    state,
    {
      threadId: 'ht-rum',
      noteRef: 'volition:rum:1',
      summary: '第一次复盘',
      emotionShift: { brightness: -0.40, arousal: 0.40, stance: 0.40, openness: -0.40, interest: -0.30 },
    },
    T0 + 2 * HOUR,
  );
  assert.equal(d1.accepted, true);
  assert.ok(d1.clampedDelta.arousal <= 0.05);
  assert.ok(d1.clampedDelta.brightness >= -0.08);
  assert.ok(d1.clampedDelta.openness >= -0.05);

  const dTooSoon = applyVolitionDigestion(
    d1.state,
    {
      threadId: 'ht-rum',
      noteRef: 'volition:rum:soon',
      summary: '太快再次复盘',
      emotionShift: { brightness: 0.1 },
    },
    T0 + 10 * HOUR,
  );
  assert.equal(dTooSoon.accepted, false);
  assert.equal(dTooSoon.reason, 'digestion_cooldown_24h');

  const d2 = applyVolitionDigestion(
    d1.state,
    {
      threadId: 'ht-rum',
      noteRef: 'volition:rum:2',
      summary: '第二次复盘',
      emotionShift: { brightness: -0.30, arousal: 0.30, stance: 0.30, openness: -0.30, interest: -0.20 },
    },
    T0 + 27 * HOUR,
  );
  assert.equal(d2.accepted, true);
  assert.ok(d2.clampedDelta.brightness >= 0);
  assert.ok(d2.clampedDelta.openness >= 0);
  assert.ok(d2.clampedDelta.arousal <= 0);

  const d3 = applyVolitionDigestion(
    d2.state,
    {
      threadId: 'ht-rum',
      noteRef: 'volition:rum:3',
      summary: '彻底想通放下',
      emotionShift: { brightness: 0.20, openness: 0.20 },
    },
    T0 + 52 * HOUR,
  );
  assert.equal(d3.accepted, true);
  assert.equal(d3.state.threads.length, 0);
  assert.equal(d3.archivedThreads.length, 1);
  assert.equal(d3.archivedThreads[0].lifecycle, 'resolved');
  assert.equal(d3.archivedThreads[0].resolutionMode, 'self_digested');
});

// ---------------------------------------------------------------------------
// S-04: 运维噪声彻底脱钩 + 未消化负面热线程抑制娱乐正向加分 + 阻尼防恒嗨
// ---------------------------------------------------------------------------
test('S-04: health_check is ignored, hot negative thread suppresses fun boost, repeated life notes damp asymptotically', () => {
  const state = createInitialV4State(T0);
  const hc = applyVolitionLifeActivity(state, { activity: 'health_check', sourceRef: 'volition:hc:1' }, T0 + HOUR);
  assert.equal(hc.accepted, false);
  assert.equal(hc.reason, 'ops_health_check_ignored');
  assert.deepEqual(hc.state.baseline, REST_ANCHOR);

  let s = state;
  for (let i = 1; i <= 20; i++) {
    const r = applyVolitionLifeActivity(s, { activity: 'write_life_note', sourceRef: `volition:note:${i}` }, T0 + i * HOUR);
    assert.equal(r.accepted, true);
    s = r.state;
  }
  assert.ok(s.baseline.brightness <= 0.45);
  assert.ok(s.baseline.openness <= 0.80);
  assert.ok(s.baseline.interest <= 0.80);

  const neg = upsertThreadV4(
    state,
    {
      audienceScope: 'private',
      threadId: 'ht-neg',
      kind: 'unsettled_friction',
      attribution: 'other',
      intensity: 0.75,
      sourceRef: 'events:s04-neg',
    },
    T0,
  ).state;
  const sup = applyVolitionLifeActivity(neg, { activity: 'write_life_note', sourceRef: 'volition:note:x' }, T0 + HOUR);
  assert.equal(sup.accepted, false);
  assert.equal(sup.reason, 'suppressed_by_hot_negative_thread');
});

// ---------------------------------------------------------------------------
// S-07: AEGIS 双向铁律（含 upsertThreadV4 缺省 Fail-Closed）+ 禁好感打分
// ---------------------------------------------------------------------------
test('S-07: AEGIS blocks non-private & missing-audience writes on both event and thread, returns empty string for non-private reads', () => {
  const state = createInitialV4State(T0);

  for (const aud of ['group', 'public', 'unknown', 'headless_agent', '', null, undefined]) {
    const r1 = applyEmotionEvent(
      state,
      {
        audienceScope: aud,
        sourceRef: 'events:group-troll',
        confidence: 0.99,
        delta: { brightness: -0.45, openness: -0.45, arousal: 0.45 },
      },
      T0,
    );
    assert.equal(r1.accepted, false);
    assert.equal(r1.reason, 'non_private_audience_blocked');

    const r2 = upsertThreadV4(
      state,
      {
        audienceScope: aud,
        threadId: 'ht-unauth',
        kind: 'unsettled_friction',
        sourceRef: 'events:group-thread',
      },
      T0,
    );
    assert.equal(r2.accepted, false);
    assert.equal(r2.reason, 'non_private_audience_blocked');
  }

  const scoreRes = applyEmotionEvent(
    state,
    {
      audienceScope: 'private',
      sourceRef: 'events:bad-score',
      confidence: 0.9,
      favorability: 88,
      delta: { brightness: 0.2 },
    },
    T0,
  );
  assert.equal(scoreRes.accepted, false);
  assert.equal(scoreRes.reason, 'forbidden_score_field');

  const intense = applyEmotionEvent(
    state,
    {
      audienceScope: 'private',
      sourceRef: 'events:priv-intense',
      confidence: 0.95,
      delta: { brightness: -0.45, arousal: 0.45, stance: 0.45, openness: -0.40, interest: 0 },
    },
    T0,
  ).state;

  for (const aud of ['public', 'group', 'unknown', '']) {
    const out = projectAffectGuidance(intense, { audience: aud, now: T0 });
    assert.equal(out.level, 0);
    assert.equal(out.text, '');
    assert.equal(out.suppressedReason, 'non_private_audience');
  }
});

test('S-05 & Bilateral Guard: unilateral settlement blocked preserving original summary; bilateral_confirmed settles', () => {
  let state = createInitialV4State(T0);
  state = upsertThreadV4(
    state,
    {
      audienceScope: 'private',
      threadId: 'ht-shared',
      kind: 'open_shared_topic',
      attribution: 'mutual',
      intensity: 0.6,
      sharedMatter: { status: 'open_needs_both', summary: '共同约定待拍板原话', settlementRef: null },
      sourceRef: 'events:shared-1',
    },
    T0,
  ).state;

  const uni = upsertThreadV4(
    state,
    {
      audienceScope: 'private',
      threadId: 'ht-shared',
      actor: 'agent_only',
      sharedMatter: { status: 'settled', summary: '我单方面觉得解决了', settlementRef: null },
      sourceRef: 'events:shared-uni',
    },
    T0 + HOUR,
  );
  assert.equal(uni.unilateralBlocked, true);
  assert.equal(uni.thread.sharedMatter.status, 'open_needs_both');
  assert.equal(uni.thread.sharedMatter.summary, '共同约定待拍板原话');

  const bi = upsertThreadV4(
    uni.state,
    {
      audienceScope: 'private',
      threadId: 'ht-shared',
      actor: 'bilateral_confirmed',
      sharedMatter: { status: 'settled', summary: '双方当面谈妥', settlementRef: 'events:bilateral-ok' },
      sourceRef: 'events:bilateral-ok',
    },
    T0 + 2 * HOUR,
  );
  assert.equal(bi.unilateralBlocked, false);
  assert.equal(bi.thread.sharedMatter.status, 'settled');
  assert.equal(bi.thread.resolutionMode, 'bilateral_settled');
  assert.equal(bi.state.threads.length, 0);
});

// ---------------------------------------------------------------------------
// S-08: 冷启动防假重逢 + 顶层未包裹 V4 迁移 + 逆投影 + Archive 容量(>60)三级裁剪
// ---------------------------------------------------------------------------
test('S-08: V3->V4 & top-level V4 migration, legacy v1 projection, archive fold & >60 capacity pruning', () => {
  const legacy = {
    schema: 'morph-affect-state/v1',
    version: '0.1.0',
    updatedAt: T0 - 2 * HOUR,
    shortTerm: { valence: 0.25, focus: 0.85, tension: 0.05 },
    midTerm: { valence: 0.30, energy: 0.82 },
    hotThreads: [
      {
        threadId: 'ht-legacy',
        kind: 'open_shared_topic',
        myFeeling: '旧热脉络',
        myInterpretation: '待聊',
        sharedMatter: { status: 'open_needs_both', summary: '模型切换', settlementRef: null },
        sourceRef: 'events:legacy-1',
      },
    ],
  };

  const migrated = migrateV3ToV4State(legacy, T0);
  assert.equal(migrated.schemaVersion, V4_SCHEMA_VERSION);
  assert.equal(migrated.lastInteractiveHumanTurnAt, T0 - 2 * HOUR);
  assert.equal(migrated.threads.length, 1);

  // Minor 1: top-level unwrapped v4State must preserve baseline/threads instead of resetting
  const normalizedTop = migrateV3ToV4State(migrated, T0);
  assert.equal(normalizedTop.threads.length, 1);
  assert.equal(normalizedTop.baseline.brightness, migrated.baseline.brightness);

  const proj = projectToLegacyV2Fields(migrated, T0);
  assert.equal(proj.schema, LEGACY_SCHEMA);
  assert.equal(proj.hotThreads[0].audienceScope, 'private_owner_only');
  assert.equal(proj.v4.schemaVersion, 4);

  // Crash-idempotent fold & >60 capacity pruning priority (open_needs_both > dormant > resolved n/a)
  const bulk = [];
  for (let i = 0; i < 45; i++) {
    bulk.push({
      threadId: `t-res-${i}`,
      updatedAt: T0 - (i + 1) * HOUR,
      lifecycle: 'resolved',
      sharedMatter: { status: 'n/a' },
    });
  }
  for (let i = 0; i < 20; i++) {
    bulk.push({
      threadId: `t-open-${i}`,
      updatedAt: T0 - (40 + i) * DAY, // 40..59 days (<90d), older than resolved items!
      lifecycle: 'dormant',
      sharedMatter: { status: 'open_needs_both' },
    });
  }
  bulk.push({
    threadId: 't-dup',
    updatedAt: T0 - 5 * DAY,
    lifecycle: 'dormant',
    intensity: 0.8,
  });
  bulk.push({
    threadId: 't-dup',
    updatedAt: T0 - 2 * DAY,
    lifecycle: 'dormant',
    intensity: 0.4,
  });

  const folded = foldArchiveRecords(bulk, ['t-res-0']);
  assert.equal(folded.some((r) => r.threadId === 't-res-0'), false);
  assert.equal(folded.find((r) => r.threadId === 't-dup').intensity, 0.4);

  const pruned = pruneArchive(folded, T0, { maxItems: 60, ttlDays: 30, openMatterTtlDays: 90 });
  assert.equal(pruned.length, 60);
  // All 20 open_needs_both items MUST survive despite being older than resolved items
  const survivedOpen = pruned.filter((r) => r.sharedMatter?.status === 'open_needs_both');
  assert.equal(survivedOpen.length, 20);
});

// ---------------------------------------------------------------------------
// S-09: 三档 Deadzone 死区静默零矫情 + 施密特迟滞防抖 + 字数硬上限 + 静默重逢不污染 deadzone
// ---------------------------------------------------------------------------
test('S-09: Level 0 deadzone silent, hysteresis prevents flicker, L1<=80 & L2<=240, quiet reunion keeps vector deadzoneLevel=0', () => {
  const calm = createInitialV4State(T0);

  const mild = applyEmotionEvent(
    calm,
    {
      audienceScope: 'private',
      sourceRef: 'events:s09-mild',
      confidence: 0.9,
      delta: { brightness: 0.08, arousal: 0.05, stance: 0.04, openness: 0.05, interest: 0.06 },
    },
    T0,
  ).state;

  const p0 = projectAffectGuidance(mild, { audience: 'private', now: T0 });
  assert.equal(p0.level, 0);
  assert.equal(p0.text, '');
  assert.equal(p0.suppressedReason, 'deadzone_silent');

  // Quiet 48h reunion with calm vector: level=2 (due to silenceHours>=24), but nextDeadzoneLevel stays 0 (Minor 3)
  const quietReunion = projectAffectGuidance(calm, { audience: 'private', now: T0 + 48 * HOUR });
  assert.equal(quietReunion.level, 2);
  assert.equal(quietReunion.nextDeadzoneLevel, 0);

  const ripple = applyEmotionEvent(
    calm,
    {
      audienceScope: 'private',
      sourceRef: 'events:s09-ripple',
      confidence: 0.9,
      delta: { brightness: 0.22, interest: 0.20 },
    },
    T0,
  ).state;
  const p1 = projectAffectGuidance(ripple, { audience: 'private', now: T0 });
  assert.equal(p1.level, 1);
  assert.ok(p1.text.length > 0 && p1.text.length <= LEVEL1_MAX_CHARS, `L1 len=${p1.text.length}`);
  assert.equal(containsRawNumbersOrEnglishKeys(p1.text), false);

  const boundaryEff = { ...REST_ANCHOR, brightness: REST_ANCHOR.brightness + 0.15 * 0.85 };
  assert.equal(computeDeviation(boundaryEff, 0).baseLevel, 0);
  assert.equal(computeDeviation(boundaryEff, 1).baseLevel, 1);

  let crowded = createInitialV4State(T0);
  const evicted = [];
  for (let i = 1; i <= MAX_ACTIVE_THREADS + 2; i++) {
    const r = upsertThreadV4(
      crowded,
      {
        audienceScope: 'private',
        threadId: `ht-cap-${i}`,
        kind: 'open_shared_topic',
        intensity: 0.3 + i * 0.08,
        sourceRef: `events:cap-${i}`,
      },
      T0 + i * 1000,
    );
    crowded = r.state;
    evicted.push(...r.evictedToDormant);
  }
  assert.equal(crowded.threads.length, MAX_ACTIVE_THREADS);
  assert.equal(evicted.length, 2);
  assert.equal(evicted[0].lifecycle, 'dormant');
});

// ---------------------------------------------------------------------------
// Carbon High Review Regressions (Major 1, Major 2, Major 3, Major 4B, Minors)
// ---------------------------------------------------------------------------
test('Reg-M1: upsertThreadV4 advances time first (no retroactive bias bleed across 48h calm gap)', () => {
  const calm = createInitialV4State(T0);
  const T1 = T0 + 48 * HOUR;

  const up = upsertThreadV4(
    calm,
    {
      audienceScope: 'private',
      threadId: 'ht-late',
      kind: 'unsettled_friction',
      attribution: 'other',
      intensity: 0.9,
      sourceRef: 'events:late-1',
    },
    T1,
  );
  assert.equal(up.accepted, true);
  assert.equal(up.state.updatedAt, T1);
  // Baseline must STILL be REST_ANCHOR (not retroactively dragged down during past 48h calm period!)
  assert.equal(up.state.baseline.brightness, REST_ANCHOR.brightness);

  // Immediately projecting at T1 must also preserve REST_ANCHOR baseline
  const proj = projectAffectGuidance(up.state, { audience: 'private', now: T1 });
  assert.equal(proj.effective.brightness, REST_ANCHOR.brightness);

  // Touching existing thread with touchHumanTurn: true MUST refresh lastTouchedByHumanAt to T2
  const T2 = T1 + 10 * HOUR;
  const touched = upsertThreadV4(
    up.state,
    {
      ...up.thread,
      audienceScope: 'private',
      touchHumanTurn: true,
      sourceRef: 'events:late-touch',
    },
    T2,
  );
  assert.equal(touched.thread.lastTouchedByHumanAt, T2);
});

test('Reg-M2: applyVolitionDigestion(targetLifecycle=self_digested) on 1st digestion NEVER resolves open_needs_both', () => {
  let state = createInitialV4State(T0);
  state = upsertThreadV4(
    state,
    {
      audienceScope: 'private',
      threadId: 'ht-open-dig',
      kind: 'unsettled_friction',
      attribution: 'mutual',
      intensity: 0.7,
      entities: ['budget'],
      sharedMatter: { status: 'open_needs_both', summary: '预算分配双方未定', settlementRef: null },
      sourceRef: 'events:m2-0',
    },
    T0,
  ).state;

  const d1 = applyVolitionDigestion(
    state,
    {
      threadId: 'ht-open-dig',
      noteRef: 'volition:m2:1',
      summary: '我自己不气了，但预算还是得一起定',
      targetLifecycle: 'self_digested',
      emotionShift: { brightness: 0.15 },
    },
    T0 + 4 * HOUR,
  );
  assert.equal(d1.accepted, true);
  assert.equal(d1.archivedThreads.length, 1);
  assert.equal(d1.archivedThreads[0].lifecycle, 'dormant'); // NOT resolved!
  assert.equal(d1.archivedThreads[0].sharedMatter.status, 'open_needs_both');

  // Reentry 3 days later MUST still be able to reawaken this open bilateral matter
  const reentry = evaluateReentryReadOnly(d1.state, d1.archivedThreads, {
    queryEntities: ['budget'],
    now: T0 + 3 * DAY,
  });
  assert.ok(reentry.reawakenedThread);
  assert.equal(reentry.reawakenedThread.threadId, 'ht-open-dig');
});

test('Reg-M3: positive/warm/care threads NEVER project anger, grievance, guilt, or cold-war wording', () => {
  const forbiddenWords = ['火气', '委屈', '理亏', '认账', '冷暴力', '轻疙瘩'];

  for (const kind of ['post_repair_warmth', 'shared_resonance', 'lingering_care', 'open_shared_topic']) {
    let state = createInitialV4State(T0);
    state = upsertThreadV4(
      state,
      {
        audienceScope: 'private',
        threadId: `ht-${kind}`,
        kind,
        attribution: 'other',
        intensity: 0.7,
        sourceRef: `events:m3-${kind}`,
      },
      T0,
    ).state;

    // Simulate positive warmth with soft withdrawn stance (-0.20) typical of post_repair_warmth
    state = applyEmotionEvent(
      state,
      {
        audienceScope: 'private',
        sourceRef: `events:m3-ev-${kind}`,
        confidence: 0.9,
        delta: { brightness: 0.30, stance: -0.22, openness: 0.20, interest: 0.15 },
      },
      T0,
    ).state;

    const liveProj = projectAffectGuidance(state, { audience: 'private', now: T0 });
    for (const w of forbiddenWords) {
      assert.equal(liveProj.text.includes(w), false, `live ${kind} leaked "${w}": ${liveProj.text}`);
    }

    // 4-day dormancy + 5-day reunion projection
    const adv = advanceAffect(state, T0 + 4 * DAY);
    const reunionProj = projectAffectGuidance(adv.state, {
      audience: 'private',
      now: T0 + 5 * DAY,
      archiveRecords: adv.transitionedToDormant,
    });
    for (const w of forbiddenWords) {
      assert.equal(reunionProj.text.includes(w), false, `reunion ${kind} leaked "${w}": ${reunionProj.text}`);
    }
    assert.equal(containsRawNumbersOrEnglishKeys(reunionProj.text), false);
  }
});

test('Reg-M4B & Clock-Rollback: runtime guard scrubs raw decimals & English keys in digestionLog; rollback & simultaneous expiry safe', () => {
  let state = createInitialV4State(T0);
  // Two threads expiring at the exact same timestamp T0 + 72h
  state = upsertThreadV4(
    state,
    { audienceScope: 'private', threadId: 'ht-sim-1', kind: 'lingering_care', intensity: 0.5, sourceRef: 'events:sim1' },
    T0,
  ).state;
  state = upsertThreadV4(
    state,
    { audienceScope: 'private', threadId: 'ht-sim-2', kind: 'open_shared_topic', intensity: 0.6, sourceRef: 'events:sim2' },
    T0,
  ).state;

  // Clock rollback (now < updatedAt) must not produce NaN or mutate updatedAt backwards
  const back = advanceAffect(state, T0 - 5 * HOUR);
  assert.equal(back.state.updatedAt, T0);
  assert.equal(back.state.threads.length, 2);

  // Simultaneous expiry at T0 + 72h
  const simExp = advanceAffect(state, T0 + HOT_TTL_MS);
  assert.equal(simExp.state.threads.length, 0);
  assert.equal(simExp.transitionedToDormant.length, 2);

  // Runtime scrubber against dirty digestionLog summary containing v0.2 / 0.25 / openness
  const dirtyArchive = [
    {
      threadId: 'ht-dirty',
      createdAt: T0 - 10 * DAY,
      updatedAt: T0 - 6 * DAY,
      lastTouchedByHumanAt: T0 - 10 * DAY,
      lifecycle: 'dormant',
      kind: 'unsettled_friction',
      attribution: 'mutual',
      intensity: 0.5,
      digestionLog: [
        { at: T0 - 9 * DAY, by: 'volition', noteRef: 'volition:n1', summary: '关于 v0.2 方案 openness 降了 0.25 但已经释怀' },
      ],
      sharedMatter: { status: 'open_needs_both', summary: '待谈', settlementRef: null },
      sourceRef: 'events:dirty',
    },
  ];
  const proj = projectAffectGuidance(createInitialV4State(T0 - 5 * DAY), {
    audience: 'private',
    now: T0,
    archiveRecords: dirtyArchive,
  });
  assert.equal(containsRawNumbersOrEnglishKeys(proj.text), false, `leaked forbidden token: ${proj.text}`);
  assert.ok(proj.text.includes(ENGINEERING_IMMUNITY_LINE));
});


test('P1-106-fix: soft-headroom damping prevents hard 1.0 ceiling saturation while keeping reverse pull sharp', () => {
  let s = createInitialV4State(T0);
  for (let i = 0; i < 20; i++) {
    s = applyEmotionEvent(
      s,
      {
        audienceScope: 'private',
        sourceRef: `events:sat-${i}`,
        confidence: 0.9,
        delta: { brightness: 0.30, arousal: 0.30, stance: 0.30, openness: 0.30, interest: 0.30 },
      },
      T0 + i * 60_000,
    ).state;
  }
  for (const dim of AFFECT_DIMS) {
    assert.ok(s.baseline[dim] < 0.995, `baseline.${dim} pinned at ${s.baseline[dim]}`);
    assert.ok(s.wave[dim] < 0.65, `wave.${dim} pinned at ${s.wave[dim]}`);
  }
  // Reverse impulse toward anchor stays un-damped and immediately pulls effective value down
  const preB = s.baseline.brightness;
  const rev = applyEmotionEvent(
    s,
    {
      audienceScope: 'private',
      sourceRef: 'events:sat-reverse',
      confidence: 0.9,
      delta: { brightness: -0.24, arousal: 0, stance: 0, openness: -0.20, interest: 0 },
    },
    T0 + 21 * 60_000,
  ).state;
  assert.ok(rev.baseline.brightness <= preB - 0.055, 'reverse pull should remain responsive');
});
