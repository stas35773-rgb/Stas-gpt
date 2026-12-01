const express = require('express');
const cors = require('cors');
const pdf = require('pdf-parse');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

async function callGemini(apiKey, model, history, currentParts, systemPrompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  
  const contents = [...history, { role: "user", parts: currentParts }];
  const body = {
    contents: contents,
    systemInstruction: {
      parts: [{ text: systemPrompt || "Ты Stas GPT. Отвечай на языке пользователя. Используй Markdown. Для математики используй LaTeX ($$...$$)." }]
    }
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  const data = await response.json();
  if (data.error) throw new Error(data.error.message);
  return data.candidates[0].content.parts[0].text;
}

app.post('/api/chat', async (req, res) => {
  try {
    const { message, images, modelString, history, systemPrompt, files } = req.body;
    
    // Проверка на генерацию картинки
    const isImageRequest = /нарисуй|сгенерируй картинку|draw|generate image|desenează|generează imagine/i.test(message);
    
    if (isImageRequest) {
      const cleanPrompt = message.replace(/нарисуй|сгенерируй|картинку|draw|generate|image|desenează|generează|imagine/gi, '').trim();
      const finalPrompt = cleanPrompt || message;
      
      let prefix = "Вот твоя картинка:";
      if (/draw|generate/i.test(message)) prefix = "Here is your image:";
      else if (/desenează|generează/i.test(message)) prefix = "Iată imaginea ta:";

      const imageUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(finalPrompt)}?width=1024&height=1024&nologo=true`;
      return res.json({ answer: `${prefix}\n\n![Картинка](${imageUrl})` });
    }

    // Текстовый запрос
    const modelName = modelString === 'gemini-1.5-pro' ? 'gemini-1.5-pro-latest' : 'gemini-1.5-flash-latest';
    const apiKey = process.env.GEMINI_API_KEY;

    let formattedHistory = [];
    if (history && history.length > 0) {
      formattedHistory = history.slice(-10).map(msg => ({
        role: msg.user ? "user" : "model",
        parts: [{ text: msg.text }]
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

    const answer = await callGemini(apiKey, modelName, formattedHistory, currentParts, systemPrompt);
    res.json({ answer: answer });

  } catch (error) {
    console.error(error);
    res.json({ answer: "Ошибка сервера: " + error.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server on ${PORT}`));
