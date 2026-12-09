const path = require('path');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const HISTORY_LIMIT = 100;
const EMPTY_ROOM_TTL_MS = 30 * 60 * 1000; // пустая комната живёт 30 минут
const EMPTY_ROOM_GRACE_MS = 60 * 1000; // столько ждём вернувшихся, прежде чем ставить паузу

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// no-cache: телефон каждый раз сверяется с сервером и не держит старые файлы
// (особенно приложение с экрана «Домой»)
const noCache = (res) => res.setHeader('Cache-Control', 'no-cache');
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: noCache }));

// Новая комната: /new -> редирект на /r/<id>
app.get('/new', (req, res) => {
  res.redirect(`/r/${crypto.randomBytes(4).toString('hex')}`);
});

app.get('/r/:roomId', (req, res) => {
  noCache(res);
  res.sendFile(path.join(__dirname, 'public', 'room.html'));
});

/**
 * Состояние комнаты.
 * media:    { type: 'youtube' | 'vk' | 'url' | 'file', src, title } | null
 * playing:  идёт ли воспроизведение
 * position: позиция (сек) на момент updatedAt
 */
const rooms = new Map();

function getRoom(id) {
  let room = rooms.get(id);
  if (!room) {
    room = {
      id,
      name: '', // название комнаты (задают участники)
      media: null,
      playing: false,
      position: 0,
      updatedAt: Date.now(),
      users: new Map(), // socket.id -> name
      messages: [],
      nextMsgId: 1,
      cleanupTimer: null,
    };
    rooms.set(id, room);
  }
  if (room.cleanupTimer) {
    clearTimeout(room.cleanupTimer);
    room.cleanupTimer = null;
  }
  return room;
}

function currentPosition(room) {
  if (!room.playing) return room.position;
  return room.position + (Date.now() - room.updatedAt) / 1000;
}

function snapshot(room) {
  return {
    media: room.media,
    playing: room.playing,
    position: currentPosition(room),
  };
}

function userList(room) {
  return [...room.users.values()];
}

function pushMessage(room, msg) {
  msg.id = room.nextMsgId++;
  room.messages.push(msg);
  if (room.messages.length > HISTORY_LIMIT) room.messages.shift();
  io.to(room.id).emit('chat', msg);
}

function systemMessage(room, text) {
  pushMessage(room, { system: true, text, ts: Date.now() });
}

const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🔥'];

const clean = (s, max) => String(s ?? '').trim().slice(0, max);
const validTime = (t) => Number.isFinite(t) && t >= 0 && t < 60 * 60 * 24;

