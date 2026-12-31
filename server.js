function fallbackQuestions(topic, count, reason = "სატესტო") {
  return Array.from({ length: count }, (_, i) => ({
    question: `[${topic}] ${reason} კითხვა #${i + 1}`,
    answer: `სატესტო სწორი პასუხი #${i + 1}`
  }));
}

async function generateTopicQuestions(topic, count = 5) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return fallbackQuestions(topic, count, "ჩასვი GEMINI_API_KEY");
  }

  const prompt = `შექმენი ${count} ქართული ვიქტორინის კითხვა თემაზე "${topic}" სავარაუდო პასუხების გარეშე. დააბრუნე მხოლოდ JSON მასივი ფორმატით: [{"question":"...","answer":"მოკლე ზუსტი სწორი პასუხი"}]`;

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: "application/json"
          }
        })
      }
    );

    if (!res.ok) {
      const errText = await res.text();
      console.error("Gemini HTTP error:", res.status, errText);
      return fallbackQuestions(topic, count, "Fallback");
    }

    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const cleaned = rawText.replace(/```json|```/gi, "").trim();

    if (!cleaned) {
      console.error("Gemini returned empty text:", JSON.stringify(data));
      return fallbackQuestions(topic, count, "Fallback");
    }

    const parsed = JSON.parse(cleaned);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return fallbackQuestions(topic, count, "Fallback");
    }

    return parsed.slice(0, count).map((item, i) => ({
      question: String(item?.question || `[${topic}] კითხვა #${i + 1}`),
      answer: String(item?.answer || "პასუხი არ არის მითითებული")
    }));
  } catch (err) {
    console.error("generateTopicQuestions error:", err);
    return fallbackQuestions(topic, count, "Fallback");
  }
}
