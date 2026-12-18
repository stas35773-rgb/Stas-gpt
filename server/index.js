const express = require('express');
const cors = require('cors');
const pdf = require('pdf-parse');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

const BASE_URL = 'https://api.xingchiapi.com/v1';
const CODEX_VERSION = process.env.CODEX_VERSION || '0.60.0';
const SERVER_VERSION = 'v6-codex-http';

const CODEX_TOOLS = [
  {
    type: 'function',
    name: 'shell',
    description: 'Runs a shell command and returns its output.',
    strict: false,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'array', items: { type: 'string' } },
        workdir: { type: 'string' },
        timeout_ms: { type: 'number' }
      },
      required: ['command'],
      additionalProperties: false
    }
  }
];

function extractResponsesText(data) {
  if (!data) return '';
  if (typeof data.output_text === 'string' && data.output_text.trim()) {
    return data.output_text;
  }

  let answer = '';
  if (Array.isArray(data.output)) {
    answer = data.output
      .flatMap(item => {
        if (item.type === 'message' && Array.isArray(item.content)) {
          return item.content.map(c => c.text || '').filter(Boolean);
        }
        if (typeof item.text === 'string') return [item.text];
        if (typeof item.content === 'string') return [item.content];
        return [];
      })
      .join('\n')
      .trim();
  }

  if (!answer && data.choices?.[0]?.message?.content) {
    answer = data.choices[0].message.content;
  }
  return answer;
}

function parseSSE(rawText) {
  let deltaText = '';
  let completedText = '';
  let streamError = null;

  for (const line of rawText.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payloadStr = line.slice(5).trim();
    if (!payloadStr || payloadStr === '[DONE]') continue;

    let payload;
    try {
      payload = JSON.parse(payloadStr);
    } catch (e) {
      continue;
    }

    if (payload.error) {
      streamError = payload.error.message || JSON.stringify(payload.error);
      continue;
    }

    if (payload.type === 'response.output_text.delta' && typeof payload.delta === 'string') {
      deltaText += payload.delta;
    } else if (payload.type === 'response.completed' && payload.response) {
      completedText = extractResponsesText(payload.response) || completedText;
    } else if (payload.type === 'response.output_item.done' && payload.item) {
      const t = extractResponsesText({ output: [payload.item] });
      if (t) completedText = t;
    }
  }

  return { deltaText, completedText, streamError };
}

async function requestCodexResponses(apiKey, model, input, instructions) {
  const url = `${BASE_URL}/responses`;
  const sessionId = crypto.randomUUID();

  const body = {
    model,
    instructions,
    input,
    tools: CODEX_TOOLS,
    tool_choice: 'auto',
    parallel_tool_calls: false,
    reasoning: { effort: 'medium', summary: 'auto' },
    store: false,
    stream: true,
    include: ['reasoning.encrypted_content'],
    prompt_cache_key: crypto.randomUUID()
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
      'Accept': 'text/event-stream',
      'User-Agent': `codex_cli_rs/${CODEX_VERSION} (Linux 6.1.0; x86_64)`,
      'originator': 'codex_cli_rs',
      'version': CODEX_VERSION,
      'session_id': sessionId,
      'conversation_id': sessionId,
      'x-openai-actor-authorization': 'local-image-extension',
      'OpenAI-Beta': 'responses=experimental'
    },
    body: JSON.stringify(body)
  });

  const rawText = await response.text();
  const contentType = response.headers.get('content-type') || '';

  const isSSE =
    contentType.includes('text/event-stream') ||
    rawText.trim().startsWith('event:') ||
    rawText.trim().startsWith('data:');

  if (!isSSE) {
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (e) {
      return { ok: false, error: `Invalid JSON (${response.status}): ${rawText.slice(0, 400)}` };
    }
    if (data.error) {
      return { ok: false, error: `API Error: ${data.error.message || JSON.stringify(data.error)}` };
    }
    const answer = extractResponsesText(data);
    if (!answer) {
      return { ok: false, error: `Empty response (${response.status}): ${rawText.slice(0, 400)}` };
    }
    return { ok: true, answer };
  }

  const { deltaText, completedText, streamError } = parseSSE(rawText);
  if (streamError) {
    return { ok: false, error: `API Error: ${streamError}` };
  }

  const answer = (deltaText.trim() || completedText.trim());
  if (!answer) {
    return { ok: false, error: `Empty SSE (${response.status}): ${rawText.slice(0, 400)}` };
  }

  return { ok: true, answer };
}

