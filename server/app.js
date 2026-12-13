// Express-приложение StasGPT: маршруты, проверки, нормализация истории и сборка
// запроса к Claude. Зависимости инжектируются (решение D8) — в тестах подставляются
// фейковые клиенты Anthropic и Firebase, сеть не нужна.

const express = require('express');
const cors = require('cors');
const { resolveModel, isModelAllowed, requiredPlanName } = require('./models');
const { normalizeHistory } = require('./history');

// Блок идентичности стоит первым; персона из настроек дополняет его, а не заменяет
// (решение D7) — пользовательский текст не может снять роль StasGPT и честность об ИИ.
const IDENTITY_PROMPT =
  'Ты — StasGPT, ИИ-ассистент приложения Stas GPT. Ты работаешь на модели Claude от Anthropic. ' +
  'Всегда оставайся в роли StasGPT. На вопрос «кто ты?» отвечай, что ты StasGPT, ИИ-ассистент ' +
  'на базе Claude; никогда не утверждай, что ты человек. Отвечай на языке пользователя.';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // декодированное изображение, лимит Anthropic
const MAX_PDF_PAGES = 100; // консервативный порог для контекстного окна < 1M

const ANSWERS = {
  unauthorized: 'Требуется вход: откройте приложение и войдите заново.',
  blocked: 'Доступ ограничен администратором.',
  tooLarge: 'Слишком большое вложение.',
  tooManyPages: 'Слишком большое вложение: PDF не должен превышать 100 страниц.',
  badRequest: 'Ошибка сервера: некорректный формат запроса.',
  notConfigured: 'Сервис временно не настроен: ключ API не задан. Сообщите администратору.',
  authNotConfigured: 'Сервис временно не настроен: авторизация не сконфигурирована. Сообщите администратору.',
  overloaded: 'Сервис перегружен, попробуйте через минуту.',
  misconfigured: 'Сервис недоступен: ошибка конфигурации. Сообщите администратору.',
};

// Ветку Pollinations сохраняем как есть (регексы и перевод — server/index.js:68–88 старого кода).
const POLLINATIONS_DETECT_RE = /нарисуй|сгенерируй картинку|draw|generate image|desenează|generează imagine/i;
const POLLINATIONS_STRIP_RE = /нарисуй|сгенерируй|картинку|draw|generate|image|desenează|generează|imagine/gi;

function briefError(err) {
  return String((err && err.message) || err || 'неизвестная ошибка').slice(0, 300);
}

function base64Bytes(data) {
  return Math.floor((data || '').length * 3 / 4);
}

// Грубая оценка числа страниц PDF по маркерам /Type /Page (потоки не распаковываем).
function countPdfPages(buffer) {
  const matches = buffer.toString('latin1').match(/\/Type\s*\/Page[^s]/g);
  return matches ? matches.length : 0;
}

function buildSystemPrompt(persona) {
  const style = typeof persona === 'string' ? persona.trim() : '';
  return style
    ? `${IDENTITY_PROMPT}\n\nДополнительный стиль от пользователя: ${style}`
    : IDENTITY_PROMPT;
}

// Ответ Claude — склейка text-блоков (thinking-блоки не попадают в ответ чата).
function extractText(result) {
  return ((result && result.content) || [])
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text)
    .join('');
}

function imageBlock(raw) {
  let data = raw || '';
  const marker = 'base64,';
  if (data.startsWith('data:') && data.includes(marker)) {
    data = data.slice(data.indexOf(marker) + marker.length);
  }
  return { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } };
}

function documentBlock(base64) {
  return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } };
}

// Вложения перед текстом: картинки, затем PDF, затем текст сообщения.
function buildCurrentUserContent(text, imageList, fileList) {
  const blocks = [];
  for (const img of imageList) blocks.push(imageBlock(img));
  for (const f of fileList) blocks.push(documentBlock(f.data));
  blocks.push({ type: 'text', text });
  return blocks;
}

