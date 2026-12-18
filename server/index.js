const express = require('express');
const cors = require('cors');
const pdf = require('pdf-parse');
const crypto = require('crypto');
const WebSocket = require('ws');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

const BASE_URL = 'https://api.xingchiapi.com/v1';
const WS_URL = 'wss://api.xingchiapi.com/v1/responses';
const SERVER_VERSION = 'v11-opencode-ws';
const CODEX_VER = '1.0.0';

const TEST_MODEL = 'gpt-6.1-sol';
const FALLBACK_MODELS = ['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6', 'gpt-5.6-sol', 'gpt-5.4-mini'];

function extractText(data) {
  if (!data) return '';
  if (typeof data.output_text === 'string' && data.output_text.trim()) return data.output_text;
  let out = '';
  if (Array.isArray(data.output)) {
    out = data.output.flatMap(i => {
      if (i.type === 'message' && Array.isArray(i.content)) return i.content.map(c => c.text || '').filter(Boolean);
      if (typeof i.text === 'string') return [i.text];
      if (typeof i.content === 'string') return [i.content];
      return [];
    }).join('\n').trim();
  }
  return out || data.choices?.[0]?.message?.content || '';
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

function buildInput(history, parts) {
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
    if (p.inlineData) content.push({ type: 'input_image', image_url: 'data:image/jpeg;base64,' + p.inlineData.data });
  }
  input.push({ type: 'message', role: 'user', content });
  return input;
}

