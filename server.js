const path = require("path");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const MIN_PLAYERS = 3;
const MAX_PLAYERS = 4;
const QUESTION_SECONDS = 30;

app.use(express.static(__dirname));
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

const rooms = new Map();

function makeCode() {
  let code = "";
  do {
    code = String(Math.floor(1000 + Math.random() * 9000));
  } while (rooms.has(code));
  return code;
}

function clearTimer(room) {
  if (room.timerInterval) {
    clearInterval(room.timerInterval);
    room.timerInterval = null;
  }
}

function startTimer(room, seconds = QUESTION_SECONDS) {
  clearTimer(room);
  room.timeLeft = seconds;
  io.to(room.code).emit("timer:tick", { timeLeft: room.timeLeft });

  room.timerInterval = setInterval(() => {
    room.timeLeft -= 1;
    io.to(room.code).emit("timer:tick", { timeLeft: Math.max(0, room.timeLeft) });
    if (room.timeLeft <= 0) {
      clearTimer(room);
      io.to(room.code).emit("timer:end");
    }
  }, 1000);
}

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
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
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

function sendCurrentQuestionToHost(room) {
  const qList = room.questionQueue || [];
  const current = qList[room.currentQuestionIndex] || null;
  io.to(room.hostId).emit("host:questionData", current);
}

function publicRoomState(room) {
  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    timeLeft: room.timeLeft,
    buzzerWinnerId: room.buzzerWinnerId,
    finalistIds: room.finalistIds,
    round1WinnerId: room.round1WinnerId,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      topic: p.topic,
      score: p.score,
      eliminated: p.eliminated
    }))
  };
}

io.on("connection", (socket) => {
  socket.on("host:createRoom", () => {
    const code = makeCode();
    const room = {
      code,
      hostId: socket.id,
      phase: "lobby",
      round: 0,
      players: [],
      questionsByPlayer: {},
      questionQueue: [],
      currentQuestionIndex: 0,
      round1WinnerId: null,
      finalistIds: [],
      buzzerWinnerId: null,
      timeLeft: QUESTION_SECONDS,
      timerInterval: null
    };
    rooms.set(code, room);
    socket.join(code);
    socket.emit("room:created", publicRoomState(room));
  });

  socket.on("player:join", ({ code, name, topic }) => {
    const room = rooms.get(String(code || "").trim());
    if (!room) return socket.emit("room:error", "ოთახი ვერ მოიძებნა.");
    if (room.phase !== "lobby") return socket.emit("room:error", "შოუ უკვე დაწყებულია.");
    if (room.players.length >= MAX_PLAYERS) {
      return socket.emit("room:error", "ოთახი სავსეა: 4-ზე მეტი კაცი ვერ ითამაშებს.");
    }

    const player = {
      id: socket.id,
      name: String(name || "მოთამაშე").trim().slice(0, 24),
      topic: String(topic || "ზოგადი").trim().slice(0, 40),
      score: 0,
      eliminated: false
    };
    room.players.push(player);
    socket.join(room.code);
    io.to(room.code).emit("room:update", publicRoomState(room));
  });

  socket.on("host:startShow", async ({ code }) => {
    const room = rooms.get(code);
    if (!room || socket.id !== room.hostId) return;
    if (room.players.length < MIN_PLAYERS) {
      return socket.emit("room:error", "დასაწყებად საჭიროა მინიმუმ 3 მოთამაშე.");
    }

    room.phase = "generating";
    io.to(room.code).emit("room:update", publicRoomState(room));

    for (const p of room.players) {
      room.questionsByPlayer[p.id] = await generateTopicQuestions(p.topic, 5);
    }

    room.questionQueue = [];
    const maxQuestions = Math.max(
      0,
      ...room.players.map((p) => (room.questionsByPlayer[p.id] || []).length)
    );
    for (let qIdx = 0; qIdx < maxQuestions; qIdx++) {
      for (const p of room.players) {
        const q = (room.questionsByPlayer[p.id] || [])[qIdx];
        if (q) {
          room.questionQueue.push({
            playerName: p.name,
            topic: p.topic,
            question: q.question,
            answer: q.answer
          });
        }
      }
    }

    room.currentQuestionIndex = 0;
    room.phase = "playing";
    room.round = 1;
    clearTimer(room);
    room.timeLeft = QUESTION_SECONDS;
    room.buzzerWinnerId = null;

    io.to(room.code).emit("timer:tick", { timeLeft: room.timeLeft });
    io.to(room.code).emit("room:update", publicRoomState(room));
    sendCurrentQuestionToHost(room);
  });

  socket.on("host:startTimer", ({ code }) => {
    const room = rooms.get(code);
    if (!room || socket.id !== room.hostId) return;
    room.buzzerWinnerId = null;
    startTimer(room, QUESTION_SECONDS);
    io.to(room.code).emit("room:update", publicRoomState(room));
  });

  socket.on("buzzer:press", ({ code }) => {
    const room = rooms.get(code);
    if (!room || room.buzzerWinnerId || !room.timerInterval) return;
    const player = room.players.find((p) => p.id === socket.id);
    if (!player || player.eliminated) return;

    room.buzzerWinnerId = player.id;
    io.to(room.code).emit("buzzer:locked", {
      winnerId: player.id,
      winnerName: player.name
    });
  });

  socket.on("host:adjustScore", ({ code, playerId, delta }) => {
    const room = rooms.get(code);
    if (!room || socket.id !== room.hostId) return;
    const player = room.players.find((p) => p.id === playerId);
    if (!player) return;

    player.score += Number(delta) || 0;
    room.buzzerWinnerId = null;
    io.to(room.code).emit("room:update", publicRoomState(room));
  });

  socket.on("host:nextQuestion", ({ code }) => {
    const room = rooms.get(code);
    if (!room || socket.id !== room.hostId) return;
    room.buzzerWinnerId = null;
    room.currentQuestionIndex = (room.currentQuestionIndex || 0) + 1;
    clearTimer(room);
    room.timeLeft = QUESTION_SECONDS;

    io.to(room.code).emit("timer:tick", { timeLeft: room.timeLeft });
    io.to(room.code).emit("room:update", publicRoomState(room));
    sendCurrentQuestionToHost(room);
  });

  socket.on("disconnect", () => {
    for (const [code, room] of rooms.entries()) {
      if (room.hostId === socket.id) {
        clearTimer(room);
        rooms.delete(code);
        io.to(code).emit("room:closed");
      } else {
        const before = room.players.length;
        room.players = room.players.filter((p) => p.id !== socket.id);
        if (room.players.length !== before) {
          io.to(code).emit("room:update", publicRoomState(room));
        }
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`Trivia server running on http://localhost:${PORT}`);
});