async function handleImageGeneration(res, message) {
  let cleanPrompt = message.replace(POLLINATIONS_STRIP_RE, '').trim();
  if (!cleanPrompt) cleanPrompt = 'beautiful landscape';

  let englishPrompt = cleanPrompt;
  try {
    const transRes = await fetch(
      `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(cleanPrompt)}`
    );
    const transData = await transRes.json();
    if (transData && transData[0] && transData[0][0] && transData[0][0][0]) englishPrompt = transData[0][0][0];
  } catch (e) {
    console.log('Ошибка перевода');
  }

  let prefix = 'Вот твоя картинка:';
  if (/draw|generate/i.test(message)) prefix = 'Here is your image:';
  else if (/desenează|generează/i.test(message)) prefix = 'Iată imaginea ta:';

  const fallbackUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(englishPrompt)}?width=1024&height=1024&nologo=true`;
  return res.json({ answer: `${prefix}\n\n![Картинка](${fallbackUrl})` });
}

function createApp({ anthropic, verifyUser, getUserDoc }) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '50mb' }));

  app.post('/api/chat', async (req, res) => {
    try {
      // 1. АУТОРИЗАЦИЯ. uid берётся только из Firebase-токена; поле userId тела игнорируется.
      const header = (req.headers && req.headers.authorization) || '';
      const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
      if (!token) return res.status(401).json({ answer: ANSWERS.unauthorized });

      let uid;
      try {
        const decoded = await verifyUser(token);
        uid = decoded && decoded.uid;
      } catch (e) {
        if (e && e.code === 'FIREBASE_NOT_CONFIGURED') {
          console.error('Firebase Admin не настроен:', e.message);
          return res.status(503).json({ answer: ANSWERS.authNotConfigured });
        }
        console.error('Отказ авторизации:', (e && e.code) || 'unknown'); // без самого токена
        return res.status(401).json({ answer: ANSWERS.unauthorized });
      }
      if (!uid) return res.status(401).json({ answer: ANSWERS.unauthorized });

      // 2. БЛОКИРОВКА И ТАРИФ. Читается сервером из users/{uid}; клиентским значениям не верим.
      const userDoc = await getUserDoc(uid);
      if (userDoc && userDoc.blocked) return res.status(403).json({ answer: ANSWERS.blocked });
      const plan = (userDoc && userDoc.plan) || 'free';
      const body = req.body || {};
      const cfg = resolveModel(body.modelString);
      if (!isModelAllowed(plan, cfg)) {
        return res.status(403).json({ answer: `Эта модель доступна с подпиской ${requiredPlanName(cfg)}.` });
      }

      const message = typeof body.message === 'string' ? body.message : '';
      const text = message || 'Проанализируй это.';

      // 3. ГЕНЕРАЦИЯ КАРТИНОК (Pollinations) — как раньше, но за проверками авторизации.
      if (POLLINATIONS_DETECT_RE.test(message)) {
        return handleImageGeneration(res, message);
      }

      // 4. ГОТОВНОСТЬ СЕРВИСА. Ключ задаёт владелец в Render; процесс не падает.
      if (!anthropic) return res.status(503).json({ answer: ANSWERS.notConfigured });

      // 5. ЛИМИТЫ ВЛОЖЕНИЙ. Превышение — понятный ответ, а не падение.
      const imageList = Array.isArray(body.images) ? body.images.filter((i) => typeof i === 'string' && i) : [];
      for (const img of imageList) {
        if (base64Bytes(img) > MAX_IMAGE_BYTES) return res.status(413).json({ answer: ANSWERS.tooLarge });
      }
      const fileList = Array.isArray(body.files) ? body.files.filter((f) => f && typeof f.data === 'string') : [];
      for (const f of fileList) {
        const pages = countPdfPages(Buffer.from(f.data, 'base64'));
        if (pages > MAX_PDF_PAGES) return res.status(413).json({ answer: ANSWERS.tooManyPages });
      }

      // 6. ИСТОРИЯ + ТЕКУЩЕЕ СООБЩЕНИЕ. Текущее — всегда последний user-блок,
      // поэтому финальный массив никогда не заканчивается assistant (prefill невозможен).
      const messages = [...normalizeHistory(body.history), { role: 'user', content: (imageList.length || fileList.length)
        ? buildCurrentUserContent(text, imageList, fileList)
        : text }];

      // 7. ВЫЗОВ CLAUDE. Ретраи 429/529 с бэккоффом и таймаут 10 минут делает SDK.
      const params = {
        model: cfg.model,
        max_tokens: cfg.maxTokens,
        system: buildSystemPrompt(body.systemPrompt),
        messages,
      };
      if (cfg.thinking) params.thinking = cfg.thinking;

      try {
        const result = await anthropic.messages.create(params);
        const answer = extractText(result);
        if (!answer) {
          console.error('Пустой ответ модели:', cfg.model);
          return res.status(200).json({ answer: 'Ошибка сервера: модель вернула пустой ответ.' });
        }
        return res.json({ answer });
      } catch (err) {
        console.error('Ошибка Anthropic API:', err && err.status, (err && err.error && err.error.type) || 'unknown'); // без ключа и тела пользователя
        if (err && (err.status === 429 || err.status === 529)) {
          return res.status(503).json({ answer: ANSWERS.overloaded });
        }
        if (err && (err.status === 400 || err.status === 401 || err.status === 403)) {
          return res.status(502).json({ answer: ANSWERS.misconfigured });
        }
        return res.status(200).json({ answer: 'Ошибка сервера: ' + briefError(err) });
      }
    } catch (error) {
      // Последняя линия: ни одна ветка не оставляет запрос без ответа и не роняет процесс.
      console.error('Ошибка обработки запроса:', briefError(error));
      return res.status(200).json({ answer: 'Ошибка сервера: ' + briefError(error) });
    }
  });

  // Ошибки тела запроса (некорректный JSON, лимит 50 МБ) — тоже понятным текстом в answer.
  app.use((err, req, res, next) => {
    if (err && (err.type === 'entity.too.large' || err.status === 413 || err.statusCode === 413)) {
      return res.status(413).json({ answer: ANSWERS.tooLarge });
    }
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ answer: ANSWERS.badRequest });
    }
    console.error('Ошибка middleware:', briefError(err));
    return res.status(200).json({ answer: 'Ошибка сервера: ' + briefError(err) });
  });

  return app;
}

module.exports = { createApp, buildSystemPrompt };
