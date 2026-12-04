import assert, { test } from './assert';
import {
  ABLATABLE, exploreStart, getAblations, getDeepThresholds, policyVersion, setAblations, isDeep,
  modelScale, normalizeBounds, setDeepThresholds, taskEffort, TYPE_PREFS, typePrefs, typeTrusted, type Bounds,
} from '../src/policy';
import { EFFORT_LEVELS, rank, type Effort } from '../src/effort';
import type { TaskProfile } from '../src/types';
import type { TaskType } from '../src/questions';

const ALL: Bounds = { min: 'low', max: 'max' };
const UP_TO_HIGH: Bounds = { min: 'low', max: 'high' };

const profile = (p: Partial<TaskProfile>): TaskProfile => ({
  taskType: 'code', typeConfidence: 0.8, deep: 0.2, source: 'jev', ...p,
});
const OPUS55 = 'claude-opus-5-5';
const HIGH_DEFAULT_MODELS = ['claude-mythos-5-1', 'claude-opus-4-8', null] as const;

test('model scale: the 5.5 models read the default-medium table; Mythos, Fable, earlier Opus and an unknown model the default-high one', () => {
  for (const m of ['claude-opus-5-5', 'claude-opus-5-5[1m]', 'claude-sonnet-5-5', 'opus']) assert.equal(modelScale(m), 'medium-default', m);
  for (const m of ['claude-mythos-5-1', 'claude-fable-5-1', 'claude-opus-5', 'claude-opus-4-8', null]) assert.equal(modelScale(m), 'high-default', String(m));
  for (const m of ['claude-mythos-5-2', 'claude-fable-5-2', 'claude/claude-mythos-5-2', 'claude-fable-5-2[1m]']) assert.equal(modelScale(m), 'fable-5.2', m);
  for (const m of ['gpt-6-astra', 'gpt-6-astra-900k']) assert.equal(modelScale(m), 'astra', m);
});

test('task: Astra starts code and prose at medium, research at high, routine work low; deep code at xhigh and deep research at max', () => {
  const start: Array<[TaskType, Effort, Effort]> = [
    ['chat', 'low', 'low'], ['operate', 'low', 'medium'], ['explain', 'medium', 'high'], ['write', 'medium', 'high'],
    ['design', 'medium', 'high'], ['code', 'medium', 'xhigh'], ['research', 'high', 'max'],
  ];
  for (const [taskType, base, deep] of start) {
    assert.equal(taskEffort(profile({ taskType }), ALL, 'gpt-6-astra').effort, base, `Astra ${taskType}`);
    assert.equal(taskEffort(profile({ taskType, typeConfidence: 0.9, deep: 0.99 }), ALL, 'gpt-6-astra-900k').effort, deep, `Astra deep ${taskType}`);
  }
  assert.equal(taskEffort(profile({ taskType: 'code', typeConfidence: 0.1 }), ALL, 'gpt-6-astra').effort, 'high', 'an unsure kind starts at high on Astra too');
});

test('task: each kind starts at its base on its model\'s table (Opus 5.5 low for code and chat, Mythos a step up)', () => {
  const opus55: Array<[TaskType, Effort]> = [
    ['chat', 'low'], ['operate', 'medium'], ['explain', 'medium'], ['write', 'medium'], ['design', 'medium'], ['code', 'low'], ['research', 'medium'],
  ];
  const highDefault: Array<[TaskType, Effort]> = [
    ['chat', 'low'], ['operate', 'low'], ['explain', 'medium'], ['write', 'medium'], ['design', 'medium'], ['code', 'medium'], ['research', 'high'],
  ];
  for (const [taskType, effort] of opus55) {
    assert.equal(taskEffort(profile({ taskType }), ALL, OPUS55).effort, effort, `Opus 5.5 ${taskType}`);
    assert.equal(taskEffort(profile({ taskType, source: 'heuristic', typeConfidence: 0.5 }), ALL, OPUS55).effort, effort, `Opus 5.5 heuristic ${taskType}`);
  }
  for (const model of HIGH_DEFAULT_MODELS) {
    for (const [taskType, effort] of highDefault) assert.equal(taskEffort(profile({ taskType }), ALL, model).effort, effort, `${model} ${taskType}`);
  }
});

