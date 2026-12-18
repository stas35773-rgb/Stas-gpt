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
const SERVER_VERSION = 'v8-diag';

const TEST_VERSIONS = ['0.65.0', '0.70.0', '0.75.0', '0.80.0', '0.85.0', '0.90.0', '0.95.0', '0.99.0', '1.0.0'];
const CALL_VERSIONS = ['0.99.0', '0.95.0', '0.90.0', '0.85.0', '0.80.0', '0.75.0', '1.0.0', '0.70.0'];

const CODEX_TOOLS = [{ type: 'local_shell' }, { type: 'web_search' }];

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

async function tryHttp(apiKey, model, input, instructions, ver, timeoutMs = 20000) {
  const sid = crypto.randomUUID();
  const body = {
    model, instructions, input,
    tools: CODEX_TOOLS, tool_choice: 'auto', parallel_tool_calls: false,
    reasoning: { effort: 'medium', summary: 'auto' },
    store: false, stream: true,
    include: ['reasoning.encrypted_content'],
    prompt_cache_key: crypto.randomUUID()
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const r = await fetch(`${BASE_URL}/responses`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'Accept': 'text/event-stream',
        'User-Agent': `codex_cli_rs/${ver} (Linux; x86_64)`,
        'originator': 'codex_cli_rs',
        'version': ver,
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
      if (d?.error) {
        return { ok: false, status, err: d.error.message || JSON.stringify(d.error) };
      }
      const ans = extractText(d);
      return ans ? { ok: true, status, ans } : { ok: false, status, err: `Empty JSON (${status}): ${raw.slice(0, 200)}` };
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

function tryWs(apiKey, model, input, instructions, ver) {
  return new Promise(resolve => {
    const sid = crypto.randomUUID();
    let finished = false, delta = '', doneText = '';
    const ws = new WebSocket(WS_URL, {
      handshakeTimeout: 12000,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'User-Agent': `codex_cli_rs/${ver} (Linux; x86_64)`,
        'originator': 'codex_cli_rs',
        'version': ver,
        'session_id': sid,
        'x-openai-actor-authorization': 'local-image-extension',
        'OpenAI-Beta': 'responses_websockets=v2'
      }
    });
    const finish = (ok, val) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { ws.close(); } catch (e) {}
      resolve(ok ? { ok: true, ans: val } : { ok: false, err: val });
    };
    const timer = setTimeout(() => finish(false, 'WS timeout'), 20000);
    ws.on('open', () => {
      ws.send(JSON.stringify({
        type: 'response.create', model, instructions, input,
        tools: CODEX_TOOLS, tool_choice: 'auto', parallel_tool_calls: false,
        reasoning: { effort: 'medium', summary: 'auto' },
        store: false, include: ['reasoning.encrypted_content'],
        prompt_cache_key: crypto.randomUUID()
      }));
    });
    ws.on('message', buf => {
      try {
        const p = JSON.parse(buf.toString());
        if (p.error) return finish(false, p.error.message || JSON.stringify(p.error));
        if (p.type === 'response.output_text.delta' && typeof p.delta === 'string') delta += p.delta;
        else if (p.type === 'response.completed' && p.response) {
          doneText = extractText(p.response) || doneText;
          return finish(true, delta.trim() || doneText.trim());
        } else if (p.type === 'response.output_item.done' && p.item) {
          const t = extractText({ output: [p.item] });
          if (t) doneText = t;
        }
      } catch (e) {}
    });
    ws.on('error', e => finish(false, e.message));
    ws.on('close', () => {
      if (!finished) {
        const ans = delta.trim() || doneText.trim();
        if (ans) finish(true, ans);
        else finish(false, 'WS closed');
      }
    });
  });
}

async function callAI(apiKey, preferredModel, history, parts, systemPrompt) {
  const instructions = "You are Codex, a coding agent. Follow user language strictly.\n\n" +
    (systemPrompt || "Отвечай на языке пользователя. Если вопрос на румынском — отвечай ТОЛЬКО на румынском. Используй Markdown.");
  const input = buildInput(history, parts);
  const models = [...new Set([preferredModel, 'gpt-6.1-sol', 'codex-mini-latest'])];
  const errors = [];

  for (const m of models) {
    for (const v of CALL_VERSIONS) {
      const r = await tryHttp(apiKey, m, input, instructions, v, 25000);
      if (r.ok) return r.ans;
      errors.push(`[HTTP ${v} ${m}] ${r.err}`);
      if (r.status === 401 || /invalid.*key|unauthorized/i.test(r.err || '')) break;
    }
  }

  for (const m of models.slice(0, 2)) {
    for (const v of ['0.99.0', '0.90.0', '1.0.0']) {
      const r = await tryWs(apiKey, m, input, instructions, v);
      if (r.ok) return r.ans;
      errors.push(`[WS ${v} ${m}] ${r.err}`);
    }
  }
  throw new Error(errors.slice(0, 5).join(' || '));
}

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', version: SERVER_VERSION, baseUrl: BASE_URL, hasKey: !!process.env.XINGCHI_API_KEY });
});

app.get('/api/models', async (req, res) => {
  try {
    const r = await fetch(`${BASE_URL}/models`, {
      headers: { 'Authorization': `Bearer ${process.env.XINGCHI_API_KEY}` }
    });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch (e) { data = { raw: text.slice(0, 1000) }; }
    res.json({ status: r.status, data });
  } catch (e) {
    res.json({ error: e.message });
  }
});

app.get('/api/test', async (req, res) => {
  const model = req.query.model || 'gpt-6.1-sol';
  const apiKey = process.env.XINGCHI_API_KEY;
  const instructions = 'You are Codex. Reply with one word: ok';
  const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }];

  const results = await Promise.all(
    TEST_VERSIONS.map(async (v) => {
      const r = await tryHttp(apiKey, model, input, instructions, v, 8000);
      return {
        version: v,
        ok: r.ok,
        status: r.status,
        answer: r.ok ? r.ans.slice(0, 120) : undefined,
        error: r.ok ? undefined : String(r.err).slice(0, 200)
      };
    })
  );

  res.json({ model, server: SERVER_VERSION, results });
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
      'gemini-4-hydrogen': 'gpt-5.6',
      'gemini-4-carbon': 'gpt-6.1-sol',
      'gemini-3-flash': 'gpt-6',
      'gemini-3.1-flash-lite': 'codex-mini-latest'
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
