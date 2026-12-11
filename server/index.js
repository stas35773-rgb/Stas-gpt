const express = require('express');
const cors = require('cors');
const pdf = require('pdf-parse');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// Функция для запроса к xingchiapi.com
async function callAI(apiKey, model, history, currentParts, systemPrompt) {
  const url = "https://xingchiapi.com/v1/chat/completions"; // Используем стандартный эндпоинт chat, а не responses
  
  const messages = [
    { role: "system", content: systemPrompt || "Ты Stas GPT. Отвечай на языке пользователя. Используй Markdown для кода и списков." },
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
    const apiKey = process.env.XINGCHI_API_KEY;

    // 1. ГЕНЕРАЦИЯ КАРТИНКИ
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

    // 2. ВЫБОР МОДЕЛИ
    // Если gpt-6.1-sol не работает, попробуем gpt-4o
    let modelName = 'gpt-6.1-sol'; 
    if (modelString === 'gemini-4-hydrogen' || modelString === 'gemini-4-carbon' || modelString === 'gemini-3-flash') {
      modelName = 'gpt-4o'; // Для Pro/Expert используем классическую умную модель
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

    const finalAnswer = await callAI(apiKey, modelName, formattedHistory, currentParts, systemPrompt);
    res.json({ answer: finalAnswer });

  } catch (error) {
    console.error(error);
    res.json({ answer: "Ошибка сервера: " + error.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server on ${PORT}`));