test('task: without deep reasoning the task level never exceeds its base, whatever the kind and model', () => {
  for (const [model, scale] of [[OPUS55, 'medium-default'], ['claude-mythos-5-1', 'high-default']] as const) {
    for (const taskType of ['chat', 'explain', 'operate', 'write', 'design', 'research', 'code'] as const) {
      for (const deep of [0, 0.3, 0.49]) {
        assert.equal(taskEffort(profile({ taskType, deep }), ALL, model).effort, TYPE_PREFS[scale][taskType].base, `${model} ${taskType} ${deep}`);
      }
    }
  }
});

test('task: a task that needs something worked out starts at its kind\'s deep level, never at max', () => {
  const opus55: Array<[TaskType, Effort]> = [
    ['chat', 'low'], ['operate', 'high'], ['explain', 'high'], ['write', 'high'], ['design', 'high'], ['code', 'high'], ['research', 'xhigh'],
  ];
  const highDefault: Array<[TaskType, Effort]> = [
    ['chat', 'low'], ['operate', 'medium'], ['explain', 'high'], ['write', 'high'], ['design', 'high'], ['code', 'xhigh'], ['research', 'xhigh'],
  ];
  for (const [taskType, effort] of opus55) assert.equal(taskEffort(profile({ taskType, typeConfidence: 0.9, deep: 0.99 }), ALL, OPUS55).effort, effort, `Opus 5.5 ${taskType}`);
  for (const [taskType, effort] of highDefault) assert.equal(taskEffort(profile({ taskType, typeConfidence: 0.9, deep: 0.99 }), ALL, 'claude-mythos-5-1').effort, effort, `Mythos ${taskType}`);
  const d = taskEffort(profile({ taskType: 'write', typeConfidence: 0.9, deep: 0.62 }), ALL, OPUS55);
  assert.ok(d.reasons.some((r) => r.includes('deep reasoning')), d.reasons.join('; '));
  assert.deepEqual(typePrefs(profile({ taskType: 'research', typeConfidence: 0.9, deep: 0.6 }), OPUS55), { floor: 'medium', base: 'xhigh', deep: 'xhigh' });
});

test('task: code on Opus 5.5 starts low (raised when a check fails again), on the default-high table at medium', () => {
  assert.deepEqual(typePrefs(profile({ taskType: 'code' }), OPUS55), { floor: 'low', base: 'low', deep: 'high' });
  assert.deepEqual(typePrefs(profile({ taskType: 'code' })), { floor: 'medium', base: 'medium', deep: 'xhigh' });
});

test('task: low kind confidence skips the kind range for the untrusted one (the general default, high; deep adds nothing)', () => {
  assert.equal(taskEffort(profile({ taskType: 'chat', typeConfidence: 0.1 }), ALL).effort, 'high');
  assert.equal(taskEffort(profile({ taskType: 'chat', typeConfidence: 0.1, deep: 0.8 }), ALL).effort, 'high');
});

test('task: an old journaled profile without deep (task.v2 fields) is an untrusted kind and does not throw', () => {
  const old = { taskType: 'analysis', typeConfidence: 0.9, difficulty: 2, stakes: 0.1, source: 'jev' } as unknown as TaskProfile;
  assert.equal(typeTrusted(old), false);
  assert.equal(isDeep(old), false, 'missing deep counts as 0.4: neither deep nor confidently shallow');
  assert.deepEqual(typePrefs(old), { floor: 'low', base: 'high', deep: 'high' });
  const d = taskEffort(old, ALL);
  assert.equal(d.effort, 'high');
  // a known v3 kind with a missing or non-finite deep keeps its start and does not throw
  const noDeep = { taskType: 'chat', typeConfidence: 0.9, source: 'jev' } as unknown as TaskProfile;
  assert.deepEqual(typePrefs(noDeep), { floor: 'low', base: 'low', deep: 'low' });
  assert.deepEqual(typePrefs(profile({ taskType: 'chat', typeConfidence: 0.9, deep: Number.NaN })), { floor: 'low', base: 'low', deep: 'low' });
});

