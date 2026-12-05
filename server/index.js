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
      parts: [{ 
        text: systemPrompt || "Ты Stas GPT. Отвечай на языке пользователя. Используй Markdown для списков и жирного текста. ВАЖНО: Если ты пишешь код, ОБЯЗАТЕЛЬНО ставь перенос строки после открывающих кавычек (```) и перед закрывающими. Не пиши код в одну строку с текстом." 
      }]
    }
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  const data = await response.json();
  if (data.error) throw new Error(data.error.message);
  
  const parts = data.candidates[0].content.parts;
  const fullText = parts.map(part => part.text || '').join('');
  return fullText;
} // <--- ВОТ ЭТА СКОБКА БЫЛА ПРОПУЩЕНА!

app.post('/api/chat', async (req, res) => {
  try {
    const { message, images, modelString, history, systemPrompt, files } = req.body;
    const apiKey = process.env.GEMINI_API_KEY;

    // 1. ПРОВЕРКА НА ГЕНЕРАЦИЮ КАРТИНКИ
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

    // 2. УМНЫЙ ТЕКСТОВЫЙ ЗАПРОС С ПОДСТРАХОВКОЙ
    const requestedModel = modelString || 'gemini-3.5-flash-lite';
    const modelsToTry = [requestedModel];

    if (!modelsToTry.includes('gemini-3.5-flash-lite')) modelsToTry.push('gemini-3.5-flash-lite');
    if (!modelsToTry.includes('gemini-3.1-flash-lite')) modelsToTry.push('gemini-3.1-flash-lite');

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

    let finalAnswer = null;
    let lastErrorMsg = "";

    for (let currentModel of modelsToTry) {
      try {
        console.log(`Пробуем модель: ${currentModel}...`);
        finalAnswer = await callGemini(apiKey, currentModel, formattedHistory, currentParts, systemPrompt);
        console.log(`Модель ${currentModel} ответила успешно!`);
        break;
      } catch (err) {
        lastErrorMsg = err.message;
        console.log(`Модель ${currentModel} не сработала: ${err.message}. Пробуем следующую...`);
        await new Promise(r => setTimeout(r, 1000)); 
      }
    }

    if (finalAnswer) {
      res.json({ answer: finalAnswer });
    } else {
      res.json({ answer: "Ошибка: Все модели сейчас перегружены. Попробуйте еще раз через минуту. (Детали: " + lastErrorMsg + ")" });
    }

  } catch (error) {
    console.error(error);
    res.json({ answer: "Ошибка сервера: " + error.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server on ${PORT}`));
