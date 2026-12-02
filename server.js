// ============================================================
//  NUSANTARA: 21 PENJELAJAH — Server Game
//  Express + Socket.IO (multiplayer real-time, max 21 pemain)
// ============================================================

const express = require('express');
const http    = require('http');
const { Server } = require('socket.io');
const path    = require('path');

const app    = express();
const server = http.createServer(app);

// Socket.IO berbagi HTTP server yang sama (WAJIB untuk Render)
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
  transports: ['websocket', 'polling'],
  pingTimeout: 20000,
  pingInterval: 10000,
});

// Sajikan folder public/ sebagai static
app.use(express.static(path.join(__dirname, 'public')));

// ============ AI CHAT ENDPOINT ============
app.post('/api/ai-chat', async (req, res) => {
  const { npcName, npcRole, message } = req.body;
  
  // Ambil API Key dari Environment Variable (jangan tulis kuncinya di sini!)
  const apiKey = process.env.OPENAI_API_KEY; 
  if (!apiKey) return res.json({ reply: "Maaf, otak AI saya belum dipasang (API Key kosong)." });

  try {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini', // Model murah dan cepat
        messages: [
          { role: 'system', content: `Kamu adalah ${npcName}, seorang ${npcRole} di dalam game 3D "Nusantara". Jawab dengan bahasa Indonesia yang santai, ramah, dan maksimal 2 kalimat pendek. Jangan pernah keluar dari karakter.` },
          { role: 'user', content: message }
        ],
        max_tokens: 100
      })
    });

    const data = await response.json();
    const reply = data.choices[0].message.content;
    res.json({ reply });
  } catch (error) {
    console.error(error);
    res.json({ reply: "Aduh, kepalaku pusing. Coba tanya lagi nanti ya." });
  }
});

// Health check (dipakai Render untuk cek server hidup)
app.get('/health', (req, res) => res.status(200).send('OK'));

// Fallback: arahkan semua route ke index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ============================================================
//  STATE
// ============================================================
const rooms = new Map();        // code -> { host, players: Map<id, player>, createdAt }
const MAX_PLAYERS = 21;
const MOVE_RATE_LIMIT = 15;     // meter per update (anti-teleport)
const CHAT_COOLDOWN = 1500;     // ms antar pesan

function genCode() {
  let c;
  do { c = Math.random().toString(36).substring(2, 6).toUpperCase(); }
  while (rooms.has(c));
  return c;
}

