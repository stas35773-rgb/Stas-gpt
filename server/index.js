const express = require('express');
const cors = require('cors');
const pdf = require('pdf-parse');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

const BEATAPI_URL = (process.env.BEATAPI_URL || 'https://api.beatapi.io').replace(/\/+$/, '');
const APINEX_URL = (process.env.APINEX_BASE_URL || 'https://api.apinex.bond/v1').replace(/\/+$/, '');
const XINGCHI_URL = (process.env.XINGCHI_BASE_URL || 'https://api.xingchiapi.com/v1').replace(/\/+$/, '');

const SERVER_VERSION = 'v18-beatapi';
const CODEX_VER = '1.0.0';

// Кэш найденных capability-ссылок BeatAPI
let beatCache = { chatRef: null, searchDone: false, lastInspect: null };

function extractText(data) {
  if (!data) return '';
  if (typeof data === 'string') return data;
  if (typeof data.output_text === 'string' && data.output_text.trim()) return data.output_text;
  if (typeof data.text === 'string' && data.text.trim()) return data.text;
  if (typeof data.answer === 'string' && data.answer.trim()) return data.answer;
  if (typeof data.result === 'string' && data.result.trim()) return data.result;

  if (Array.isArray(data.output)) {
    const out = data.output.flatMap(i => {
      if (typeof i === 'string') return [i];
      if (i?.type === 'message' && Array.isArray(i.content)) return i.content.map(c => c.text || '').filter(Boolean);
      if (typeof i?.text === 'string') return [i.text];
      if (typeof i?.content === 'string') return [i.content];
      return [];
    }).join('\n').trim();
    if (out) return out;
  }

  if (Array.isArray(data.items)) {
    const out = data.items.flatMap(i => {
      if (typeof i === 'string') return [i];
      if (typeof i?.text === 'string') return [i.text];
      if (typeof i?.content === 'string') return [i.content];
      if (typeof i?.output === 'string') return [i.output];
      return [];
    }).join('\n').trim();
    if (out) return out;
  }

  if (data.choices?.[0]?.message?.content) {
    const c = data.choices[0].message.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map(x => x.text || '').join('').trim();
  }
  if (typeof data.data === 'string') return data.data;
  return '';
}

function parseSSE(raw) {
  let delta = '', doneText = '', err = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const s = line.slice(5).trim();
    if (!s || s === '[DONE]') continue;
    try {
      const p = JSON.parse(s);
      if (p.error) { err = p.error.message || JSON.stringify(p.error); continue; }
      if (p.type === 'response.output_text.delta' && typeof p.delta === 'string') delta += p.delta;
      else if (p.type === 'response.completed' && p.response) doneText = extractText(p.response) || doneText;
      else if (p.type === 'response.output_item.done' && p.item) {
        const t = extractText({ output: [p.item] });
        if (t) doneText = t;
      }
    } catch (e) {}
  }
  return { delta, doneText, err };
}

function buildPromptText(history, parts, systemPrompt) {
  const sys = systemPrompt ||
    "Ты Stas GPT. Отвечай на языке пользователя. Если вопрос на румынском — отвечай ТОЛЬКО на румынском. Не используй итальянский или другие языки. Используй Markdown для кода и списков.";

  const lines = [`[System]\n${sys}`];

  if (history && history.length) {
    for (const m of history.slice(-10)) {
      if (!m?.text) continue;
      lines.push(`[${m.user ? 'User' : 'Assistant'}]\n${m.text}`);
    }
  }

  const main = parts.find(p => p.text)?.text || 'Проанализируй';
  const extra = parts.filter(p => p.text && p.text !== main).map(p => p.text).join('\n');
  lines.push(`[User]\n${extra ? main + '\n' + extra : main}`);

  return lines.join('\n\n');
}

