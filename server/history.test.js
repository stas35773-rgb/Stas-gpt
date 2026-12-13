const { test } = require('node:test');
const assert = require('node:assert');
const { normalizeHistory, MAX_HISTORY } = require('./history');

const GREETING = { text: 'С Новым Годом! 🎄 Чем могу помочь?', user: false };

test('пустая и отсутствующая история дают пустой массив', () => {
  assert.deepEqual(normalizeHistory([]), []);
  assert.deepEqual(normalizeHistory(undefined), []);
  assert.deepEqual(normalizeHistory('мусор'), []);
});

test('приветствие-ассистент до первого user отбрасывается', () => {
  const history = [GREETING, { text: 'Привет', user: true }];
  assert.deepEqual(normalizeHistory(history), [
    { role: 'user', content: 'Привет' },
  ]);
});

test('assistant-сообщения с префиксами ошибок отбрасываются', () => {
  const history = [
    GREETING,
    { text: 'Привет', user: true },
    { text: 'Ошибка сервера: timeout', user: false },
    { text: 'Ошибка сети: Network request failed', user: false },
    { text: 'Нормальный ответ', user: false },
    { text: 'Повтор?', user: true },
  ];
  assert.deepEqual(normalizeHistory(history), [
    { role: 'user', content: 'Привет' },
    { role: 'assistant', content: 'Нормальный ответ' },
    { role: 'user', content: 'Повтор?' },
  ]);
});

test('markdown-ответы Pollinations отбрасываются', () => {
  const history = [
    GREETING,
    { text: 'нарисуй кота', user: true },
    { text: 'Вот твоя картинка:\n\n![Картинка](https://image.pollinations.ai/prompt/cat?width=1024&height=1024&nologo=true)', user: false },
    { text: 'спасибо', user: true },
  ];
  // После отбрасывания pollinations-ответа два user-сообщения встают подряд и склеиваются.
  assert.deepEqual(normalizeHistory(history), [
    { role: 'user', content: 'нарисуй кота\n\nспасибо' },
  ]);
});

test('base64-картинки истории не отправляются, текст остаётся', () => {
  const history = [
    GREETING,
    { text: 'что на фото?', user: true, image: 'aGVsbG8=' },
    { text: 'На фото кот', user: false },
    { text: 'ок', user: true },
  ];
  assert.deepEqual(normalizeHistory(history), [
    { role: 'user', content: 'что на фото?' },
    { role: 'assistant', content: 'На фото кот' },
    { role: 'user', content: 'ок' },
  ]);
});

test('подряд идущие одинаковые роли склеиваются', () => {
  const history = [
    { text: 'раз', user: true },
    { text: 'два', user: true },
    { text: 'ответ', user: false },
    { text: 'продолжение', user: false },
    { text: 'ок', user: true },
  ];
  assert.deepEqual(normalizeHistory(history), [
    { role: 'user', content: 'раз\n\nдва' },
    { role: 'assistant', content: 'ответ\n\nпродолжение' },
    { role: 'user', content: 'ок' },
  ]);
});

test('берутся только последние 10 сообщений', () => {
  const history = [];
  for (let i = 1; i <= 25; i += 1) {
    history.push({ text: `вопрос ${i}`, user: true });
    history.push({ text: `ответ ${i}`, user: false });
  }
  const normalized = normalizeHistory(history);
  assert.equal(normalized.length, MAX_HISTORY);
  assert.equal(normalized[0].content, 'вопрос 21');
  assert.equal(normalized[MAX_HISTORY - 1].content, 'ответ 25');
});

test('после среза окно может начинаться с assistant — приветствие и оно вырезается', () => {
  const history = [
    { text: 'ответ 1', user: false },
    { text: 'ответ 2', user: false },
    { text: 'вопрос', user: true },
  ];
  assert.deepEqual(normalizeHistory(history), [{ role: 'user', content: 'вопрос' }]);
});

test('история из одних assistant-сообщений даёт пустой массив', () => {
  const history = [
    { text: 'ответ', user: false },
    { text: 'Ошибка сервера: x', user: false },
  ];
  assert.deepEqual(normalizeHistory(history), []);
});

test('непустой текст сохраняется, пробельные и пустые тексты отбрасываются', () => {
  const history = [
    { text: '   ', user: true },
    { text: 'реальный вопрос', user: true },
  ];
  assert.deepEqual(normalizeHistory(history), [{ role: 'user', content: 'реальный вопрос' }]);
});
