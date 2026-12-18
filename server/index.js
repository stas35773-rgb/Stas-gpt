const express = require('express');
const cors = require('cors');
const pdf = require('pdf-parse');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

const BASE_URL = 'https://api.xingchiapi.com/v1';

async function callAI(apiKey, model, history, currentParts, systemPrompt) {
  const url = `${BASE_URL}/responses`;

  const defaultSystem =
    "Ты Stas GPT. Отвечай на языке пользователя. Если вопрос на румынском — отвечай ТОЛЬКО на румынском. Не используй итальянский или другие языки. Используй Markdown для кода и списков. ВАЖНО: Если пишешь код, ставь перенос строки после открывающих ``` и перед закрывающими.";

  const input = [];

  // История диалога
  if (history && history.length > 0) {
    for (const msg of history.slice(-10)) {
      input.push({
        role: msg.user ? "user" : "assistant",
        content: msg.text || ""
      });
    }
  }

  // Текущее сообщение + текст из PDF/файлов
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
    max_output_tokens: 8000
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify(body)
  });

  const data = await response.json();

  if (data.error) {
    throw new Error("API Error: " + (data.error.message || JSON.stringify(data.error)));
  }

  // Парсинг ответа Responses API
  let answer = "";

  if (typeof data.output_text === 'string' && data.output_text.trim()) {
    answer = data.output_text;
  } else if (Array.isArray(data.output)) {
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
  } else if (data.choices && data.choices[0]?.message?.content) {
    // На случай, если прокси вернёт старый формат
    answer = data.choices[0].message.content;
  }

  if (!answer) {
    throw new Error("Empty response: " + JSON.stringify(data));
  }

  return answer;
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
