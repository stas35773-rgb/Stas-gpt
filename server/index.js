const express = require('express');
const cors = require('cors');
const pdf = require('pdf-parse');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

async function callOpenRouter(apiKey, model, history, currentParts, systemPrompt) {
  const url = "https://openrouter.ai/api/v1/chat/completions";
  
  const messages = [
    { 
      role: "system", 
      content: systemPrompt || "Ты Stas GPT. Отвечай на том языке, на котором к тебе обращается пользователь. Если вопрос на румынском — отвечай ТОЛЬКО на румынском. Не используй итальянский или другие языки. Используй Markdown для кода." 
    },
    ...history
  ];

  const textPart = currentParts.find(p => p.text)?.text || "Проанализируй";
  const images = currentParts.filter(p => p.inlineData);

  if (images.length > 0) {
    messages.push({
      role: "user",
      content: [
        { type: "text", text: textPart },
        ...images.map(img => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${img.inlineData.data}` } }))
      ]
    });
  } else {
    messages.push({ role: "user", content: textPart });
  }

  const body = {
    model: model,
    messages: messages,
    max_tokens: 2000,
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
  if (data.error) throw new Error(data.error.message);
  return data.choices[0].message.content;
}

app.post('/api/chat', async (req, res) => {
  try {
    const { message, images, modelString, history, systemPrompt, files } = req.body;
    const apiKey = process.env.OPENROUTER_API_KEY;

    // 1. ГЕНЕРАЦИЯ КАРТИНКИ (Pollinations)
    const isImageRequest = /нарисуй|сгенерируй картинку|draw|generate image|desenează|generează imagine/i.test(message);
    
    if (isImageRequest) {
      let cleanPrompt = message.replace(/нарисуй|сгенерируй|картинку|draw|generate|image|desenează|generează|imagine/gi, '').trim();
      if (!cleanPrompt) cleanPrompt = "beautiful landscape";

      let englishPrompt = cleanPrompt;
      try {
        const transRes = await fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(cleanPrompt)}`);
        const transData = await transRes.json();
        if (transData?.[0]?.[0]?.[0]) englishPrompt = transData[0][0][0];
      } catch (e) { console.log("Ошибка перевода"); }

      let prefix = "Вот твоя картинка:";
      if (/draw|generate/i.test(message)) prefix = "Here is your image:";
      else if (/desenează|generează/i.test(message)) prefix = "Iată imaginea ta:";

      const fallbackUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(englishPrompt)}?width=1024&height=1024&nologo=true`;
      return res.json({ answer: `${prefix}\n\n![Картинка](${fallbackUrl})` });
    }

    // 2. ВЫБОР БЕСПЛАТНОЙ МОДЕЛИ (Заменяем капризные Liquid и Flint на надежную Gemma)
    let modelName = "google/gemma-4-26b-a4b-it:free"; // По умолчанию самая умная из бесплатных
    
    if (modelString === 'gemini-3.5-flash-lite' || modelString === 'gemini-3.1-flash-lite') {
      modelName = "google/gemma-4-26b-a4b-it:free"; // Для Flash тоже используем Gemma, она быстрая
    } else if (modelString === 'gemini-4-hydrogen' || modelString === 'gemini-4-carbon') {
      modelName = "nvidia/nemotron-3-ultra-550b-a55b:free"; // Для Pro/Smart - мощная Nvidia
    } else if (modelString === 'gemini-3-flash') {
      modelName = "nvidia/nemotron-3-ultra-550b-a55b:free"; // Для Expert - тоже Nvidia
    }

    let formattedHistory = [];
    if (history && history.length > 0) {
      formattedHistory = history.slice(-10).map(msg => ({
        role: msg.user ? "user" : "assistant",
        content: msg.text
      }));
    }

    let currentParts = [{ text: message || "Проанализируй это." }];
    if (images && images.length > 0) {
      images.forEach(img => currentParts.push({ inlineData: { mimeType: "image/jpeg", data: img } }));
    }
    if (files && files.length > 0) {
      for (let f of files) {
        try {
          const pdfData = await pdf(Buffer.from(f.data, 'base64'));
          currentParts.push({ text: `\n[Содержимое файла ${f.name}]:\n${pdfData.text}` });
        } catch(e) { console.log("Ошибка чтения файла", e); }
      }
    }

    const finalAnswer = await callOpenRouter(apiKey, modelName, formattedHistory, currentParts, systemPrompt);
    res.json({ answer: finalAnswer });

  } catch (error) {
    console.error(error);
    res.json({ answer: "Ошибка сервера: " + error.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server on ${PORT}`));
