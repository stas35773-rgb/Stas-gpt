// Тесты createApp: авторизация, гейт тарифа, ошибки, сборка запроса к Claude.
// Сеть не нужна: подставляются фейковые клиенты Anthropic и Firebase, HTTP —
// на localhost через node:test + fetch.

const { test } = require('node:test');
const assert = require('node:assert');
const { createApp, buildSystemPrompt } = require('./app');

const IDENTITY_START = 'Ты — StasGPT, ИИ-ассистент приложения Stas GPT.';
const ANSWER_UNAUTHORIZED = 'Требуется вход: откройте приложение и войдите заново.';

function makeApp({ anthropic, verifyUser, getUserDoc } = {}) {
  return createApp({
    anthropic: anthropic === undefined ? fakeAnthropic() : anthropic,
    verifyUser: verifyUser || (async () => ({ uid: 'u1' })),
    getUserDoc: getUserDoc || (async () => ({ plan: 'pro', blocked: false })),
  });
}

function fakeAnthropic(response, capture) {
  return {
    messages: {
      create: async (params) => {
        if (capture) capture.push(params);
        if (response instanceof Error) throw response;
        return response || { content: [{ type: 'text', text: 'Ответ модели' }] };
      },
    },
  };
}

function anthropicError(status) {
  const err = new Error(`anthropic ${status}`);
  err.status = status;
  err.error = { type: 'test_error' };
  return err;
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function chat(app, { token = 'tok', body = {}, headers = {} } = {}) {
  const server = await listen(app);
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    return { status: res.status, data };
  } finally {
    server.close();
  }
}

const chatBody = (extra = {}) => ({ message: 'Привет', modelString: 'gemini-3.5-flash-lite', ...extra });

test('системный промпт: без персоны — только блок идентичности', () => {
  const prompt = buildSystemPrompt(null);
  assert.ok(prompt.startsWith(IDENTITY_START));
  assert.ok(prompt.includes('никогда не утверждай, что ты человек'));
  assert.ok(!prompt.includes('Дополнительный стиль'));
});

test('системный промпт: персона дополняет, а не заменяет блок идентичности', () => {
  const prompt = buildSystemPrompt('отвечай как пират');
  assert.ok(prompt.startsWith(IDENTITY_START), 'блок идентичности должен стоять первым');
  assert.ok(prompt.endsWith('Дополнительный стиль от пользователя: отвечай как пират'));
});

test('нет токена → 401 с текстом в answer', async () => {
  const { status, data } = await chat(makeApp(), { token: null, body: chatBody() });
  assert.equal(status, 401);
  assert.equal(data.answer, ANSWER_UNAUTHORIZED);
});

test('невалидный токен → 401 с тем же текстом', async () => {
  const verifyUser = async () => { const e = new Error('bad token'); e.code = 'auth/id-token-expired'; throw e; };
  const { status, data } = await chat(makeApp({ verifyUser }), { token: 'garbage', body: chatBody() });
  assert.equal(status, 401);
  assert.equal(data.answer, ANSWER_UNAUTHORIZED);
});

test('verifyUser без uid в декоде → 401', async () => {
  const verifyUser = async () => ({});
  const { status } = await chat(makeApp({ verifyUser }), { body: chatBody() });
  assert.equal(status, 401);
});

test('Firebase не настроен → 503 с понятным текстом', async () => {
  const verifyUser = async () => { const e = new Error('нет переменных'); e.code = 'FIREBASE_NOT_CONFIGURED'; throw e; };
  const { status, data } = await chat(makeApp({ verifyUser }), { body: chatBody() });
  assert.equal(status, 503);
  assert.ok(data.answer.includes('не настроен'));
});

test('заблокированный пользователь → 403', async () => {
  const getUserDoc = async () => ({ plan: 'pro', blocked: true });
  const { status, data } = await chat(makeApp({ getUserDoc }), { body: chatBody() });
  assert.equal(status, 403);
  assert.equal(data.answer, 'Доступ ограничен администратором.');
});

test('гейт тарифа по HTTP: free → pro-модель отклонена, plus-модель отклонена', async () => {
  const freeDoc = async () => ({ plan: 'free' });
  const app = makeApp({ getUserDoc: freeDoc });
  const pro = await chat(app, { body: chatBody({ modelString: 'gemini-3-flash' }) });
  assert.equal(pro.status, 403);
  assert.equal(pro.data.answer, 'Эта модель доступна с подпиской Pro.');
  const plus = await chat(app, { body: chatBody({ modelString: 'gemini-4-carbon' }) });
  assert.equal(plus.status, 403);
  assert.equal(plus.data.answer, 'Эта модель доступна с подпиской Plus.');
});

