const express = require('express');
const cors = require('cors');
const pdf = require('pdf-parse');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

const APINEX_URL = (process.env.APINEX_BASE_URL || 'https://api.apinex.bond/v1').replace(/\/+$/, '');
const XINGCHI_URL = (process.env.XINGCHI_BASE_URL || 'https://api.xingchiapi.com/v1').replace(/\/+$/, '');
const SERVER_VERSION = 'v16-apinex-rpm';
const CODEX_VER = '1.0.0';

// Основная + один резерв (чтобы не сжигать лимит 5 RPM)
const APINEX_PRIMARY = 'free/gpt-6-luna';
const APINEX_FALLBACK = 'free/deepseek-v4-flash-0731';

const XINGCHI_MODELS = ['gpt-6.1-sol', 'gpt-5.4-mini'];
const CODEX_TOOLS = [{ type: 'local_shell' }, { type: 'web_search' }];

function extractText(data) {
  if (!data) return '';
  if (typeof data.output_text === 'string' && data.output_text.trim()) {
    return data.output_text;
  }
  let out = '';
  if (Array.isArray(data.output)) {
    out = data.output
      .flatMap(i => {
        if (i.type === 'message' && Array.isArray(i.content)) {
          return i.content.map(c => c.text || '').filter(Boolean);
        }
        if (typeof i.text === 'string') return [i.text];
        if (typeof i.content === 'string') return [i.content];
        return [];
      })
      .join('\n')
      .trim();
  }
  if (out) return out;
  if (data.choices?.[0]?.message?.content) {
    const c = data.choices[0].message.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map(x => x.text || '').join('').trim();
  }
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

function buildChatMessages(history, parts, systemPrompt) {
  const sys = systemPrompt ||
    "Ты Stas GPT. Отвечай на языке пользователя. Если вопрос на румынском — отвечай ТОЛЬКО на румынском. Не используй итальянский или другие языки. Используй Markdown для кода и списков.";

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

async function callApinex(model, messages, timeoutMs = 45000) {
  const apiKey = process.env.APINEX_API_KEY;
  if (!apiKey) return { ok: false, status: 0, err: 'APINEX_API_KEY not set' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const r = await fetch(`${APINEX_URL}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: 8000,
        stream: false
      })
    });

    const raw = await r.text();
    const status = r.status;
    let data = null;
    try { data = JSON.parse(raw); } catch (e) {}

    if (data?.error) {
      return { ok: false, status, err: data.error.message || JSON.stringify(data.error) };
    }
    const ans = extractText(data);
    if (ans) return { ok: true, status, ans };
    return { ok: false, status, err: `Empty (${status}): ${raw.slice(0, 200)}` };
  } catch (e) {
    return { ok: false, status: 0, err: e.name === 'AbortError' ? 'timeout' : e.message };
  } finally {
    clearTimeout(timer);
  }
}

function buildCodexInput(history, parts) {
  const input = [];
  if (history && history.length) {
    for (const m of history.slice(-10)) {
      if (!m?.text) continue;
      input.push({
        type: 'message',
        role: m.user ? 'user' : 'assistant',
        content: [{ type: m.user ? 'input_text' : 'output_text', text: m.text }]
      });
    }
  }
  const main = parts.find(p => p.text)?.text || 'Проанализируй';
  const extra = parts.filter(p => p.text && p.text !== main).map(p => p.text).join('\n');
  const content = [{ type: 'input_text', text: extra ? main + '\n' + extra : main }];
  for (const p of parts) {
    if (p.inlineData) {
      content.push({ type: 'input_image', image_url: 'data:image/jpeg;base64,' + p.inlineData.data });
    }
  }
  input.push({ type: 'message', role: 'user', content });
  return input;
}

async function callXingchi(model, input, instructions, timeoutMs = 25000) {
  const apiKey = process.env.XINGCHI_API_KEY;
  if (!apiKey) return { ok: false, status: 0, err: 'XINGCHI_API_KEY not set' };

  const sid = crypto.randomUUID();
  const body = {
    model,
    instructions,
    input,
    store: false,
    stream: true,
    reasoning: { effort: 'medium', summary: 'auto' },
    prompt_cache_key: crypto.randomUUID(),
    tools: CODEX_TOOLS,
    tool_choice: 'auto',
    parallel_tool_calls: false,
    include: ['reasoning.encrypted_content']
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const r = await fetch(`${XINGCHI_URL}/responses`, {
      method: 'POST',
      signal: controller.signal,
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
      body: JSON.stringify(body)
    });

    const raw = await r.text();
    const status = r.status;

    if (!raw.trim().startsWith('data:') && !raw.trim().startsWith('event:')) {
      let d = null;
      try { d = JSON.parse(raw); } catch (e) {}
      if (d?.error) return { ok: false, status, err: d.error.message || JSON.stringify(d.error) };
      const ans = extractText(d);
      return ans ? { ok: true, status, ans } : { ok: false, status, err: `Empty (${status}): ${raw.slice(0, 200)}` };
    }

    const { delta, doneText, err } = parseSSE(raw);
    if (err) return { ok: false, status, err };
    const ans = delta.trim() || doneText.trim();
    return ans ? { ok: true, status, ans } : { ok: false, status, err: `Empty SSE (${status}): ${raw.slice(0, 200)}` };
  } catch (e) {
    return { ok: false, status: 0, err: e.name === 'AbortError' ? 'timeout' : e.message };
  } finally {
    clearTimeout(timer);
  }
}

async function callAI(preferredApinexModel, preferredXingchiModel, history, parts, systemPrompt) {
  const errors = [];

  if (process.env.APINEX_API_KEY) {
    const messages = buildChatMessages(history, parts, systemPrompt);
    const first = preferredApinexModel || APINEX_PRIMARY;

    const r1 = await callApinex(first, messages, 45000);
    if (r1.ok) return r1.ans;
    errors.push(`[APInex ${first}] ${r1.status} ${r1.err}`);

    // Если 429 — не долбим APInex дальше, чтобы не усугублять лимит
    if (r1.status !== 429 && first !== APINEX_FALLBACK) {
      const r2 = await callApinex(APINEX_FALLBACK, messages, 45000);
      if (r2.ok) return r2.ans;
      errors.push(`[APInex ${APINEX_FALLBACK}] ${r2.status} ${r2.err}`);
    }

    if (r1.status === 429) {
      throw new Error('APInex: Rate limit exceeded (максимум 5 запросов в минуту). Подождите ~55 секунд и повторите.');
    }
  }

  if (process.env.XINGCHI_API_KEY) {
    const instructions = "You are Codex, a coding agent. Follow user language strictly.\n\n" +
      (systemPrompt || "Отвечай на языке пользователя. Если вопрос на румынском — отвечай ТОЛЬКО на румынском. Используй Markdown.");
    const input = buildCodexInput(history, parts);
    const xModels = [...new Set([preferredXingchiModel || 'gpt-6.1-sol', ...XINGCHI_MODELS])];

    for (const m of xModels) {
      const r = await callXingchi(m, input, instructions, 25000);
      if (r.ok) return r.ans;
      errors.push(`[Xingchi ${m}] ${r.status} ${r.err}`);
      if (r.status === 401) break;
    }
  }

  throw new Error(errors.slice(0, 4).join(' || '));
}

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: SERVER_VERSION,
    apinexConfigured: !!process.env.APINEX_API_KEY,
    apinexUrl: APINEX_URL,
    xingchiKey: !!process.env.XINGCHI_API_KEY
  });
});

// Тестирует ТОЛЬКО 1 модель (по умолчанию free/gpt-6-luna), чтобы не сжечь 5 RPM
app.get('/api/test-apinex', async (req, res) => {
  if (!process.env.APINEX_API_KEY) {
    return res.json({ error: 'APINEX_API_KEY not set' });
  }
  const model = req.query.model || APINEX_PRIMARY;
  const messages = [
    { role: 'system', content: 'Reply with one word: ok' },
    { role: 'user', content: 'hi' }
  ];
  const r = await callApinex(model, messages, 20000);
  res.json({
    server: SERVER_VERSION,
    model,
    ok: r.ok,
    status: r.status,
    answer: r.ok ? r.ans.slice(0, 100) : undefined,
    error: r.ok ? undefined : String(r.err).slice(0, 250)
  });
});

app.post('/api/chat', async (req, res) => {
  try {
    const { message, images, modelString, history, systemPrompt, files } = req.body;

    if (/нарисуй|сгенерируй картинку|draw|generate image|desenează|generează imagine/i.test(message || '')) {
      let clean = (message || '')
        .replace(/нарисуй|сгенерируй|картинку|draw|generate|image|desenează|generează|imagine/gi, '')
        .trim() || 'landscape';
      let en = clean;
      try {
        const t = await fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(clean)}`);
        const j = await t.json();
        if (j?.[0]?.[0]?.[0]) en = j[0][0][0];
      } catch (e) {}
      const prefix = /draw|generate/i.test(message) ? 'Here is your image:' : /desenează|generează/i.test(message) ? 'Iată imaginea ta:' : 'Вот твоя картинка:';
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(en)}?width=1024&height=1024&nologo=true`;
      return res.json({ answer: `${prefix}\n\n![Картинка](${url})` });
    }

    const apinexMap = {
      'gemini-3.5-flash-lite': 'free/gpt-6-luna',
      'gemini-4-hydrogen': 'free/deepseek-v4-flash-0731',
      'gemini-4-carbon': 'free/deepseek-v4-pro-0813',
      'gemini-3-flash': 'free/glm-5.3',
      'gemini-3.1-flash-lite': 'free/muse-spark-1.3'
    };

    const xingchiMap = {
      'gemini-3.5-flash-lite': 'gpt-5.4-mini',
      'gemini-4-hydrogen': 'gpt-5.6-sol',
      'gemini-4-carbon': 'gpt-6.1-sol',
      'gemini-3-flash': 'gpt-6',
      'gemini-3.1-flash-lite': 'gpt-5.3-codex-spark'
    };

    const apinexModel = apinexMap[modelString] || APINEX_PRIMARY;
    const xingchiModel = xingchiMap[modelString] || 'gpt-6.1-sol';

    const parts = [{ text: message || 'Проанализируй это.' }];

    if (images?.length) {
      images.forEach(img => parts.push({ inlineData: { mimeType: 'image/jpeg', data: img } }));
    }

    if (files?.length) {
      for (const f of files) {
        try {
          const p = await pdf(Buffer.from(f.data, 'base64'));
          parts.push({ text: `\n[Файл ${f.name}]:\n${p.text}` });
        } catch (e) {}
      }
    }

    const answer = await callAI(apinexModel, xingchiModel, history, parts, systemPrompt);
    res.json({ answer });
  } catch (e) {
    console.error(e);
    res.json({ answer: 'Ошибка сервера: ' + e.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server ${SERVER_VERSION} on ${PORT}`));
