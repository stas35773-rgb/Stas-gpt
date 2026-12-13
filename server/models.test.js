const { test } = require('node:test');
const assert = require('node:assert');
const { resolveModel, isModelAllowed, requiredPlanName } = require('./models');

const ALL_MODEL_STRINGS = [
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-3-flash',
  'gemini-3.1-flash-lite',
];

test('маппинг: каждая модель меню ведёт к своей конфигурации Claude', () => {
  assert.deepEqual(
    resolveModel('gemini-3.5-flash-lite'),
    { model: 'claude-haiku-5-5', maxTokens: 4000, tier: 'free' }
  );
  assert.deepEqual(
    resolveModel('gemini-4-hydrogen'),
    { model: 'claude-sonnet-5-5', maxTokens: 6000, tier: 'plus' }
  );
  const smart = resolveModel('gemini-4-carbon');
  assert.equal(smart.model, 'claude-sonnet-5-5');
  assert.equal(smart.maxTokens, 8000);
  assert.deepEqual(smart.thinking, { type: 'adaptive' });
  assert.deepEqual(
    resolveModel('gemini-3-flash'),
    { model: 'claude-opus-5-5', maxTokens: 8000, tier: 'pro' }
  );
  const build = resolveModel('gemini-3.1-flash-lite');
  assert.equal(build.model, 'claude-opus-5-5');
  assert.equal(build.maxTokens, 8000);
  assert.deepEqual(build.thinking, { type: 'adaptive' });
});

test('неизвестный или старый modelString тихо уходит на flash', () => {
  for (const unknown of ['test', 'gemini-1.5-pro-latest', '', undefined]) {
    const cfg = resolveModel(unknown);
    assert.equal(cfg.model, 'claude-haiku-5-5');
    assert.equal(cfg.maxTokens, 4000);
    assert.equal(cfg.tier, 'free');
    assert.equal(cfg.thinking, undefined);
  }
});

test('resolveModel возвращает копию конфигурации, а не общий объект', () => {
  const a = resolveModel('gemini-4-carbon');
  a.maxTokens = 1;
  assert.equal(resolveModel('gemini-4-carbon').maxTokens, 8000);
});

test('гейт тарифа: матрица free/plus/pro × пять моделей', () => {
  const cases = [
    ['free', 'gemini-3.5-flash-lite', true],
    ['free', 'gemini-4-hydrogen', false],
    ['free', 'gemini-4-carbon', false],
    ['free', 'gemini-3-flash', false],
    ['free', 'gemini-3.1-flash-lite', false],
    ['plus', 'gemini-3.5-flash-lite', true],
    ['plus', 'gemini-4-hydrogen', true],
    ['plus', 'gemini-4-carbon', true],
    ['plus', 'gemini-3-flash', false],
    ['plus', 'gemini-3.1-flash-lite', false],
    ['pro', 'gemini-3.5-flash-lite', true],
    ['pro', 'gemini-4-hydrogen', true],
    ['pro', 'gemini-4-carbon', true],
    ['pro', 'gemini-3-flash', true],
    ['pro', 'gemini-3.1-flash-lite', true],
  ];
  for (const [plan, modelString, allowed] of cases) {
    assert.equal(isModelAllowed(plan, resolveModel(modelString)), allowed, `${plan} × ${modelString}`);
  }
});

test('гейт: отсутствующий или неизвестный план трактуется как free', () => {
  const flash = resolveModel('gemini-3.5-flash-lite');
  const expert = resolveModel('gemini-3-flash');
  assert.equal(isModelAllowed(undefined, flash), true);
  assert.equal(isModelAllowed('gold', flash), true);
  assert.equal(isModelAllowed(undefined, expert), false);
});

test('гейт: неизвестный modelString доступен любому плану (безопасный дефолт = flash)', () => {
  for (const plan of ['free', 'plus', 'pro', undefined]) {
    assert.equal(isModelAllowed(plan, resolveModel('test')), true);
  }
});

test('названия недостающих подписок в сообщении отказа', () => {
  assert.equal(requiredPlanName(resolveModel('gemini-4-carbon')), 'Plus');
  assert.equal(requiredPlanName(resolveModel('gemini-3-flash')), 'Pro');
  assert.equal(requiredPlanName(resolveModel('gemini-3.5-flash-lite')), 'Plus');
});

test('все пять строк меню действительно присутствуют в таблице', () => {
  assert.equal(Object.keys(require('./models').MODELS).length, ALL_MODEL_STRINGS.length);
});