test('task: bounds clamp the task level', () => {
  assert.equal(taskEffort(profile({ taskType: 'research', deep: 0.9 }), { min: 'low', max: 'medium' }).effort, 'medium');
  assert.equal(taskEffort(profile({ taskType: 'chat', typeConfidence: 0.9, deep: 0.1 }), { min: 'medium', max: 'max' }).effort, 'medium');
  assert.equal(taskEffort(profile({ taskType: 'write', deep: 0.9 }), UP_TO_HIGH).effort, 'high');
});

test('task: misordered bounds are swapped, not fatal', () => {
  assert.deepEqual(normalizeBounds({ min: 'high', max: 'low' }), { min: 'low', max: 'high' });
  assert.deepEqual(normalizeBounds(ALL), ALL);
  assert.equal(taskEffort(profile({ taskType: 'research', deep: 0.9 }), { min: 'high', max: 'low' }).effort, 'high');
  assert.equal(taskEffort(profile({ taskType: 'chat', typeConfidence: 0.9, deep: 0.1 }), { min: 'high', max: 'low' }).effort, 'low');
});

test('kind trust: start follows the kind from 0.35', () => {
  const chat = { floor: 'low', base: 'low', deep: 'low' };
  assert.deepEqual(typePrefs(profile({ taskType: 'chat', typeConfidence: 0.8, deep: 0.1 })), chat);
  assert.deepEqual(typePrefs(profile({ taskType: 'chat', typeConfidence: 0.44, deep: 0.1 })), chat);
  // not deep (deep < 0.5): the kind's base
  assert.deepEqual(typePrefs(profile({ taskType: 'chat', typeConfidence: 0.9, deep: 0.4 })), chat);
  assert.deepEqual(typePrefs(profile({ taskType: 'research', typeConfidence: 0.6, deep: 0.2 })), { floor: 'medium', base: 'high', deep: 'xhigh' });
  assert.deepEqual(typePrefs(profile({ taskType: 'write', typeConfidence: 0.9, deep: 0.35 })), { floor: 'low', base: 'medium', deep: 'high' });
  assert.deepEqual(typePrefs(profile({ taskType: 'code', typeConfidence: 0.4 })), { floor: 'medium', base: 'medium', deep: 'xhigh' });
  assert.deepEqual(typePrefs(profile({ taskType: 'write', typeConfidence: 0.5, deep: 0.3, source: 'heuristic' })), { floor: 'low', base: 'medium', deep: 'high' });
  assert.deepEqual(typePrefs(profile({ taskType: 'chat', typeConfidence: 0.5, deep: 0.1, source: 'heuristic' })), chat);
  assert.equal(typeTrusted(profile({ taskType: 'chat', typeConfidence: 0.2, source: 'heuristic' })), true);
  // below 0.35 a Jev kind is not trusted at all
  assert.equal(typeTrusted(profile({ taskType: 'chat', typeConfidence: 0.2 })), false);
  assert.deepEqual(typePrefs(profile({ taskType: 'chat', typeConfidence: 0.2 })), { floor: 'low', base: 'high', deep: 'high' });
});


const KINDS = ['chat', 'explain', 'operate', 'write', 'research', 'code'] as const;