function buildChatMessages(history, parts, systemPrompt) {
  const sys = systemPrompt ||
    "Ты Stas GPT. Отвечай на языке пользователя. Если вопрос на румынском — отвечай ТОЛЬКО на румынском. Используй Markdown для кода и списков.";
  const messages = [{ role: 'system', content: sys }];

  if (history && history.length) {
    for (const m of history.slice(-10)) {
      if (!m?.text) continue;
      messages.push({ role: m.user ? 'user' : 'assistant', content: m.text });
    }
  }

  const main = parts.find(p => p.text)?.text || 'Проанализируй';
  const extra = parts.filter(p => p.text && p.text !== main).map(p => p.text).join('\n');
  const fullText = extra ? main + '\n' + extra : main;
  const images = parts.filter(p => p.inlineData);

  if (images.length > 0) {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: fullText },
        ...images.map(img => ({
          type: 'image_url',
          image_url: { url: 'data:image/jpeg;base64,' + img.inlineData.data }
        }))
      ]
    });
  } else {
    messages.push({ role: 'user', content: fullText });
  }
  return messages;
}

async function fetchJson(url, options = {}, timeoutMs = 45000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...options, signal: controller.signal });
    const raw = await r.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) {}
    return { ok: r.ok, status: r.status, raw, data };
  } catch (e) {
    return { ok: false, status: 0, raw: '', data: null, err: e.name === 'AbortError' ? 'timeout' : e.message };
  } finally {
    clearTimeout(timer);
  }
}

// --- BEATAPI: Search -> Inspect -> Run ---

async function beatSearch(query) {
  const r = await fetchJson(`${BEATAPI_URL}/v1/capabilities/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query })
  }, 20000);
  if (!r.data) return { ok: false, status: r.status, err: r.err || r.raw.slice(0, 200) };
  return { ok: r.ok, status: r.status, data: r.data };
}

async function beatInspect(reference) {
  const r = await fetchJson(`${BEATAPI_URL}/v1/capabilities/inspect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reference })
  }, 20000);
  return { ok: r.ok, status: r.status, data: r.data, err: r.err || (r.data?.error?.message) };
}

async function beatRun(reference, input, apiKey) {
  const r = await fetchJson(`${BEATAPI_URL}/v1/capabilities/run`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({ reference, input })
  }, 60000);
  return { ok: r.ok, status: r.status, data: r.data, raw: r.raw, err: r.err || (r.data?.error?.message) };
}

function pickReferencesFromSearch(data) {
  const list = [];
  if (Array.isArray(data?.items)) list.push(...data.items);
  if (Array.isArray(data?.results)) list.push(...data.results);
  if (Array.isArray(data?.capabilities)) list.push(...data.capabilities);
  if (Array.isArray(data?.data)) list.push(...data.data);
  if (data?.reference) list.push(data);

  return list.map(x => {
    if (typeof x === 'string') return { reference: x };
    return {
      reference: x.reference || x.id || x.ref || x.name,
      name: x.name || x.title,
      description: x.description || x.summary,
      price: x.price || x.pricing,
      raw: x
    };
  }).filter(x => x.reference);
}

async function findBeatChatRef() {
  if (beatCache.chatRef) return beatCache.chatRef;

  const queries = [
    'AI chat model text generation',
    'text generation LLM chat',
    '免费 对话模型 文本生成'
  ];

  for (const q of queries) {
    const s = await beatSearch(q);
    if (!s.ok || !s.data) continue;
    const refs = pickReferencesFromSearch(s.data);
    if (refs.length > 0) {
      // Предпочитаем текстовые/чат модели
      const best = refs.find(x => /chat|text|llm|model|gpt|deepseek|glm|qwen/i.test(`${x.reference} ${x.name} ${x.description}`)) || refs[0];
      beatCache.chatRef = best.reference;
      return best.reference;
    }
  }
  return null;
}

