const SEARCH_RE = /(сегодня|сейчас|актуальн|последн|новост|погода|курс|цена|стоимост|расписани|результат|кто выиграл|на данный момент|today|now|latest|news|weather|price|current|exchange rate)/i;
const MAX_HISTORY = 8;
const MAX_REPLY = 450;

function clip(value, max) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
}

function makeReply(text, sessionState) {
  return {
    version: "1.0",
    response: {
      text: clip(text, MAX_REPLY) || "Повторите, пожалуйста.",
      end_session: false
    },
    session_state: sessionState || {}
  };
}

async function serperSearch(query) {
  if (!process.env.SERPER_API_KEY) return "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);

  try {
    const response = await fetch("https://google.serper.dev/search", {
      method: "POST",
      headers: {
        "X-API-KEY": process.env.SERPER_API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ q: query, num: 5, gl: "ru", hl: "ru" }),
      signal: controller.signal
    });

    if (!response.ok) return "";
    const data = await response.json();
    const results = (data.organic || []).slice(0, 5).map((item, index) =>
      `${index + 1}. ${clip(item.title, 140)} — ${clip(item.snippet, 280)}${item.link ? ` (${item.link})` : ""}`
    );

    if (data.answerBox?.answer) {
      results.unshift(`Краткий ответ: ${clip(data.answerBox.answer, 280)}`);
    }
    return results.join("\n");
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

async function askGemini(history, userText, searchContext) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is not configured");

  const contents = history.map(item => ({
    role: item.role === "assistant" ? "model" : "user",
    parts: [{ text: item.text }]
  }));

  const prompt = [
    "Ты голосовой ассистент навыка Яндекс Алисы. Отвечай на русском, естественно, кратко и по существу.",
    "Обычно 1–3 коротких предложения, максимум 450 символов. Не используй Markdown, таблицы и длинные списки.",
    "Учитывай историю диалога. Если вопрос неоднозначен — задай один короткий уточняющий вопрос.",
    searchContext
      ? `Актуальные результаты веб-поиска. Используй их как источники фактов, не выдумывай данные:\n${searchContext}`
      : "",
    `Сообщение пользователя: ${userText}`
  ].filter(Boolean).join("\n\n");

  contents.push({ role: "user", parts: [{ text: prompt }] });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents,
          generationConfig: { temperature: 0.6, maxOutputTokens: 220, thinkingConfig: { thinkingBudget: 0 } }
        }),
        signal: controller.signal
      }
    );

    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error?.message || "Gemini request failed");
    }

    const answer = data.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("")
      .trim();

    if (!answer) throw new Error("Gemini returned an empty answer");
    return clip(answer, MAX_REPLY);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "alice-gemini-webhook",
      endpoint: "/api/alice"
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const sessionState = body.state?.session || {};
  const userText = clip(body.request?.command, 2000);

  if (!userText) {
    return res.status(200).json(makeReply("Привет! Чем могу помочь?", sessionState));
  }

  try {
    const history = Array.isArray(sessionState.history)
      ? sessionState.history
          .filter(item =>
            item &&
            (item.role === "user" || item.role === "assistant") &&
            typeof item.text === "string"
          )
          .slice(-MAX_HISTORY)
      : [];

    const searchContext = SEARCH_RE.test(userText)
      ? await serperSearch(userText)
      : "";

    const answer = await askGemini(history, userText, searchContext);
    const nextHistory = [
      ...history,
      { role: "user", text: userText },
      { role: "assistant", text: answer }
    ].slice(-MAX_HISTORY);

    return res.status(200).json(
      makeReply(answer, { ...sessionState, history: nextHistory })
    );
  } catch (error) {
    console.error("Alice webhook error:", error.message);

    const message = error.message === "GEMINI_API_KEY is not configured"
      ? "Навык пока не настроен. Добавьте ключ Gemini в переменные проекта Vercel."
      : "Извините, сейчас не получилось обработать запрос. Попробуйте ещё раз.";

    return res.status(200).json(makeReply(message, sessionState));
  }
};