test('v4: bounds low..high clamp every kind, confidence and deep to ≤ high', () => {
  for (const taskType of KINDS) {
    for (const deep of [0, 0.3, 0.55, 1]) {
      for (const typeConfidence of [0.2, 0.9]) {
        const e = taskEffort(profile({ taskType, deep, typeConfidence }), UP_TO_HIGH).effort;
        assert.ok(['low', 'medium', 'high'].includes(e), `${taskType} ${deep} ${typeConfidence} → ${e}`);
      }
    }
  }
});

test('deep thresholds are per-backend and fall back to neutral defaults when invalid', () => {
  const write08 = profile({ taskType: 'write', typeConfidence: 0.9, deep: 0.8 });
  try {
    setDeepThresholds({ yes: 0.88, no: 0.3 });
    assert.deepEqual(getDeepThresholds(), { yes: 0.88, no: 0.3 });
    // 0.8 is below the calibrated yes: a confident, not-deep-enough write stays medium
    assert.equal(taskEffort(write08, ALL).effort, 'medium');
    assert.equal(taskEffort(profile({ taskType: 'write', typeConfidence: 0.9, deep: 0.9 }), ALL).effort, 'high');
    setDeepThresholds({ yes: 0.2, no: 0.6 });
    assert.deepEqual(getDeepThresholds(), { yes: 0.5, no: 0.3 });
  } finally {
    setDeepThresholds({ yes: 0.5, no: 0.3 });
  }
});


test('ablations switch off exactly one rule each and are recorded in the policy version', () => {
  const deepResearch = profile({ taskType: 'research', typeConfidence: 0.9, deep: 0.95 });
  try {
    setDeepThresholds({ yes: 0.88, no: 0.3 });
    assert.deepEqual([...ABLATABLE], ['r1']);
    assert.equal(policyVersion(), 'policy.v19');
    assert.equal(taskEffort(deepResearch, ALL).effort, 'xhigh');

    setAblations(['r1']);
    assert.equal(taskEffort(deepResearch, ALL).effort, 'high');
    assert.equal(policyVersion(), 'policy.v19-ablate:r1');
    setAblations(['bogus']);
    assert.deepEqual(getAblations(), []);
    assert.equal(policyVersion(), 'policy.v19');
  } finally {
    setAblations([]);
    setDeepThresholds({ yes: 0.5, no: 0.3 });
  }
});

test('decision 7: exploration moves the start one level up or down inside medium..max, with probability p', () => {
  // roll < p explores; coin < 0.5 is down
  assert.equal(exploreStart('high', ALL, 0.1, 0.05, 0.2), 'medium');
  assert.equal(exploreStart('high', ALL, 0.1, 0.05, 0.7), 'xhigh');
  assert.equal(exploreStart('high', ALL, 0.1, 0.1, 0.7), null, 'roll ≥ p: no exploration');
  assert.equal(exploreStart('high', ALL, 0, 0, 0.7), null, 'p 0 never explores');
  assert.equal(exploreStart('medium', ALL, 1, 0.5, 0.2), null, 'below medium is outside the range');
  assert.equal(exploreStart('max', ALL, 1, 0.5, 0.7), null, 'above max does not exist');
  assert.equal(exploreStart('xhigh', ALL, 1, 0.5, 0.7), 'max');
  assert.equal(exploreStart('high', UP_TO_HIGH, 1, 0.5, 0.7), null, 'the configured bounds hold');
  assert.equal(exploreStart('low', ALL, 1, 0.5, 0.7), 'medium');
  // equal odds: over a uniform coin, half the moves go each way
  const moves = Array.from({ length: 100 }, (_, i) => exploreStart('high', ALL, 1, 0, (i + 0.5) / 100));
  assert.equal(moves.filter((m) => m === 'medium').length, 50);
  assert.equal(moves.filter((m) => m === 'xhigh').length, 50);
});