async function callAI(apiKey, preferredModel, history, currentParts, systemPrompt) {
  const defaultSystem =
    "Отвечай на языке пользователя. Если вопрос на румынском — отвечай ТОЛЬКО на румынском. Не используй итальянский или другие языки. Используй Markdown для кода и списков. ВАЖНО: Если пишешь код, ставь перенос строки после открывающих ``` и перед закрывающими.";

  const instructions =
    "You are Codex, a coding agent. Follow the user's language and instructions strictly.\n\n" +
    (systemPrompt || defaultSystem);

  const input = [];

  if (history && history.length > 0) {
    for (const msg of history.slice(-10)) {
      if (!msg?.text) continue;
      if (msg.user) {
        input.push({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: msg.text }]
        });
      } else {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: msg.text }]
        });
      }
    }
  }

  const primaryText = currentParts.find(p => p.text)?.text || 'Проанализируй';
  const extraTexts = currentParts
    .filter(p => p.text && p.text !== primaryText)
    .map(p => p.text)
    .join('\n');

  const fullText = extraTexts ? `${primaryText}\n${extraTexts}` : primaryText;
  const images = currentParts.filter(p => p.inlineData);

  const userContent = [{ type: 'input_text', text: fullText }];
  if (images.length > 0) {
    for (const img of images) {
      userContent.push({
        type: 'input_image',
        image_url: `data:image/jpeg;base64,${img.inlineData.data}`
      });
    }
  }

  input.push({
    type: 'message',
    role: 'user',
    content: userContent
  });

  const modelsToTry = [...new Set([
    preferredModel,
    'gpt-6.1-sol',
    'codex-mini-latest'
  ])];

  const errors = [];

  for (const model of modelsToTry) {
    try {
      const res = await requestCodexResponses(apiKey, model, input, instructions);
      if (res.ok) return res.answer;
      errors.push(`[${model}] ${res.error}`);
    } catch (e) {
      errors.push(`[${model}] ${e.message}`);
    }
  }

  throw new Error(errors.slice(0, 3).join(' || '));
}

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: SERVER_VERSION,
    codexVersion: CODEX_VERSION,
    baseUrl: BASE_URL,
    hasKey: !!process.env.XINGCHI_API_KEY
  });
});

app.get('/api/models', async (req, res) => {
  try {
    const r = await fetch(`${BASE_URL}/models`, {
      headers: { 'Authorization': `Bearer ${process.env.XINGCHI_API_KEY}` }
    });
    const data = await r.json();
    res.json(data);
  } catch (e) {
    res.json({ error: e.message });
  }
});

app.post('/api/chat', async (req, res) => {
  try {
    const { message, images, modelString, history, systemPrompt, files } = req.body;
    const apiKey = process.env.XINGCHI_API_KEY;

    const isImageRequest =
      /нарисуй|сгенерируй картинку|draw|generate image|desenează|generează imagine/i.test(message || '');

    if (isImageRequest) {
      let cleanPrompt = (message || '')
        .replace(/нарисуй|сгенерируй|картинку|draw|generate|image|desenează|generează|imagine/gi, '')
        .trim() || 'beautiful landscape';

      let englishPrompt = cleanPrompt;
      try {
        const transRes = await fetch(
          `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(cleanPrompt)}`
        );
        const transData = await transRes.json();
        if (transData?.[0]?.[0]?.[0]) englishPrompt = transData[0][0][0];
      } catch (e) {}

      let prefix = 'Вот твоя картинка:';
      if (/draw|generate/i.test(message)) prefix = 'Here is your image:';
      else if (/desenează|generează/i.test(message)) prefix = 'Iată imaginea ta:';

      const fallbackUrl =
        `https://image.pollinations.ai/prompt/${encodeURIComponent(englishPrompt)}?width=1024&height=1024&nologo=true`;
      return res.json({ answer: `${prefix}\n\n![Картинка](${fallbackUrl})` });
    }

    const modelMap = {
      'gemini-3.5-flash-lite': 'gpt-5.4-mini',
      'gemini-4-hydrogen': 'gpt-5.6',
      'gemini-4-carbon': 'gpt-6.1-sol',
      'gemini-3-flash': 'gpt-6',
      'gemini-3.1-flash-lite': 'codex-mini-latest'
    };

    const modelName = modelMap[modelString] || 'gpt-6.1-sol';

    const currentParts = [{ text: message || 'Проанализируй это.' }];

    if (images && images.length > 0) {
      for (const img of images) {
        currentParts.push({ inlineData: { mimeType: 'image/jpeg', data: img } });
      }
    }

    if (files && files.length > 0) {
      for (const f of files) {
        try {
          const pdfData = await pdf(Buffer.from(f.data, 'base64'));
          currentParts.push({
            text: `\n[Содержимое файла ${f.name}]:\n${pdfData.text}`
          });
        } catch (e) {}
      }
    }

    const finalAnswer = await callAI(apiKey, modelName, history, currentParts, systemPrompt);
    res.json({ answer: finalAnswer });
  } catch (error) {
    console.error(error);
    res.json({ answer: 'Ошибка сервера: ' + error.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server ${SERVER_VERSION} on ${PORT}`));