async function tryResponses(apiKey, model, input, instructions, cfg) {
  const { mode, stream = true, ver = CODEX_VER, timeoutMs = 15000 } = cfg;
  const sid = crypto.randomUUID();

  const body = {
    model,
    instructions,
    input,
    store: false,
    stream
  };

  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`,
    'Accept': stream ? 'text/event-stream' : 'application/json'
  };

  if (mode === 'codex-apikey') {
    headers['User-Agent'] = `codex_cli_rs/${ver} (Linux; x86_64)`;
    headers['originator'] = 'codex_cli_rs';
    headers['version'] = ver;
    headers['session_id'] = sid;
    headers['x-openai-actor-authorization'] = 'local-image-extension';
    headers['OpenAI-Beta'] = 'responses=experimental';
    body.tools = [{ type: 'local_shell' }, { type: 'web_search' }];
    body.tool_choice = 'auto';
    body.parallel_tool_calls = false;
    body.reasoning = { effort: 'medium', summary: 'auto' };
    body.include = ['reasoning.encrypted_content'];
    body.prompt_cache_key = crypto.randomUUID();
  } else if (mode === 'codex-compat') {
    headers['User-Agent'] = `codex_cli_rs/${ver} (Linux; x86_64)`;
    headers['originator'] = 'codex_cli_rs';
    headers['version'] = ver;
    headers['session_id'] = sid;
    body.reasoning = { effort: 'medium', summary: 'auto' };
    body.prompt_cache_key = crypto.randomUUID();
  } else if (mode === 'codex-compat-beta') {
    headers['User-Agent'] = `codex_cli_rs/${ver} (Linux; x86_64)`;
    headers['originator'] = 'codex_cli_rs';
    headers['version'] = ver;
    headers['session_id'] = sid;
    headers['OpenAI-Beta'] = 'responses=experimental';
    body.reasoning = { effort: 'medium', summary: 'auto' };
    body.prompt_cache_key = crypto.randomUUID();
  } else if (mode === 'opencode') {
    headers['User-Agent'] = 'opencode/1.0.0';
    body.reasoning = { effort: 'medium' };
  } else if (mode === 'plain') {
    // вообще без кастомных заголовков
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const r = await fetch(`${BASE_URL}/responses`, {
      method: 'POST',
      signal: controller.signal,
      headers,
      body: JSON.stringify(body)
    });
    const raw = await r.text();
    const status = r.status;

    if (!stream || (!raw.trim().startsWith('data:') && !raw.trim().startsWith('event:'))) {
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

function tryWs(apiKey, model, input, instructions) {
  return new Promise(resolve => {
    const sid = crypto.randomUUID();
    let finished = false, delta = '', doneText = '';

    const ws = new WebSocket(WS_URL, {
      handshakeTimeout: 12000,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'User-Agent': `codex_cli_rs/${CODEX_VER} (Linux; x86_64)`,
        'originator': 'codex_cli_rs',
        'version': CODEX_VER,
        'session_id': sid,
        'x-openai-actor-authorization': 'local-image-extension',
        'OpenAI-Beta': 'responses_websockets=v2'
      }
    });

    const finish = (payload) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { ws.close(); } catch (e) {}
      resolve(payload);
    };

    const timer = setTimeout(() => finish({ ok: false, err: 'WS timeout' }), 15000);

    ws.on('unexpected-response', (req, res) => {
      let body = '';
      res.on('data', c => body += c.toString());
      res.on('end', () => {
        finish({
          ok: false,
          wsStatus: res.statusCode,
          wsBody: body.slice(0, 500),
          wsHeaders: {
            'content-type': res.headers['content-type'],
            'server': res.headers['server'],
            'x-request-id': res.headers['x-request-id']
          }
        });
      });
    });

    ws.on('open', () => {
      ws.send(JSON.stringify({
        type: 'response.create',
        model,
        instructions,
        input,
        tools: [{ type: 'local_shell' }, { type: 'web_search' }],
        tool_choice: 'auto',
        parallel_tool_calls: false,
        reasoning: { effort: 'medium', summary: 'auto' },
        store: false,
        include: ['reasoning.encrypted_content'],
        prompt_cache_key: crypto.randomUUID()
      }));
    });

    ws.on('message', buf => {
      try {
        const p = JSON.parse(buf.toString());
        if (p.error) return finish({ ok: false, err: p.error.message || JSON.stringify(p.error) });
        if (p.type === 'response.output_text.delta' && typeof p.delta === 'string') delta += p.delta;
        else if (p.type === 'response.completed' && p.response) {
          doneText = extractText(p.response) || doneText;
          return finish({ ok: true, ans: delta.trim() || doneText.trim() });
        } else if (p.type === 'response.output_item.done' && p.item) {
          const t = extractText({ output: [p.item] });
          if (t) doneText = t;
        }
      } catch (e) {}
    });

    ws.on('error', e => finish({ ok: false, err: e.message }));
    ws.on('close', (code, reason) => {
      if (!finished) {
        const ans = delta.trim() || doneText.trim();
        if (ans) finish({ ok: true, ans });
        else finish({ ok: false, code, reason: reason?.toString() || 'WS closed' });
      }
    });
  });
}

async function callAI(apiKey, preferredModel, history, parts, systemPrompt) {
  const instructions = "You are Codex, a coding agent. Follow user language strictly.\n\n" +
    (systemPrompt || "Отвечай на языке пользователя. Если вопрос на румынском — отвечай ТОЛЬКО на румынском. Используй Markdown.");
  const input = buildInput(history, parts);
  const models = [...new Set([preferredModel, ...FALLBACK_MODELS])];

  const modes = [
    { mode: 'opencode', stream: true },
    { mode: 'opencode', stream: false },
    { mode: 'plain', stream: true },
    { mode: 'codex-compat', stream: true },
    { mode: 'codex-apikey', stream: true }
  ];

  const errors = [];

  for (const m of models) {
    for (const cfg of modes) {
      const r = await tryResponses(apiKey, m, input, instructions, { ...cfg, timeoutMs: 25000 });
      if (r.ok) return r.ans;
      errors.push(`[${cfg.mode} s=${cfg.stream} ${m}] ${r.err}`);
    }
  }

  const ws = await tryWs(apiKey, preferredModel, input, instructions);
  if (ws.ok) return ws.ans;
  errors.push(`[WS ${preferredModel}] ${JSON.stringify(ws).slice(0, 200)}`);

  throw new Error(errors.slice(0, 5).join(' || '));
}

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', version: SERVER_VERSION, codexVersion: CODEX_VER, hasKey: !!process.env.XINGCHI_API_KEY });
});

app.get('/api/test-matrix', async (req, res) => {
  const apiKey = process.env.XINGCHI_API_KEY;
  const instructions = 'Reply with one word: ok';
  const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }];

  const cfgs = [
    { name: 'opencode-stream', mode: 'opencode', stream: true },
    { name: 'opencode-nonstream', mode: 'opencode', stream: false },
    { name: 'plain-stream', mode: 'plain', stream: true },
    { name: 'plain-nonstream', mode: 'plain', stream: false },
    { name: 'compat-stream', mode: 'codex-compat', stream: true },
    { name: 'compat-nonstream', mode: 'codex-compat', stream: false },
    { name: 'compat-beta-stream', mode: 'codex-compat-beta', stream: true },
    { name: 'apikey-stream', mode: 'codex-apikey', stream: true },
    { name: 'apikey-nonstream', mode: 'codex-apikey', stream: false }
  ];

  const results = [];
  for (const cfg of cfgs) {
    const r = await tryResponses(apiKey, TEST_MODEL, input, instructions, { ...cfg, timeoutMs: 12000 });
    results.push({
      name: cfg.name,
      ok: r.ok,
      status: r.status,
      ans: r.ok ? r.ans.slice(0, 60) : undefined,
      err: r.ok ? undefined : String(r.err).slice(0, 180)
    });
  }

  res.json({ server: SERVER_VERSION, model: TEST_MODEL, results });
});

app.get('/api/test-ws', async (req, res) => {
  const apiKey = process.env.XINGCHI_API_KEY;
  const model = req.query.model || TEST_MODEL;
  const instructions = 'Reply with one word: ok';
  const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }];

  const r = await tryWs(apiKey, model, input, instructions);
  res.json({ server: SERVER_VERSION, model, wsUrl: WS_URL, result: r });
});

app.post('/api/chat', async (req, res) => {
  try {
    const { message, images, modelString, history, systemPrompt, files } = req.body;
    const apiKey = process.env.XINGCHI_API_KEY;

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
      return res.json({ answer: `${prefix}\n\n![Картинка](${url})` });
    }

    const map = {
      'gemini-3.5-flash-lite': 'gpt-5.4-mini',
      'gemini-4-hydrogen': 'gpt-5.6-sol',
      'gemini-4-carbon': 'gpt-6.1-sol',
      'gemini-3-flash': 'gpt-6',
      'gemini-3.1-flash-lite': 'gpt-5.3-codex-spark'
    };
    const model = map[modelString] || 'gpt-6.1-sol';
    const parts = [{ text: message || 'Проанализируй это.' }];

    if (images?.length) images.forEach(img => parts.push({ inlineData: { mimeType: 'image/jpeg', data: img } }));
    if (files?.length) {
      for (const f of files) {
        try {
          const p = await pdf(Buffer.from(f.data, 'base64'));
          parts.push({ text: `\n[Файл ${f.name}]:\n${p.text}` });
        } catch (e) {}
      }
    }

    const answer = await callAI(apiKey, model, history, parts, systemPrompt);
    res.json({ answer });
  } catch (e) {
    console.error(e);
    res.json({ answer: 'Ошибка сервера: ' + e.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server ${SERVER_VERSION} on ${PORT}`));
