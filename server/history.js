// Нормализация истории чата перед отправкой в Anthropic API.
// Клиент присылает весь чат: первое assistant-приветствие, сохранённые строки
// ошибок, markdown-ответы генерации картинок и base64-картинки. Модели нужны
// только текстовые user/assistant-сообщения (спецификация OD-1).

const MAX_HISTORY = 10;

const ERROR_PREFIXES = ['Ошибка сервера:', 'Ошибка сети:'];
// Ответы генерации картинок: markdown вида ![Картинка](https://image.pollinations.ai/...)
const POLLINATIONS_RE = /!\[[^\]]*\]\([^)]*pollinations[^)]*\)/i;

function isNoisyAssistant(text) {
  if (ERROR_PREFIXES.some((p) => text.startsWith(p))) return true;
  if (POLLINATIONS_RE.test(text)) return true;
  return false;
}

function normalizeHistory(history) {
  if (!Array.isArray(history)) return [];

  const recent = history.slice(-MAX_HISTORY);
  const cleaned = [];
  for (const msg of recent) {
    const role = msg && msg.user ? 'user' : 'assistant';
    const text = typeof (msg && msg.text) === 'string' ? msg.text : '';
    if (!text.trim()) continue; // пустые и image-only сообщения — картинок в истории не шлём
    if (role === 'assistant' && isNoisyAssistant(text)) continue;
    cleaned.push({ role, text });
  }

  // Первое сообщение в API обязано быть user: приветствие и прочие assistant-сообщения
  // до первого user-сообщения отбрасываем.
  while (cleaned.length && cleaned[0].role === 'assistant') cleaned.shift();

  // Подряд идущие сообщения одной роли (возможны после убийства приложения
  // mid-request) склеиваем: API принял бы их и сам, но явная нормализация
  // детерминирована и тестируема.
  const merged = [];
  for (const msg of cleaned) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === msg.role) {
      prev.text = `${prev.text}\n\n${msg.text}`;
    } else {
      merged.push({ ...msg });
    }
  }

  return merged.map(({ role, text }) => ({ role, content: text }));
}

module.exports = { normalizeHistory, MAX_HISTORY, POLLINATIONS_RE };