test('плюс-пользователь отклонён на pro-модели', async () => {
  const plusDoc = async () => ({ plan: 'plus' });
  const { status, data } = await chat(makeApp({ getUserDoc: plusDoc }), { body: chatBody({ modelString: 'gemini-3.1-flash-lite' }) });
  assert.equal(status, 403);
  assert.equal(data.answer, 'Эта модель доступна с подпиской Pro.');
});

test('pro-пользователь доходит до всех пяти конфигураций Claude', async () => {
  const expected = {
    'gemini-3.5-flash-lite': { model: 'claude-haiku-5-5', maxTokens: 4000 },
    'gemini-4-hydrogen': { model: 'claude-sonnet-5-5', maxTokens: 6000 },
    'gemini-4-carbon': { model: 'claude-sonnet-5-5', maxTokens: 8000 },
    'gemini-3-flash': { model: 'claude-opus-5-5', maxTokens: 8000 },
    'gemini-3.1-flash-lite': { model: 'claude-opus-5-5', maxTokens: 8000 },
  };
  for (const [modelString, cfg] of Object.entries(expected)) {
    const capture = [];
    const app = makeApp({ anthropic: fakeAnthropic(null, capture) });
    const { status, data } = await chat(app, { body: chatBody({ modelString }) });
    assert.equal(status, 200, modelString);
    assert.equal(data.answer, 'Ответ модели', modelString);
    assert.equal(capture[0].model, cfg.model, modelString);
    assert.equal(capture[0].max_tokens, cfg.maxTokens, modelString);
    assert.ok(capture[0].system.startsWith(IDENTITY_START), modelString);
    assert.equal(capture[0].messages[capture[0].messages.length - 1].role, 'user', modelString);
  }
});

test('thinking передаётся только thinking-конфигурациям, форма adaptive', async () => {
  const plain = [];
  const thinking = [];
  await chat(makeApp({ anthropic: fakeAnthropic(null, plain) }), { body: chatBody({ modelString: 'gemini-3.5-flash-lite' }) });
  await chat(makeApp({ anthropic: fakeAnthropic(null, thinking) }), { body: chatBody({ modelString: 'gemini-4-carbon' }) });
  assert.equal(plain[0].thinking, undefined);
  assert.deepEqual(thinking[0].thinking, { type: 'adaptive' });
});

test('неизвестный modelString уходит на flash без ошибки', async () => {
  const freeDoc = async () => ({ plan: 'free' });
  const capture = [];
  const app = makeApp({ anthropic: fakeAnthropic(null, capture), getUserDoc: freeDoc });
  const { status, data } = await chat(app, { body: chatBody({ modelString: 'test' }) });
  assert.equal(status, 200);
  assert.equal(data.answer, 'Ответ модели');
  assert.equal(capture[0].model, 'claude-haiku-5-5');
});

test('нет ANTHROPIC_API_KEY → 503 с текстом, процесс жив', async () => {
  const { status, data } = await chat(makeApp({ anthropic: null }), { body: chatBody() });
  assert.equal(status, 503);
  assert.ok(data.answer.includes('ключ API не задан'));
});

test('Anthropic 429/529 после ретраев → 503 «перегружен»', async () => {
  for (const status of [429, 529]) {
    const { status: http, data } = await chat(makeApp({ anthropic: fakeAnthropic(anthropicError(status)) }), { body: chatBody() });
    assert.equal(http, 503);
    assert.equal(data.answer, 'Сервис перегружен, попробуйте через минуту.');
  }
});

test('Anthropic 400/401/403 → 502 «ошибка конфигурации»', async () => {
  for (const status of [400, 401, 403]) {
    const { status: http, data } = await chat(makeApp({ anthropic: fakeAnthropic(anthropicError(status)) }), { body: chatBody() });
    assert.equal(http, 502);
    assert.equal(data.answer, 'Сервис недоступен: ошибка конфигурации. Сообщите администратору.');
  }
});

