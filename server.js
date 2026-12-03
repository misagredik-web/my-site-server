const http = require('node:http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
app.get('/', (_req, res) => res.json({ ok: true, service: 'drawing-game-server' }));
app.get('/health', (_req, res) => res.json({ ok: true }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: process.env.CLIENT_ORIGIN || '*',
    methods: ['GET', 'POST']
  },
  pingInterval: 25000,
  pingTimeout: 20000
});

const rooms = new Map();
const MAX_PLAYERS = 8;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeCode() {
  let code;
  do {
    code = Array.from({ length: 5 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}
function cleanName(value) {
  return String(value || '').replace(/[<>]/g, '').trim().slice(0, 16) || 'Игрок';
}
function publicRoom(room) {
  return {
    code: room.code,
    phase: room.phase,
    players: [...room.players.values()].map(p => ({ id: p.id, name: p.name, score: p.score, avatar: p.avatar })),
    settings: room.settings,
    round: room.round,
    rounds: room.settings.rounds,
    drawerId: room.drawerId,
    wordLength: room.phase === 'drawing' && room.drawerId ? (room.word || '').length : 0,
    timeLeft: room.timeLeft
  };
}
function emitState(room) { io.to(room.code).emit('room:state', publicRoom(room)); }
function stopTimer(room) { if (room.timer) clearInterval(room.timer); room.timer = null; }
function closeRound(room) {
  stopTimer(room);
  room.phase = 'reveal';
  io.to(room.code).emit('round:ended', { word: room.word || '', reason: 'time' });
  emitState(room);
  room.timer = setTimeout(() => nextTurn(room), 3500);
}
function nextTurn(room) {
  stopTimer(room);
  if (!rooms.has(room.code) || room.players.size < 2) return;
  room.turnIndex++;
  if (room.turnIndex >= room.order.length) {
    room.turnIndex = 0;
    room.round++;
  }
  if (room.round > room.settings.rounds) {
    room.phase = 'finished';
    room.drawerId = null;
    io.to(room.code).emit('game:finished', publicRoom(room));
    emitState(room);
    return;
  }
  beginTurn(room);
}
function beginTurn(room) {
  stopTimer(room);
  room.order = room.order.filter(id => room.players.has(id));
  if (!room.order.length || room.players.size < 2) {
    room.phase = 'lobby'; room.drawerId = null; emitState(room); return;
  }
  room.turnIndex %= room.order.length;
  room.drawerId = room.order[room.turnIndex];
  room.phase = 'choosing'; room.word = ''; room.timeLeft = room.settings.drawTime;
  room.correct = new Set();
  io.to(room.code).emit('round:choose', { drawerId: room.drawerId, round: room.round, rounds: room.settings.rounds });
  emitState(room);
}
function startDrawing(room, socket, word) {
  if (socket.id !== room.drawerId || room.phase !== 'choosing') return;
  const cleanWord = String(word || '').trim().slice(0, 32).toLocaleUpperCase('ru');
  if (!cleanWord || !/^[А-ЯЁA-Z -]+$/u.test(cleanWord)) return socket.emit('game:error', 'Некорректное слово.');
  room.word = cleanWord;
  room.phase = 'drawing';
  room.timeLeft = room.settings.drawTime;
  room.startedAt = Date.now();
  socket.emit('word:private', { word: room.word });
  io.to(room.code).emit('round:started', { drawerId: room.drawerId, wordLength: room.word.length, timeLeft: room.timeLeft });
  emitState(room);
  room.timer = setInterval(() => {
    room.timeLeft = Math.max(0, room.settings.drawTime - Math.floor((Date.now() - room.startedAt) / 1000));
    io.to(room.code).emit('round:timer', room.timeLeft);
    if (room.timeLeft <= 0) closeRound(room);
  }, 1000);
}
function removePlayer(socket) {
  const code = socket.data.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  if (!room) return;
  room.players.delete(socket.id);
  socket.leave(code);
  socket.data.roomCode = null;
  if (!room.players.size) {
    stopTimer(room);
    rooms.delete(code);
    return;
  }
  if (room.drawerId === socket.id && (room.phase === 'drawing' || room.phase === 'choosing')) {
    io.to(code).emit('chat:system', `${socket.data.name || 'Рисующий'} покинул игру.`);
    room.turnIndex--;
    nextTurn(room);
  } else {
    room.order = room.order.filter(id => id !== socket.id);
    if (room.turnIndex >= room.order.length) room.turnIndex = 0;
    emitState(room);
  }
  io.to(code).emit('chat:system', `${socket.data.name || 'Игрок'} вышел из комнаты.`);
}

io.on('connection', socket => {
  socket.on('room:create', ({ name, settings } = {}, ack = () => {}) => {
    if (socket.data.roomCode) return ack({ ok: false, error: 'Сначала выйдите из текущей комнаты.' });
    const code = makeCode();
    const room = {
      code, hostId: socket.id, players: new Map(), order: [], turnIndex: 0,
      phase: 'lobby', round: 0, drawerId: null, word: '', timeLeft: 0,
      timer: null, correct: new Set(), canvas: [],
      settings: { drawTime: [45, 60, 80].includes(Number(settings?.drawTime)) ? Number(settings.drawTime) : 60,
        rounds: [1, 2, 3].includes(Number(settings?.rounds)) ? Number(settings.rounds) : 2 }
    };
    room.players.set(socket.id, { id: socket.id, name: cleanName(name), score: 0, avatar: '🎨' });
    rooms.set(code, room);
    socket.data.roomCode = code; socket.data.name = cleanName(name); socket.join(code);
    ack({ ok: true, room: publicRoom(room) });
    emitState(room);
  });

  socket.on('room:join', ({ code, name } = {}, ack = () => {}) => {
    const room = rooms.get(String(code || '').trim().toUpperCase());
    if (!room) return ack({ ok: false, error: 'Комната не найдена.' });
    if (room.phase !== 'lobby') return ack({ ok: false, error: 'Игра уже началась.' });
    if (room.players.size >= MAX_PLAYERS) return ack({ ok: false, error: 'Комната заполнена.' });
    if (socket.data.roomCode) return ack({ ok: false, error: 'Вы уже в другой комнате.' });
    const playerName = cleanName(name);
    if ([...room.players.values()].some(p => p.name.toLocaleLowerCase('ru') === playerName.toLocaleLowerCase('ru')))
      return ack({ ok: false, error: 'Это имя уже занято.' });
    const avatars = ['🐸','🦊','🐼','🐙','🐱','🦄','🐻'];
    room.players.set(socket.id, { id: socket.id, name: playerName, score: 0, avatar: avatars[room.players.size % avatars.length] });
    socket.data.roomCode = room.code; socket.data.name = playerName; socket.join(room.code);
    ack({ ok: true, room: publicRoom(room) });
    io.to(room.code).emit('chat:system', `${playerName} присоединился.`);
    emitState(room);
  });

  socket.on('game:start', (_payload, ack = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return ack({ ok: false, error: 'Вы не в комнате.' });
    if (socket.id !== room.hostId) return ack({ ok: false, error: 'Начать игру может создатель комнаты.' });
    if (room.phase !== 'lobby' || room.players.size < 2) return ack({ ok: false, error: 'Нужно минимум два игрока в лобби.' });
    room.order = [...room.players.keys()]; room.turnIndex = 0; room.round = 1;
    for (const p of room.players.values()) p.score = 0;
    ack({ ok: true }); beginTurn(room);
  });

  socket.on('word:choose', ({ word } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (room) startDrawing(room, socket, word);
  });

  socket.on('draw:stroke', payload => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== 'drawing' || room.drawerId !== socket.id) return;
    if (!payload || !Array.isArray(payload.points) || payload.points.length > 120 || room.canvas.length > 800) return;
    const color = /^#[0-9a-f]{6}$/i.test(payload.color) ? payload.color : '#252525';
    const size = Math.max(1, Math.min(40, Number(payload.size) || 5));
    const points = payload.points.slice(0, 120).map(p => ({ x: Math.max(0, Math.min(1, Number(p.x))), y: Math.max(0, Math.min(1, Number(p.y))) })).filter(p => Number.isFinite(p.x) && Number.isFinite(p.y));
    if (!points.length) return;
    const stroke = { color, size, points };
    room.canvas.push(stroke);
    socket.to(room.code).emit('draw:stroke', stroke);
  });
  socket.on('draw:clear', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== 'drawing' || room.drawerId !== socket.id) return;
    room.canvas = []; io.to(room.code).emit('draw:clear');
  });
  socket.on('chat:message', ({ text } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || typeof text !== 'string') return;
    const message = text.trim().slice(0, 120);
    if (!message) return;
    if (room.phase === 'drawing' && socket.id !== room.drawerId && message.toLocaleUpperCase('ru') === room.word) {
      if (room.correct.has(socket.id)) return;
      room.correct.add(socket.id);
      const p = room.players.get(socket.id);
      if (p) p.score += Math.max(10, Math.floor(room.timeLeft * 2));
      io.to(room.code).emit('chat:correct', { name: socket.data.name });
      emitState(room);
      if (room.correct.size >= room.players.size - 1) closeRound(room);
      return;
    }
    io.to(room.code).emit('chat:message', { name: socket.data.name || 'Игрок', text: message });
  });
  socket.on('game:back', (_payload, ack = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return ack({ ok: false, error: 'Комната не найдена.' });
    if (socket.id !== room.hostId) return ack({ ok: false, error: 'Действие доступно создателю.' });
    stopTimer(room); room.phase = 'lobby'; room.round = 0; room.drawerId = null; room.word = ''; room.canvas = [];
    room.players.forEach(p => p.score = 0); ack({ ok: true }); emitState(room);
  });
  socket.on('disconnect', () => removePlayer(socket));
});

const port = Number(process.env.PORT) || 3000;

server.listen(port, '0.0.0.0', () => console.log(`Game server listening on ${port}`));