function sanitize(s) {
  return String(s || 'Penjelajah').replace(/[<>&"']/g, '').slice(0, 12).trim() || 'Penjelajah';
}
function sanitizeColor(c) {
  return /^#[0-9a-fA-F]{6}$/.test(c) ? c : '#f59e0b';
}

function makePlayer(socketId, { name, color, costume }) {
  return {
    id: socketId,
    name: sanitize(name),
    color: sanitizeColor(color),
    costume: Number(costume) | 0,
    x: 0, z: 25, y: 1.65, rotY: Math.PI,
    hp: 100, maxHp: 100,
    lvl: 1, xp: 0,
    weaponTier: 0, armorTier: 0,
    inCave: false,
    emote: '', emoteTime: 0,
    anim: 'idle',
  };
}

function serializeRoom(room) {
  return {
    host: room.host,
    players: Array.from(room.players.values()),
  };
}

// ============================================================
//  SOCKET HANDLING
// ============================================================
io.on('connection', (socket) => {
  console.log('[+] connect:', socket.id);
  socket.data.roomCode = null;
  socket.data.lastChat = 0;

  // ---------- CREATE ROOM ----------
  socket.on('createRoom', (data, cb) => {
    if (typeof cb !== 'function') cb = () => {};
    try {
      const code = genCode();
      const player = makePlayer(socket.id, data || {});
      const room = {
        host: socket.id,
        players: new Map(),
        createdAt: Date.now(),
      };
      room.players.set(socket.id, player);
      rooms.set(code, room);

      socket.data.roomCode = code;
      socket.join(code);

      cb({ ok: true, code, player, room: serializeRoom(room) });
      console.log(`[room ${code}] created by ${player.name}`);
    } catch (err) {
      console.error('createRoom error:', err);
      cb({ ok: false, error: 'Gagal membuat room' });
    }
  });

  // ---------- JOIN ROOM ----------
  socket.on('joinRoom', (data, cb) => {
    if (typeof cb !== 'function') cb = () => {};
    try {
      const code = String(data?.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room)                        return cb({ ok: false, error: 'Room tidak ditemukan' });
      if (room.players.size >= MAX_PLAYERS)
                                        return cb({ ok: false, error: 'Room penuh (max 21)' });

      const player = makePlayer(socket.id, data || {});
      player.x = (Math.random() - 0.5) * 30;
      player.z = 25 + (Math.random() - 0.5) * 30;
      room.players.set(socket.id, player);
      socket.data.roomCode = code;
      socket.join(code);

      cb({ ok: true, code, player, room: serializeRoom(room) });

      socket.to(code).emit('playerJoined', player);
      io.to(code).emit('chat', {
        id: 'sys', name: 'SISTEM',
        msg: `${player.name} bergabung ke pulau.`,
        color: '#10b981', time: Date.now(),
      });
      console.log(`[room ${code}] ${player.name} joined (${room.players.size}/${MAX_PLAYERS})`);
    } catch (err) {
      console.error('joinRoom error:', err);
      cb({ ok: false, error: 'Gagal join room' });
    }
  });

  // ---------- MOVE SYNC ----------
  socket.on('move', (data) => {
    const code = socket.data.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    const p = room?.players.get(socket.id);
    if (!p) return;

    const { x, z, y, rotY, inCave, anim } = data || {};
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    // Anti-teleport
    if (Math.hypot(x - p.x, z - p.z) > MOVE_RATE_LIMIT) return;

    p.x = x;
    p.z = z;
    p.y = Number.isFinite(y) ? y : p.y;
    p.rotY = Number.isFinite(rotY) ? rotY : p.rotY;
    p.inCave = !!inCave;
    p.anim = anim || 'idle';

    socket.to(code).emit('playerMoved', {
      id: socket.id,
      x: p.x, z: p.z, y: p.y, rotY: p.rotY,
      inCave: p.inCave, anim: p.anim,
    });
  });

  // ---------- HP SYNC ----------
  socket.on('hp', (data) => {
    const code = socket.data.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    const p = room?.players.get(socket.id);
    if (!p) return;
    p.hp = Math.max(0, Math.min(p.maxHp, Number(data?.hp) | 0));
    socket.to(code).emit('playerHp', { id: socket.id, hp: p.hp });
  });

  // ---------- CHAT ----------
  socket.on('chat', (msg) => {
    const code = socket.data.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    const p = room?.players.get(socket.id);
    if (!p) return;

    const now = Date.now();
    if (now - socket.data.lastChat < CHAT_COOLDOWN) return;
    socket.data.lastChat = now;

    const clean = String(msg || '').slice(0, 80).replace(/[<>]/g, '').trim();
    if (!clean) return;

    io.to(code).emit('chat', {
      id: socket.id, name: p.name, msg: clean,
      color: p.color, time: now,
    });
  });

  // ---------- EMOTE ----------
  socket.on('emote', (emoji) => {
    const code = socket.data.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    const p = room?.players.get(socket.id);
    if (!p) return;
    p.emote = String(emoji || '').slice(0, 4);
    p.emoteTime = Date.now();
    socket.to(code).emit('emote', { id: socket.id, emoji: p.emote });
  });

  // ---------- DISCONNECT ----------
  socket.on('disconnect', () => {
    const code = socket.data.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;

    const p = room.players.get(socket.id);
    room.players.delete(socket.id);
    socket.to(code).emit('playerLeft', socket.id);

    if (p) {
      io.to(code).emit('chat', {
        id: 'sys', name: 'SISTEM',
        msg: `${p.name} meninggalkan pulau.`,
        color: '#ef4444', time: Date.now(),
      });
    }

    if (room.players.size === 0) {
      rooms.delete(code);
      console.log(`[room ${code}] deleted (empty)`);
    } else if (room.host === socket.id) {
      room.host = room.players.keys().next().value;
      io.to(code).emit('newHost', room.host);
    }
    console.log(`[-] ${socket.id} left room ${code}`);
  });
});

// ============================================================
//  START
// ============================================================
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🏝️  NUSANTARA: 21 PENJELAJAH`);
  console.log(`🚀 Server berjalan di port ${PORT}`);
  console.log(`🌐 Buka http://localhost:${PORT}\n`);
});