io.on('connection', (socket) => {
  let room = null;
  let name = null;
  let uid = null; // id вкладки клиента: по нему клиент узнаёт свои сообщения

  socket.on('join', ({ roomId, name: rawName, uid: rawUid } = {}) => {
    const id = clean(roomId, 64);
    if (!id || room) return;
    name = clean(rawName, 32) || 'Гость';
    uid = clean(rawUid, 64) || socket.id;
    room = getRoom(id);
    room.users.set(socket.id, name);
    socket.join(id);

    socket.emit('init', {
      state: snapshot(room),
      messages: room.messages,
      users: userList(room),
      reactions: REACTIONS,
      name: room.name,
    });
    io.to(id).emit('users', userList(room));
    systemMessage(room, `${name} теперь в комнате`);
  });

  socket.on('media:set', ({ type, src, title } = {}) => {
    if (!room) return;
    if (!['youtube', 'vk', 'url', 'file'].includes(type)) return;
    src = clean(src, 2000);
    if (!src) return;
    if (type === 'url' && !/^https?:\/\//i.test(src)) return; // только обычные ссылки
    room.media = { type, src, title: clean(title, 200) || src };
    // Новое видео сразу играет у всех. Кроме своего файла: его каждому
    // сначала надо выбрать у себя, иначе первые секунды убегут вперёд.
    room.playing = type !== 'file';
    room.position = 0;
    room.updatedAt = Date.now();
    io.to(room.id).emit('state', { ...snapshot(room), by: name, reason: 'media' });
    systemMessage(room, `Новое видео: ${room.media.title} · ${name}`);
  });

  // Название комнаты. restore: клиент возвращает название, которое помнит,
  // если сервер перезапускался и забыл его, — тогда без сообщения в чат.
  socket.on('room:name', ({ name: raw, restore } = {}) => {
    if (!room) return;
    const n = clean(raw, 60);
    if (n === room.name || (restore && (room.name || !n))) return;
    room.name = n;
    io.to(room.id).emit('room:name', { name: n });
    if (!restore) systemMessage(room, n ? `Название комнаты: «${n}» · ${name}` : `Название комнаты убрано · ${name}`);
  });

  // Скип: убрать текущее видео у всех (когда появится очередь — включать следующее)
  socket.on('media:skip', () => {
    if (!room || !room.media) return;
    const title = room.media.title;
    room.media = null;
    room.playing = false;
    room.position = 0;
    room.updatedAt = Date.now();
    io.to(room.id).emit('state', { ...snapshot(room), by: name, reason: 'skip' });
    systemMessage(room, `⏭ Скип: ${title} · ${name}`);
  });

  // action: 'play' | 'pause' | 'seek'
  socket.on('control', ({ action, time } = {}) => {
    if (!room || !room.media || !validTime(time)) return;
    if (action === 'play') room.playing = true;
    else if (action === 'pause') room.playing = false;
    else if (action !== 'seek') return;
    room.position = time;
    room.updatedAt = Date.now();
    socket.to(room.id).emit('state', { ...snapshot(room), by: name, reason: action });
  });

  // Периодическая сверка: клиент спрашивает актуальное состояние
  socket.on('sync', (ack) => {
    if (room && typeof ack === 'function') ack(snapshot(room));
  });

  // payload: { text, replyTo?: id сообщения } (или просто строка — старый формат)
  socket.on('chat', (payload) => {
    if (!room) return;
    const p = typeof payload === 'string' ? { text: payload } : payload || {};
    const text = clean(p.text, 1000);
    if (!text) return;
    const msg = { name, uid, text, ts: Date.now() };
    const orig = room.messages.find((m) => m.id === p.replyTo && !m.system);
    if (orig) msg.replyTo = { id: orig.id, name: orig.name, text: orig.text.slice(0, 120) };
    socket.to(room.id).emit('typing', { name, typing: false });
    pushMessage(room, msg);
  });

  // Реакция на сообщение: повторный клик той же реакцией снимает её
  socket.on('react', ({ id, emoji } = {}) => {
    if (!room || !REACTIONS.includes(emoji)) return;
    const msg = room.messages.find((m) => m.id === id && !m.system);
    if (!msg) return;
    msg.reactions = msg.reactions || {};
    const list = msg.reactions[emoji] || (msg.reactions[emoji] = []);
    const i = list.findIndex((r) => r.uid === uid);
    if (i >= 0) list.splice(i, 1);
    else list.push({ uid, name });
    if (!list.length) delete msg.reactions[emoji];
    io.to(room.id).emit('reactions', { id: msg.id, reactions: msg.reactions });
  });

  socket.on('typing', (typing) => {
    if (room) socket.to(room.id).emit('typing', { name, typing: !!typing });
  });

  socket.on('disconnect', () => {
    if (!room) return;
    room.users.delete(socket.id);
    io.to(room.id).emit('users', userList(room));
    socket.to(room.id).emit('typing', { name, typing: false });
    systemMessage(room, `${name} больше не в комнате`);
    if (room.users.size === 0) {
      // Никого нет. Сначала ждём: телефон часто теряет связь на секунды (экран погас,
      // сменилась сеть) и сразу возвращается — из-за этого видео не должно вставать на паузу.
      // Если так никто и не вернулся — пауза, а потом комната удаляется.
      const r = room;
      r.cleanupTimer = setTimeout(() => {
        r.position = currentPosition(r);
        r.playing = false;
        r.updatedAt = Date.now();
        r.cleanupTimer = setTimeout(() => rooms.delete(r.id), EMPTY_ROOM_TTL_MS);
      }, EMPTY_ROOM_GRACE_MS);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Watch Together: http://localhost:${PORT}`);
});
