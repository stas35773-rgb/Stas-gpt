const express = require('express');
const cors = require('cors');
const pdf = require('pdf-parse');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

const BASE_URL = 'https://api.xingchiapi.com/v1';
// Версию можно поднять, если провайдер снова попросит "обновить клиент"
const CODEX_VERSION = process.env.CODEX_VERSION || '0.60.0';

function extractResponsesText(data) {
  let answer = '';

  if (typeof data.output_text === 'string' && data.output_text.trim()) {
    return data.output_text;
  }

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

async function callAI(apiKey, model, history, currentParts, systemPrompt) {
  const url = `${BASE_URL}/responses`;

  const defaultSystem =
    "Ты Stas GPT. Отвечай на языке пользователя. Если вопрос на румынском — отвечай ТОЛЬКО на румынском. Не используй итальянский или другие языки. Используй Markdown для кода и списков. ВАЖНО: Если пишешь код, ставь перенос строки после открывающих ``` и перед закрывающими.";

  const input = [];

  if (history && history.length > 0) {
    for (const msg of history.slice(-10)) {
      input.push({
        role: msg.user ? "user" : "assistant",
        content: msg.text || ""
      });
    }
  }

  const primaryText = currentParts.find(p => p.text)?.text || "Проанализируй";
  const extraTexts = currentParts
    .filter(p => p.text && p.text !== primaryText)
    .map(p => p.text)
    .join("\n");

  const fullText = extraTexts ? `${primaryText}\n${extraTexts}` : primaryText;
  const images = currentParts.filter(p => p.inlineData);

  if (images.length > 0) {
    input.push({
      role: "user",
      content: [
        { type: "input_text", text: fullText },
        ...images.map(img => ({
          type: "input_image",
          image_url: `data:image/jpeg;base64,${img.inlineData.data}`
        }))
      ]
    });
  } else {
    input.push({
      role: "user",
      content: fullText
    });
  }

  const body = {
    model: model,
    instructions: systemPrompt || defaultSystem,
    input: input,
    tools: [],
    tool_choice: "auto",
    parallel_tool_calls: false,
    reasoning: { effort: "medium", summary: "auto" },
    store: false,
    stream: true,
    include: ["reasoning.encrypted_content"],
    prompt_cache_key: crypto.randomUUID()
  };

  const sessionId = crypto.randomUUID();

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
      'Accept': 'text/event-stream',
      'User-Agent': `codex_cli_rs/${CODEX_VERSION} (Linux; x86_64)`,
      'originator': 'codex_cli_rs',
      'version': CODEX_VERSION,
      'x-openai-actor-authorization': 'local-image-extension',
      'session_id': sessionId
    },
    body: JSON.stringify(body)
  });

  const rawText = await response.text();
  const contentType = response.headers.get('content-type') || '';

  // Обычный JSON-ответ (не SSE)
  if (
    !contentType.includes('text/event-stream') &&
    !rawText.trim().startsWith('event:') &&
    !rawText.trim().startsWith('data:')
  ) {
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (e) {
      throw new Error("Invalid JSON response: " + rawText.slice(0, 500));
    }

    if (data.error) {
      throw new Error("API Error: " + (data.error.message || JSON.stringify(data.error)));
    }

    const answer = extractResponsesText(data);
    if (!answer) throw new Error("Empty response: " + rawText.slice(0, 500));
    return answer;
  }

  // Парсинг SSE
  let answer = '';
  let completedText = '';
  let streamError = null;

  const lines = rawText.split(/\r?\n/);
  for (const line of lines) {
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
      answer += payload.delta;
    } else if (payload.type === 'response.completed' && payload.response) {
      completedText = extractResponsesText(payload.response) || completedText;
    } else if (payload.type === 'response.output_item.done' && payload.item) {
      const t = extractResponsesText({ output: [payload.item] });
      if (t) completedText = t;
    }
  }

  if (streamError) {
    throw new Error("API Error: " + streamError);
  }

  const finalAnswer = (answer.trim() || completedText.trim());
  if (!finalAnswer) {
    throw new Error("Empty SSE response: " + rawText.slice(0, 500));
  }

  return finalAnswer;
}

app.post('/api/chat', async (req, res) => {
  try {
    const { message, images, modelString, history, systemPrompt, files } = req.body;
    const apiKey = process.env.XINGCHI_API_KEY;

    // Генерация картинки через Pollinations.ai
    const isImageRequest = /нарисуй|сгенерируй картинку|draw|generate image|desenează|generează imagine/i.test(message || "");
    if (isImageRequest) {
      let cleanPrompt = (message || "")
        .replace(/нарисуй|сгенерируй|картинку|draw|generate|image|desenează|generează|imagine/gi, '')
        .trim() || "beautiful landscape";

      let englishPrompt = cleanPrompt;
      try {
        const transRes = await fetch(
          `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(cleanPrompt)}`
        );
        const transData = await transRes.json();
        if (transData?.[0]?.[0]?.[0]) englishPrompt = transData[0][0][0];
      } catch (e) {}

      let prefix = "Вот твоя картинка:";
      if (/draw|generate/i.test(message)) prefix = "Here is your image:";
      else if (/desenează|generează/i.test(message)) prefix = "Iată imaginea ta:";

      const fallbackUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(englishPrompt)}?width=1024&height=1024&nologo=true`;
      return res.json({ answer: `${prefix}\n\n![Картинка](${fallbackUrl})` });
    }

    // Маппинг моделей приложения на модели xingchiapi
    const modelMap = {
      'gemini-3.5-flash-lite': 'gpt-5.4-mini',
      'gemini-4-hydrogen':     'gpt-5.6',
      'gemini-4-carbon':       'gpt-6.1-sol',
      'gemini-3-flash':        'gpt-6',
      'gemini-3.1-flash-lite': 'codex-mini-latest',
    };
    let modelName = modelMap[modelString] || 'gpt-6.1-sol';

    let currentParts = [{ text: message || "Проанализируй это." }];

    if (images && images.length > 0) {
      images.forEach(img => currentParts.push({
        inlineData: { mimeType: "image/jpeg", data: img }
      }));
    }

    if (files && files.length > 0) {
      for (let f of files) {
        try {
          const pdfData = await pdf(Buffer.from(f.data, 'base64'));
          currentParts.push({ text: `\n[Содержимое файла ${f.name}]:\n${pdfData.text}` });
        } catch (e) {}
      }
    }

    const finalAnswer = await callAI(apiKey, modelName, history, currentParts, systemPrompt);
    res.json({ answer: finalAnswer });

  } catch (error) {
    console.error(error);
    res.json({ answer: "Ошибка сервера: " + error.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server on ${PORT}`));