function buildCapabilityInput(inspectData, promptText, messages) {
  const schema = inspectData?.input_schema || inspectData?.schema || inspectData?.input || {};
  const props = schema.properties || schema.fields || {};

  const input = {};

  if (props.messages) {
    input.messages = messages;
  } else if (props.prompt) {
    input.prompt = promptText;
  } else if (props.text) {
    input.text = promptText;
  } else if (props.query) {
    input.query = promptText;
  } else if (props.input) {
    input.input = promptText;
  } else {
    // Универсальный вариант + частые поля
    input.prompt = promptText;
    input.text = promptText;
    input.messages = messages;
  }

  // Пробрасываем значения по умолчанию, если есть
  if (props.model?.default) input.model = props.model.default;
  if (props.max_tokens?.default) input.max_tokens = props.max_tokens.default;

  return input;
}

async function pollBeatTask(taskId, apiKey, maxAttempts = 20) {
  for (let i = 0; i < maxAttempts; i++) {
    await new Promise(r => setTimeout(r, 1500));
    const r = await fetchJson(`${BEATAPI_URL}/v1/tasks/${encodeURIComponent(taskId)}`, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    }, 15000);
    if (!r.data) continue;
    const status = String(r.data.status || '').toLowerCase();
    const text = extractText(r.data);
    if (text && (status === 'completed' || status === 'succeeded' || status === 'done' || !status)) {
      return { ok: true, answer: text, data: r.data };
    }
    if (status === 'failed' || status === 'error' || r.data.error) {
      return { ok: false, err: r.data.error?.message || JSON.stringify(r.data.error || r.data), data: r.data };
    }
  }
  return { ok: false, err: 'BeatAPI task polling timeout' };
}

async function callBeatAPIViaCapabilities(history, parts, systemPrompt) {
  const apiKey = process.env.BEATAPI_API_KEY;
  if (!apiKey) return { ok: false, err: 'BEATAPI_API_KEY not set' };

  const ref = await findBeatChatRef();
  if (!ref) return { ok: false, err: 'BeatAPI: no chat capability found via search' };

  const inspect = await beatInspect(ref);
  beatCache.lastInspect = inspect.data;

  const promptText = buildPromptText(history, parts, systemPrompt);
  const messages = buildChatMessages(history, parts, systemPrompt);
  const input = buildCapabilityInput(inspect.data || {}, promptText, messages);

  const run = await beatRun(ref, input, apiKey);
  if (!run.ok || !run.data) {
    return { ok: false, err: `BeatAPI run failed (${run.status}): ${run.err || run.raw.slice(0, 300)}` };
  }

  // Если сразу есть текст
  const directText = extractText(run.data);
  if (directText) return { ok: true, answer: directText };

  // Если это асинхронная задача
  const taskId = run.data.task_id || run.data.taskId || run.data.id;
  if (taskId && (run.data.status || run.data.output)) {
    const polled = await pollBeatTask(taskId, apiKey);
    if (polled.ok) return { ok: true, answer: polled.answer };
    return { ok: false, err: polled.err };
  }

  return { ok: false, err: 'BeatAPI empty response: ' + run.raw.slice(0, 300) };
}

// --- BEATAPI: прямой /v1/responses ---

async function callBeatAPIDirect(history, parts, systemPrompt) {
  const apiKey = process.env.BEATAPI_API_KEY;
  if (!apiKey) return { ok: false, err: 'BEATAPI_API_KEY not set' };

  const promptText = buildPromptText(history, parts, systemPrompt);
  const instructions = systemPrompt ||
    "Отвечай на языке пользователя. Если вопрос на румынском — отвечай ТОЛЬКО на румынском. Используй Markdown.";

  const input = [
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: promptText }]
    }
  ];

  const body = {
    model: process.env.BEATAPI_MODEL || 'gpt-4o-mini',
    instructions,
    input,
    store: false,
    stream: false
  };

  const r = await fetchJson(`${BEATAPI_URL}/v1/responses`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify(body)
  }, 60000);

  if (!r.ok) return { ok: false, status: r.status, err: r.err || r.data?.error?.message || r.raw.slice(0, 300) };
  const ans = extractText(r.data);
  return ans ? { ok: true, answer: ans } : { ok: false, err: 'Empty direct response: ' + r.raw.slice(0, 300) };
}