test('произвольная ошибка → 200 «Ошибка сервера: …», процесс жив', async () => {
  const { status, data } = await chat(
    makeApp({ anthropic: { messages: { create: async () => { throw new Error('socket hang up'); } } } }),
    { body: chatBody() }
  );
  assert.equal(status, 200);
  assert.ok(data.answer.startsWith('Ошибка сервера:'));
  assert.ok(data.answer.includes('socket hang up'));
});

test('ответ Claude: склейка text-блоков, thinking и image-блоки не попадают в answer', async () => {
  const anthropic = fakeAnthropic({
    content: [
      { type: 'thinking', thinking: 'рассуждение' },
      { type: 'text', text: 'При' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'x' } },
      { type: 'text', text: 'вет' },
    ],
  });
  const { status, data } = await chat(makeApp({ anthropic }), { body: chatBody() });
  assert.equal(status, 200);
  assert.equal(data.answer, 'Привет');
});

test('история нормализуется перед отправкой (приветствие/ошибки/дубли)', async () => {
  const capture = [];
  const app = makeApp({ anthropic: fakeAnthropic(null, capture) });
  await chat(app, {
    body: chatBody({
      history: [
        { text: 'С Новым Годом!', user: false },
        { text: 'Меня зовут Аня', user: true },
        { text: 'Ошибка сервера: x', user: false },
        { text: 'Ошибка сети: y', user: false },
        { text: 'Привет, Аня', user: false },
      ],
    }),
  });
  const messages = capture[0].messages;
  // 2 сообщения истории + текущее («Привет») последним user-блоком.
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[0], { role: 'user', content: 'Меня зовут Аня' });
  assert.deepEqual(messages[1], { role: 'assistant', content: 'Привет, Аня' });
  assert.deepEqual(messages[2], { role: 'user', content: 'Привет' });
});

test('фото и PDF уходят в Claude нативными блоками, вложения перед текстом', async () => {
  const capture = [];
  const app = makeApp({ anthropic: fakeAnthropic(null, capture) });
  await chat(app, {
    body: chatBody({
      message: 'Что на фото и в документе?',
      images: ['QUJD'],
      files: [{ name: 'doc.pdf', data: 'UVVW' }],
    }),
  });
  const last = capture[0].messages[capture[0].messages.length - 1];
  assert.equal(last.role, 'user');
  assert.deepEqual(last.content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } },
    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'UVVW' } },
    { type: 'text', text: 'Что на фото и в документе?' },
  ]);
});

test('data:-префикс у картинки срезается', async () => {
  const capture = [];
  const app = makeApp({ anthropic: fakeAnthropic(null, capture) });
  await chat(app, { body: chatBody({ images: ['data:image/jpeg;base64,QUJD'] }) });
  const last = capture[0].messages[capture[0].messages.length - 1];
  assert.deepEqual(last.content[0], { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } });
});

test('картинка больше 10 МБ → 413 с понятным ответом', async () => {
  const huge = 'A'.repeat(Math.ceil((10 * 1024 * 1024 + 1024) * 4 / 3));
  const { status, data } = await chat(makeApp(), { body: chatBody({ images: [huge] }) });
  assert.equal(status, 413);
  assert.equal(data.answer, 'Слишком большое вложение.');
});

test('PDF больше 100 страниц → 413 с понятным ответом', async () => {
  const fakePdf = '/Type /Page '.repeat(101);
  const { status, data } = await chat(makeApp(), {
    body: chatBody({ files: [{ name: 'big.pdf', data: Buffer.from(fakePdf).toString('base64') }] }),
  });
  assert.equal(status, 413);
  assert.ok(data.answer.includes('100 страниц'));
});

test('поле userId тела игнорируется: uid только из токена', async () => {
  const capture = [];
  const verifyUser = async () => ({ uid: 'from-token' });
  const getUserDoc = async (uid) => { capturedUid = uid; return { plan: 'pro' }; };
  let capturedUid;
  const app = makeApp({ anthropic: fakeAnthropic(null, capture), verifyUser, getUserDoc });
  await chat(app, { body: chatBody({ userId: 'attacker-uid' }) });
  assert.equal(capturedUid, 'from-token');
});

test('некорректный JSON → 400 с текстом в answer', async () => {
  const app = makeApp();
  const server = await listen(app);
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: '{битый json',
    });
    const data = await res.json();
    assert.equal(res.status, 400);
    assert.ok(data.answer.includes('некорректный формат'));
  } finally {
    server.close();
  }
});