test('task: Mythos and Fable 5.2 follow their own table, code at medium, research at high, deep research at max', () => {
  const starts: Array<[TaskType, Effort, Effort]> = [
    ['chat', 'low', 'low'], ['operate', 'low', 'high'], ['explain', 'medium', 'high'], ['write', 'medium', 'high'],
    ['design', 'medium', 'high'], ['code', 'medium', 'high'], ['research', 'high', 'max'],
  ];
  for (const model of ['claude/claude-mythos-5-2', 'claude-fable-5-2']) {
    for (const [taskType, base, deep] of starts) {
      assert.equal(taskEffort(profile({ taskType }), ALL, model).effort, base, `${model} ${taskType}`);
      assert.equal(taskEffort(profile({ taskType, typeConfidence: 0.9, deep: 0.99 }), ALL, model).effort, deep, `${model} deep ${taskType}`);
    }
  }
});

test('task: Gemini 4 Argon follows its own three-level table and never starts above high', () => {
  const starts: Array<[TaskType, Effort, Effort]> = [
    ['chat', 'low', 'low'], ['operate', 'low', 'medium'], ['explain', 'medium', 'high'], ['write', 'medium', 'high'],
    ['design', 'medium', 'high'], ['code', 'medium', 'high'], ['research', 'high', 'high'],
  ];
  for (const model of ['antigravity/gemini-4-argon', 'gemini-4-argon']) {
    assert.equal(modelScale(model), 'argon', model);
    for (const [taskType, base, deep] of starts) {
      assert.equal(taskEffort(profile({ taskType }), ALL, model).effort, base, `${model} ${taskType}`);
      assert.equal(taskEffort(profile({ taskType, typeConfidence: 0.9, deep: 0.99 }), ALL, model).effort, deep, `${model} deep ${taskType}`);
    }
  }
});

test('model scale: GPT-6.2 Astra and Sol and Gemini 4 Carbon, Neon and Hydrogen read their own tables', () => {
  const cases = [
    [['gpt-6.2-astra', 'codex/gpt-6.2-astra', 'gpt-6.2-astra-900k', 'codex/gpt-6.2-astra[1m]'], 'astra-6.2'],
    [['gpt-6.2-sol', 'codex/gpt-6.2-sol', 'codex/gpt-6.2-sol[1m]'], 'sol-6.2'],
    [['codex/gpt-6.1-sol'], 'sol-6.1'],
    [['hakimi/gemini-4-argon', 'antigravity/gemini-4-argon-trial'], 'argon'],
    [['hakimi/gemini-4-carbon', 'antigravity/gemini-4-carbon', 'gemini-4-carbon[1m]'], 'carbon'],
    [['hakimi/gemini-4-neon', 'antigravity/gemini-4-neon', 'gemini-4-neon[1m]'], 'neon'],
    [['hakimi/gemini-4-hydrogen', 'antigravity/gemini-4-hydrogen', 'gemini-4-hydrogen[1m]'], 'hydrogen'],
  ] as const;
  for (const [models, scale] of cases) for (const m of models) assert.equal(modelScale(m), scale, m);
});

const ALL_KINDS: TaskType[] = ['chat', 'operate', 'explain', 'write', 'design', 'code', 'research'];

/** Each kind's start and deep start on a model, checked through taskEffort with the full range. */
function checkStarts(model: string, starts: Record<TaskType, [Effort, Effort]>): void {
  for (const taskType of ALL_KINDS) {
    const [base, deep] = starts[taskType];
    assert.equal(taskEffort(profile({ taskType }), ALL, model).effort, base, `${model} ${taskType}`);
    assert.equal(taskEffort(profile({ taskType, typeConfidence: 0.9, deep: 0.99 }), ALL, model).effort, deep, `${model} deep ${taskType}`);
  }
}