// --- Fallback APInex / Xingchi (если настроены) ---

async function callApinex(model, messages, timeoutMs = 45000) {
  const apiKey = process.env.APINEX_API_KEY;
  if (!apiKey) return { ok: false, status: 0, err: 'APINEX_API_KEY not set' };

  const r = await fetchJson(`${APINEX_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({ model, messages, max_tokens: 8000, stream: false })
  }, timeoutMs);

  if (r.data?.error) return { ok: false, status: r.status, err: r.data.error.message || JSON.stringify(r.data.error) };
  const ans = extractText(r.data);
  return ans ? { ok: true, status: r.status, ans } : { ok: false, status: r.status, err: `Empty (${r.status}): ${r.raw.slice(0, 200)}` };
}

async function callXingchi(model, history, parts, systemPrompt) {
  const apiKey = process.env.XINGCHI_API_KEY;
  if (!apiKey) return { ok: false, status: 0, err: 'XINGCHI_API_KEY not set' };

  const sid = crypto.randomUUID();
  const instructions = systemPrompt || "Отвечай на языке пользователя. Используй Markdown.";
  const input = [];
  if (history?.length) {
    for (const m of history.slice(-10)) {
      if (!m?.text) continue;
      input.push({ type: 'message', role: m.user ? 'user' : 'assistant', content: [{ type: m.user ? 'input_text' : 'output_text', text: m.text }] });
    }
  }
  const main = parts.find(p => p.text)?.text || 'Проанализируй';
  input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: main }] });

  const r = await fetchJson(`${XINGCHI_URL}/responses`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
      'Accept': 'text/event-stream',
      'User-Agent': `codex_cli_rs/${CODEX_VER} (Linux; x86_64)`,
      'originator': 'codex_cli_rs',
      'version': CODEX_VER,
      'session_id': sid,
      'x-openai-actor-authorization': 'local-image-extension',
      'OpenAI-Beta': 'responses=experimental'
    },
    body: JSON.stringify({
      model, instructions, input, store: false, stream: true,
      reasoning: { effort: 'medium', summary: 'auto' },
      prompt_cache_key: crypto.randomUUID()
    })
  }, 30000);

  if (!r.raw.trim().startsWith('data:')) {
    const ans = extractText(r.data);
    if (ans) return { ok: true, status: r.status, ans };
    return { ok: false, status: r.status, err: r.data?.error?.message || r.raw.slice(0, 200) };
  }
  const { delta, doneText, err } = parseSSE(r.raw);
  if (err) return { ok: false, status: r.status, err };
  const ans = delta.trim() || doneText.trim();
  return ans ? { ok: true, status: r.status, ans } : { ok: false, status: r.status, err: 'Empty SSE' };
}

async function callAI(preferredApinex, preferredXingchi, history, parts, systemPrompt) {
  const errors = [];

  if (process.env.BEATAPI_API_KEY) {
    // 1) Прямой /v1/responses
    const d = await callBeatAPIDirect(history, parts, systemPrompt);
    if (d.ok) return d.answer;
    errors.push(`[BeatAPI direct] ${d.status || ''} ${d.err}`);

    // 2) Через capabilities search -> inspect -> run
    const c = await callBeatAPIViaCapabilities(history, parts, systemPrompt);
    if (c.ok) return c.answer;
    errors.push(`[BeatAPI capabilities] ${c.err}`);
  }

  if (process.env.APINEX_API_KEY) {
    const messages = buildChatMessages(history, parts, systemPrompt);
    const r = await callApinex(preferredApinex || 'free/gpt-6-luna', messages, 45000);
    if (r.ok) return r.ans;
    errors.push(`[APInex] ${r.status} ${r.err}`);
  }

  if (process.env.XINGCHI_API_KEY) {
    const r = await callXingchi(preferredXingchi || 'gpt-6.1-sol', history, parts, systemPrompt);
    if (r.ok) return r.ans;
    errors.push(`[Xingchi] ${r.status} ${r.err}`);
  }

  throw new Error(errors.slice(0, 5).join(' || '));
}

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: SERVER_VERSION,
    beatapiConfigured: !!process.env.BEATAPI_API_KEY,
    beatapiUrl: BEATAPI_URL,
    apinexConfigured: !!process.env.APINEX_API_KEY,
    xingchiKey: !!process.env.XINGCHI_API_KEY
  });
});

// Диагностика BeatAPI: Search + Inspect + попытка Run через capabilities
app.get('/api/test-beatapi', async (req, res) => {
  const apiKey = process.env.BEATAPI_API_KEY;
  const out = {
    server: SERVER_VERSION,
    hasKey: !!apiKey,
    direct: null,
    search: null,
    inspect: null,
    run: null
  };

  // 1. Прямой /v1/responses
  const dummyParts = [{ text: 'hi' }];
  const direct = await callBeatAPIDirect([], dummyParts, 'Reply with one word: ok');
  out.direct = direct.ok
    ? { ok: true, answer: direct.answer.slice(0, 100) }
    : { ok: false, err: String(direct.err).slice(0, 250) };

  // 2. Search
  const search = await beatSearch('AI chat model text generation');
  if (!search.ok || !search.data) {
    out.search = { ok: false, status: search.status, err: search.err || 'no data' };
    return res.json(out);
  }

  const refs = pickReferencesFromSearch(search.data);
  out.search = {
    ok: true,
    count: refs.length,
    samples: refs.slice(0, 8).map(r => ({
      reference: r.reference,
      name: r.name,
      description: r.description ? String(r.description).slice(0, 100) : undefined
    })),
    rawKeys: search.data ? Object.keys(search.data) : []
  };

  if (refs.length === 0) return res.json(out);

  // 3. Inspect первого подходящего
  const best = refs.find(x => /chat|text|llm|model|gpt|deepseek|glm|qwen/i.test(`${x.reference} ${x.name} ${x.description}`)) || refs[0];
  const inspect = await beatInspect(best.reference);
  out.inspect = {
    reference: best.reference,
    ok: inspect.ok,
    keys: inspect.data ? Object.keys(inspect.data) : [],
    schemaPreview: JSON.stringify(inspect.data?.input_schema || inspect.data?.schema || inspect.data?.input || {}).slice(0, 400),
    price: inspect.data?.price || inspect.data?.pricing || null,
    rawPreview: inspect.data ? JSON.stringify(inspect.data).slice(0, 400) : inspect.err
  };

  // 4. Run (если есть ключ)
  if (apiKey && inspect.ok) {
    const promptText = 'Reply with one word: ok';
    const input = buildCapabilityInput(inspect.data, promptText, [{ role: 'user', content: promptText }]);
    const run = await beatRun(best.reference, input, apiKey);
    out.run = {
      ok: run.ok,
      status: run.status,
      keys: run.data ? Object.keys(run.data) : [],
      text: extractText(run.data)?.slice(0, 150) || null,
      rawPreview: run.data ? JSON.stringify(run.data).slice(0, 400) : String(run.err || run.raw).slice(0, 300)
    };
  }

  res.json(out);
});

app.post('/api/chat', async (req, res) => {
  try {
    const { message, images, modelString, history, systemPrompt, files } = req.body;

    // Генерация картинки через Pollinations
    if (/нарисуй|сгенерируй картинку|draw|generate image|desenează|generează imagine/i.test(message || '')) {
      let clean = (message || '').replace(/нарисуй|сгенерируй|картинку|draw|generate|image|desenează|generează|imagine/gi, '').trim() || 'landscape';
      let en = clean;
      try {
        const t = await fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(clean)}`);
        const j = await t.json();
        if (j?.[0]?.[0]?.[0]) en = j[0][0][0];
      } catch (e) {}
      const prefix = /draw|generate/i.test(message) ? 'Here is your image:' : /desenează|generează/i.test(message) ? 'Iată imaginea ta:' : 'Вот твоя картинка:';
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(en)}?width=1024&height=1024&nologo=true`;
      return
