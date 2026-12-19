const express = require('express');
const cors = require('cors');
const pdf = require('pdf-parse');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

const BEAT_URL = (process.env.BEATAPI_URL || 'https://api.beatapi.io').replace(/\/+$/, '');
const SERVER_VERSION = 'v19-beatapi-clean';

function getText(data) {
  if (!data) return '';
  if (typeof data === 'string') return data;
  if (typeof data.output_text === 'string' && data.output_text.trim()) return data.output_text;
  if (typeof data.text === 'string' && data.text.trim()) return data.text;
  if (typeof data.answer === 'string' && data.answer.trim()) return data.answer;
  if (typeof data.result === 'string' && data.result.trim()) return data.result;

  const arr = data.output || data.items || data.data;
  if (Array.isArray(arr)) {
    const s = arr.map(i => {
      if (typeof i === 'string') return i;
      if (typeof i.text === 'string') return i.text;
      if (typeof i.content === 'string') return i.content;
      if (i && typeof i.output === 'string') return i.output;
      if (i && Array.isArray(i.content)) return i.content.map(c => c.text || '').join('');
      return '';
    }).join('\n').trim();
    if (s) return s;
  }

  if (data.choices && data.choices[0] && data.choices[0].message) {
    const c = data.choices[0].message.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map(x => x.text || '').join('');
  }
  return '';
}

async function reqJson(url, opts = {}, ms = 40000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    const raw = await r.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) {}
    return { ok: r.ok, status: r.status, raw, data };
  } catch (e) {
    return { ok: false, status: 0, raw: '', data: null, err: e.name === 'AbortError' ? 'timeout' : e.message };
  } finally {
    clearTimeout(t);
  }
}

function buildPrompt(history, parts, systemPrompt) {
  const sys = systemPrompt ||
    "Ты Stas GPT. Отвечай на языке пользователя. Если вопрос на румынском — отвечай ТОЛЬКО на румынском. Используй Markdown для кода.";
  const lines = [`[System]\n${sys}`];
  if (Array.isArray(history)) {
    for (const m of history.slice(-10)) {
      if (m && m.text) lines.push(`[${m.user ? 'User' : 'Assistant'}]\n${m.text}`);
    }
  }
  const main = parts.find(p => p.text) ? parts.find(p => p.text).text : 'Привет';
  const extra = parts.filter(p => p.text && p.text !== main).map(p => p.text).join('\n');
  lines.push(`[User]\n${extra ? main + '\n' + extra : main}`);
  return lines.join('\n\n');
}

function buildMessages(history, parts, systemPrompt) {
  const sys = systemPrompt ||
    "Ты Stas GPT. Отвечай на языке пользователя. Если вопрос на румынском — отвечай ТОЛЬКО на румынском. Используй Markdown для кода.";
  const msgs = [{ role: 'system', content: sys }];
  if (Array.isArray(history)) {
    for (const m of history.slice(-10)) {
      if (m && m.text) msgs.push({ role: m.user ? 'user' : 'assistant', content: m.text });
    }
  }
  const main = parts.find(p => p.text) ? parts.find(p => p.text).text : 'Привет';
  const extra = parts.filter(p => p.text && p.text !== main).map(p => p.text).join('\n');
  msgs.push({ role: 'user', content: extra ? main + '\n' + extra : main });
  return msgs;
}

// --- BeatAPI: прямой вызов ---
async function beatDirect(model, messages, promptText) {
  const key = process.env.BEATAPI_API_KEY;
  if (!key) return { ok: false, err: 'BEATAPI_API_KEY не задан' };

  // Пробуем /v1/responses
  const r1 = await reqJson(`${BEAT_URL}/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
    body: JSON.stringify({
      model: model || 'gpt-4o-mini',
      input: promptText,
      store: false,
      stream: false
    })
  }, 50000);

  if (r1.ok && r1.data) {
    const t = getText(r1.data);
    if (t) return { ok: true, answer: t, via: 'responses' };
  }

  // Пробуем /v1/chat/completions
  const r2 = await reqJson(`${BEAT_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
    body: JSON.stringify({
      model: model || 'gpt-4o-mini',
      messages,
      max_tokens: 4000
    })
  }, 50000);

  if (r2.ok && r2.data) {
    const t = getText(r2.data);
    if (t) return { ok: true, answer: t, via: 'chat' };
  }

  return {
    ok: false,
    err: `direct responses: ${r1.status} ${(r1.data && r1.data.error && r1.data.error.message) || r1.raw.slice(0, 150)} | chat: ${r2.status} ${(r2.data && r2.data.error && r2.data.error.message) || r2.raw.slice(0, 150)}`
  };
}