test('task: GPT-6.2 Astra starts code at medium and prose at high, research at high; deep code and prose at xhigh, deep research at max', () => {
  for (const model of ['codex/gpt-6.2-astra', 'gpt-6.2-astra-900k[1m]']) {
    checkStarts(model, {
      chat: ['low', 'low'], operate: ['low', 'high'], explain: ['high', 'xhigh'], write: ['high', 'xhigh'],
      design: ['high', 'xhigh'], code: ['medium', 'xhigh'], research: ['high', 'max'],
    });
  }
});

test('task: GPT-6.2 Sol starts operations at medium (its low falls far behind on Terminal-Bench), otherwise as 6.2 Astra', () => {
  for (const model of ['codex/gpt-6.2-sol', 'gpt-6.2-sol[1m]']) {
    checkStarts(model, {
      chat: ['low', 'low'], operate: ['medium', 'high'], explain: ['high', 'xhigh'], write: ['high', 'xhigh'],
      design: ['high', 'xhigh'], code: ['medium', 'xhigh'], research: ['high', 'max'],
    });
  }
});

test('task: Gemini 4 Carbon starts code and prose at medium, research at high, and never starts above high', () => {
  for (const model of ['hakimi/gemini-4-carbon', 'antigravity/gemini-4-carbon']) {
    checkStarts(model, {
      chat: ['low', 'low'], operate: ['low', 'high'], explain: ['medium', 'high'], write: ['medium', 'high'],
      design: ['medium', 'high'], code: ['medium', 'high'], research: ['high', 'high'],
    });
  }
});

test('task: Gemini 4 Neon starts operations, code and prose at medium; deep research at xhigh, its top level', () => {
  for (const model of ['hakimi/gemini-4-neon', 'antigravity/gemini-4-neon']) {
    checkStarts(model, {
      chat: ['low', 'low'], operate: ['medium', 'high'], explain: ['medium', 'high'], write: ['medium', 'high'],
      design: ['medium', 'high'], code: ['medium', 'high'], research: ['high', 'xhigh'],
    });
  }
});

test('task: Gemini 4 Hydrogen starts operations at high (its low and medium fail at the terminal), deep code and research at xhigh', () => {
  for (const model of ['hakimi/gemini-4-hydrogen', 'antigravity/gemini-4-hydrogen']) {
    checkStarts(model, {
      chat: ['low', 'low'], operate: ['high', 'high'], explain: ['medium', 'high'], write: ['medium', 'high'],
      design: ['medium', 'high'], code: ['medium', 'xhigh'], research: ['high', 'xhigh'],
    });
  }
  assert.equal(TYPE_PREFS.hydrogen.operate.floor, 'medium');
  assert.equal(TYPE_PREFS.hydrogen.code.floor, 'medium');
});

test('task: a Gemini model never starts above the levels it offers (Argon and Carbon high, Neon and Hydrogen xhigh)', () => {
  const top = [['hakimi/gemini-4-argon', 'high'], ['hakimi/gemini-4-carbon', 'high'], ['hakimi/gemini-4-neon', 'xhigh'], ['hakimi/gemini-4-hydrogen', 'xhigh']] as const;
  for (const [model, highest] of top) {
    for (const taskType of ALL_KINDS) {
      for (const [typeConfidence, deep] of [[0.9, 0], [0.9, 0.99], [0.1, 0], [0.1, 0.99]]) {
        const effort = taskEffort(profile({ taskType, typeConfidence, deep }), ALL, model).effort;
        assert.ok(rank(effort) <= rank(highest), `${model} ${taskType} conf ${typeConfidence} deep ${deep}: ${effort}`);
      }
    }
  }
});

test('every model table orders floor ≤ start ≤ deep start for every kind', () => {
  for (const [scale, kinds] of Object.entries(TYPE_PREFS)) {
    for (const taskType of ALL_KINDS) {
      const { floor, base, deep } = kinds[taskType as TaskType];
      assert.ok(rank(floor) <= rank(base) && rank(base) <= rank(deep), `${scale} ${taskType}: ${floor} / ${base} / ${deep}`);
    }
  }
});
