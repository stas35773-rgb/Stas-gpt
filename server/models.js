// Маппинг строк моделей клиента на конфигурации Claude и гейт тарифов (решения D3).
// Строки modelString не меняются: установленные сборки продолжают слать их, а выбор
// реальной модели Claude происходит только на сервере. Неизвестный или старый id
// тихо уходит на самую дешёвую конфигурацию (flash).

// ID моделей — с официальных страниц Anthropic (спецификация OD-1, таблица маппинга).
const CLAUDE_DEFAULT = { model: 'claude-haiku-5-5', maxTokens: 4000, tier: 'free' };

const MODELS = {
  'gemini-3.5-flash-lite': { model: 'claude-haiku-5-5', maxTokens: 4000, tier: 'free' },
  'gemini-4-hydrogen': { model: 'claude-sonnet-5-5', maxTokens: 6000, tier: 'plus' },
  'gemini-4-carbon': { model: 'claude-sonnet-5-5', maxTokens: 8000, tier: 'plus', thinking: { type: 'adaptive' } },
  'gemini-3-flash': { model: 'claude-opus-5-5', maxTokens: 8000, tier: 'pro' },
  'gemini-3.1-flash-lite': { model: 'claude-opus-5-5', maxTokens: 8000, tier: 'pro', thinking: { type: 'adaptive' } },
};

const PLAN_RANK = { free: 0, plus: 1, pro: 2 };

function resolveModel(modelString) {
  const cfg = MODELS[modelString];
  if (cfg) {
    const copy = { ...cfg };
    if (copy.thinking) copy.thinking = { ...copy.thinking };
    return copy;
  }
  // Тихий безопасный дефолт для неизвестных/старых id — flash.
  return { ...CLAUDE_DEFAULT };
}

function isModelAllowed(plan, cfg) {
  const planRank = PLAN_RANK[plan] ?? PLAN_RANK.free;
  const tierRank = PLAN_RANK[cfg.tier] ?? PLAN_RANK.free;
  return planRank >= tierRank;
}

function requiredPlanName(cfg) {
  return cfg.tier === 'pro' ? 'Pro' : 'Plus';
}

module.exports = { MODELS, PLAN_RANK, resolveModel, isModelAllowed, requiredPlanName };