// --- BeatAPI: capabilities search -> inspect -> run ---
async function beatCapabilities(promptText, messages) {
  const key = process.env.BEATAPI_API_KEY;
  if (!key) return { ok: false, err: 'BEATAPI_API_KEY не задан' };

  const s = await reqJson(`${BEAT_URL}/v1/capabilities/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'AI chat model text generation' })
  }, 20000);

  if (!s.data) return { ok: false, err: `search failed ${s.status}` };

  const rawList = s.data.items || s.data.results || s.data.capabilities || s.data.data || [];
  const list = Array.isArray(rawList) ? rawList : [];
  if (list.length === 0) return { ok: false, err: 'search returned 0 items' };

  const pick = list.find(x => /chat|text|llm|model|gpt|deepseek|glm|qwen/i.test(JSON.stringify(x))) || list[0];
  const reference = typeof pick === 'string' ? pick : (pick.reference || pick.id || pick.ref);
  if (!reference) return { ok: false, err: 'no reference in search item: ' + JSON.stringify(pick).slice(0, 200) };

  const ins = await reqJson(`${BEAT_URL}/v1/capabilities/inspect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reference })
  }, 20000);

  if (!ins.data) return { ok: false, err: `inspect failed ${ins.status}` };

  const schema = ins.data.input_schema || ins.data.schema || ins.data.input || {};
  const props = schema.properties || schema.fields || {};
  const input = {};
  if (props.messages) input.messages = messages;
  if (props.prompt) input.prompt = promptText;
  if (props.text) input.text = promptText;
  if (props.query) input.query = promptText;
  if (Object.keys(input).length === 0) {
    input.prompt = promptText;
    input.messages = messages;
  }

  const run = await reqJson(`${BEAT_URL}/v1/capabilities/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
    body: JSON.stringify({ reference, input })
  }, 60000);

  if (!run.data) return { ok: false, err: `run failed ${run.status}` };

  const direct = getText(run.data);
  if (direct) return { ok: true, answer: direct, via: 'capabilities' };

  // Если вернулась задача
  const taskId = run.data.task_id || run.data.taskId || run.data.id;
  if (taskId) {
    for (let i = 0; i < 15; i++) {
      await new Promise(r => setTimeout(r, 1500));
      const poll = await reqJson(`${BEAT_URL}/v1/tasks/${encodeURIComponent(taskId)}`, {
        headers: { 'Authorization': `Bearer ${key}` }
      }, 15000);
      const txt = getText(poll.data);
      if (txt) return { ok: true, answer: txt, via: 'capabilities-task' };
      const st = String((poll.data && poll.data.status) || '').toLowerCase();
      if (st === 'failed' || st === 'error') {
        return { ok: false, err: 'task failed: ' + JSON.stringify(poll.data).slice(0, 200) };
      }
    }
    return { ok: false, err: 'task polling timeout' };
  }

  return { ok: false, err: 'empty run result: ' + run.raw.slice(0, 200) };
}

async function callBeatAI(history, parts, systemPrompt) {
  const promptText = buildPrompt(history, parts, systemPrompt);
  const messages = buildMessages(history, parts, systemPrompt);

  // 1) Прямой вызов
  const d = await beatDirect(process.env.BEATAPI_MODEL || 'gpt-4o-mini', messages, promptText);
  if (d.ok) return d.answer;

  // 2) Через capabilities
  const c = await beatCapabilities(promptText, messages);
  if (c.ok) return c.answer;

  throw new Error(`BeatAPI: ${d.err} || ${c.err}`);
}

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: SERVER_VERSION,
    beatapiKey: !!process.env.BEATAPI_API_KEY,
    beatapiUrl: BEAT_URL
  });
});

app.get('/api/test-beatapi', async (req, res) => {
  const key = process.env.BEATAPI_API_KEY;
  const out = { server: SERVER_VERSION, hasKey: !!key, models: null, direct: null, capabilities: null };

  if (!key) return res.json({ ...out, error: 'BEATAPI_API_KEY не задан в Render' });

  // 1. Models
  const m = await reqJson(`${BEAT_URL}/v1/models`, {
    headers: { 'Authorization': `Bearer ${key}` }
  }, 15000);
  out.models = { status: m.status, preview: m.raw.slice(0, 400) };

  // 2. Direct
  const promptText = 'Reply with one word: ok';
  const messages = [{ role: 'user', content: 'hi' }];
  const d = await beatDirect(process.env.BEATAPI_MODEL || 'gpt-4o-mini', messages, promptText);
  out.direct = d.ok ? { ok: true, via: d.via, answer: d.answer.slice(0, 100) } : { ok: false, err: String(d.err).slice(0, 300) };

  // 3. Capabilities
  const c = await beatCapabilities(promptText, messages);
  out.capabilities = c.ok ? { ok: true, via: c.via, answer: c.answer.slice(0, 100) } : { ok: false, err: String(c.err).slice(0, 300) };

  res.json(out);
});

app.post('/api/chat', async (req, res) => {
  try {
    const { message, images, history, systemPrompt, files } = req.body;

    // Генерация картинки
    if (/нарисуй|сгенерируй картинку|draw|generate image|desenează|generează imagine/i.test(message || '')) {
      let clean = (message || '').replace(/нарисуй|сгенерируй|картинку|draw|generate|image|desenează|generează|imagine/gi, '').trim() || 'landscape';
      let en = clean;
      try {
        const t = await fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(clean)}`);
        const j = await t.json();
        if (j && j[0] && j[0][0] && j[0][0][0]) en = j[0][0][0];
      } catch (e) {}
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(en)}?width=1024&height=1024&nologo=true`;
      return res.json({ answer: `Вот твоя картинка:\n\n![Картинка](${url})` });
    }

    const parts = [{ text: message || 'Проанализируй это.' }];
    if (Array.isArray(images)) images.forEach(img => parts.push({ inlineData: { data: img } }));
    if (Array.isArray(files)) {
      for (const f of files) {
        try {
          const p = await pdf(Buffer.from(f.data, 'base64'));
          parts.push({ text: `\n[Файл ${f.name}]:\n${p.text}` });
        } catch (e) {}
      }
    }

    const answer = await callBeatAI(history, parts, systemPrompt);
    res.json({ answer });
  } catch (e) {
    console.error(e);
    res.json({ answer: 'Ошибка сервера: ' + e.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server ${SERVER_VERSION} on ${PORT}`));
