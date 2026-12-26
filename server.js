const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const Database = require("better-sqlite3");
const crypto = require("crypto");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  pingTimeout: 60000,
  pingInterval: 25000
});

const db = new Database(path.join(__dirname, "uno-arena.sqlite"));
const PORT = process.env.PORT || 3000;
const COLORS = ["red", "blue", "green", "yellow"];

db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  wins INTEGER DEFAULT 0,
  games INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS rooms (
  code TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  status TEXT DEFAULT 'waiting',
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
`);

const saveRoom = db.prepare(`
INSERT INTO rooms(code,state,status,updated_at)
VALUES(?,?,?,CURRENT_TIMESTAMP)
ON CONFLICT(code) DO UPDATE SET
state=excluded.state,
status=excluded.status,
updated_at=CURRENT_TIMESTAMP
`);
const loadRoom = db.prepare("SELECT state FROM rooms WHERE code=?");
const updatePlayer = db.prepare(`
INSERT INTO players(id,name) VALUES(?,?)
ON CONFLICT(id) DO UPDATE SET name=excluded.name
`);
const updateStats = db.prepare(`UPDATE players SET games=games+1 WHERE id=?`);
const updateWin = db.prepare(`UPDATE players SET wins=wins+1 WHERE id=?`);

const rooms = new Map();
const queue = [];
const sockets = new Map();

function makeCode() {
  let code;
  do {
    code = crypto.randomBytes(3).toString("hex").toUpperCase();
  } while (rooms.has(code) || loadRoom.get(code));
  return code;
}

function makeDeck() {
  const deck = [];
  for (const color of COLORS) {
    deck.push({ color, value: "0" });
    for (let n = 1; n <= 9; n++) {
      deck.push({ color, value: String(n) });
      deck.push({ color, value: String(n) });
    }
    for (const value of ["skip", "reverse", "+2"]) {
      deck.push({ color, value });
      deck.push({ color, value });
    }
  }
  for (let i = 0; i < 4; i++) {
    deck.push({ color: "wild", value: "wild" });
    deck.push({ color: "wild", value: "+4" });
  }
  return shuffle(deck);
}

function shuffle(deck) {
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function createRoom() {
  const code = makeCode();
  const room = {
    code,
    players: [],
    deck: [],
    discard: [],
    turn: 0,
    direction: 1,
    activeColor: null,
    started: false,
    winner: null,
    message: "Waiting for players.",
    lastAction: null,
    pendingDraw: 0
  };
  rooms.set(code, room);
  persist(room);
  return room;
}

function persist(room) {
  saveRoom.run(
    room.code,
    JSON.stringify(room),
    room.started ? (room.winner ? "finished" : "playing") : "waiting"
  );
}

function restoreRoom(code) {
  if (rooms.has(code)) return rooms.get(code);
  const row = loadRoom.get(code);
  if (!row) return null;
  try {
    const room = JSON.parse(row.state);
    rooms.set(code, room);
    return room;
  } catch {
    return null;
  }
}

function playerById(room, id) {
  return room.players.find(p => p.id === id);
}

function addPlayer(room, id, name) {
  let player = playerById(room, id);
  if (player) {
    player.name = name;
    player.connected = true;
    return player;
  }
  if (room.started) throw Error("This game has already started.");
  if (room.players.length >= 4) throw Error("This room is full.");

  player = {
    id,
    name,
    hand: [],
    connected: true,
    calledUno: false
  };
  room.players.push(player);
  return player;
}

function drawCard(room) {
  if (!room.deck.length) {
    if (room.discard.length <= 1) return null;
    const top = room.discard.pop();
    room.deck = shuffle(room.discard.splice(0));
    room.discard = [top];
  }
  return room.deck.pop() || null;
}

function nextTurn(room, steps = 1) {
  const count = room.players.length;
  room.turn = (room.turn + room.direction * steps + count * 10) % count;
}

function startGame(room) {
  if (room.players.length < 2) throw Error("At least two players are required.");
  if (room.started) throw Error("Game already started.");

  room.deck = makeDeck();
  room.discard = [];
  room.turn = 0;
  room.direction = 1;
  room.activeColor = null;
  room.winner = null;
  room.pendingDraw = 0;

  for (const player of room.players) {
    player.hand = [];
    player.calledUno = false;
    for (let i = 0; i < 7; i++) {
      const c = drawCard(room);
      if (c) player.hand.push(c);
    }
  }

  let first = drawCard(room);
  while (first && first.color === "wild") {
    room.deck.unshift(first);
    first = drawCard(room);
  }
  if (!first) throw Error("Could not deal opening card.");

  room.discard.push(first);
  room.activeColor = first.color;
  room.started = true;
  room.message = "The game is on!";

  if (first.value === "skip" || first.value === "+2") nextTurn(room);
  if (first.value === "+2") room.pendingDraw = 2;
}

function canPlay(card, top, activeColor, pendingDraw) {
  if (pendingDraw > 0) {
    if (card.value === "+2" && (top.value === "+2" || pendingDraw > 0)) return true;
    if (card.value === "+4") return true;
    return false;
  }
  return card.color === "wild" ||
    card.color === activeColor ||
    card.value === top.value;
}

function publicState(room, viewerId) {
  return {
    code: room.code,
    started: room.started,
    turn: room.turn,
    direction: room.direction,
    activeColor: room.activeColor,
    topCard: room.discard.at(-1) || null,
    winner: room.winner,
    message: room.message,
    pendingDraw: room.pendingDraw || 0,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      cards: p.hand.length,
      calledUno: p.calledUno,
      hand: p.id === viewerId ? p.hand : undefined
    }))
  };
}

function sendState(room) {
  for (const player of room.players) {
    const socketId = sockets.get(player.id);
    const socket = socketId && io.sockets.sockets.get(socketId);
    if (socket) {
      socket.emit("state", publicState(room, player.id));
    }
  }
}

function announce(room, message) {
  room.message = message;
  persist(room);
  sendState(room);
}

function removeFromQueue(id) {
  const index = queue.findIndex(p => p.id === id);
  if (index !== -1) queue.splice(index, 1);
}

function finishGame(room, winner) {
  room.winner = winner.name;
  room.message = `${winner.name} wins the arena!`;
  for (const p of room.players) updateStats.run(p.id);
  updateWin.run(winner.id);
  persist(room);
  sendState(room);
}

function playCards(room, player, indices, chosenColor) {
  if (!room.started || room.winner) throw Error("The game is not active.");
  if (room.players[room.turn].id !== player.id) throw Error("It is not your turn.");
  if (!Array.isArray(indices) || indices.length === 0) throw Error("Select at least one card.");

  const unique = [...new Set(indices.map(Number))].sort((a, b) => b - a);
  if (unique.some(i => i < 0 || i >= player.hand.length)) throw Error("Invalid card selection.");

  const orderedIndices = unique.slice().reverse();
  const orderedCards = orderedIndices.map(i => player.hand[i]);

  const value = orderedCards[0].value;
  if (!orderedCards.every(c => c.value === value)) {
    throw Error("You can only stack cards of the same value.");
  }

  const top = room.discard.at(-1);
  if (!canPlay(orderedCards[0], top, room.activeColor, room.pendingDraw || 0)) {
    throw Error("That card cannot be played right now.");
  }

  const isWild = orderedCards.some(c => c.color === "wild");
  if (isWild && !COLORS.includes(chosenColor)) {
    throw Error("Choose a color for your Wild card.");
  }

  for (const i of unique) {
    player.hand.splice(i, 1);
  }

  for (const card of orderedCards) {
    room.discard.push(card);
  }

  const lastCard = orderedCards[orderedCards.length - 1];
  room.activeColor = lastCard.color === "wild" ? chosenColor : lastCard.color;
  player.calledUno = false;

  if (player.hand.length === 0) {
    finishGame(room, player);
    return;
  }

  let steps = 1;

  if (lastCard.value === "reverse") {
    room.direction *= -1;
    if (room.players.length === 2) steps = 2;
  }
  if (lastCard.value === "skip") steps = 2;

  if (lastCard.value === "+2") {
    const count = orderedCards.filter(c => c.value === "+2").length;
    room.pendingDraw = (room.pendingDraw || 0) + 2 * count;
    steps = 2;
  }
  if (lastCard.value === "+4") {
    const count = orderedCards.filter(c => c.value === "+4").length;
    room.pendingDraw = (room.pendingDraw || 0) + 4 * count;
    steps = 2;
  }

  if (lastCard.value !== "+2" && lastCard.value !== "+4") {
    room.pendingDraw = 0;
  }

  nextTurn(room, steps);

  const stackNote = orderedCards.length > 1 ? ` (stacked ${orderedCards.length})` : "";
  announce(room, `${player.name} played ${lastCard.value}${stackNote}.`);
}

function forceDraw(room, player) {
  const amount = room.pendingDraw || 0;
  if (amount <= 0) return;
  for (let i = 0; i < amount; i++) {
    const c = drawCard(room);
    if (c) player.hand.push(c);
  }
  room.pendingDraw = 0;
  announce(room, `${player.name} drew ${amount} cards.`);
}

function handleAction(socket, data) {
  const room = rooms.get(socket.data.room);
  if (!room) return;
  const player = playerById(room, socket.data.playerId);
  if (!player) return;

  try {
    switch (data.type) {
      case "start":
        if (room.players[0].id !== player.id) throw Error("Only the room host can start.");
        startGame(room);
        announce(room, "Game started. Good luck!");
        break;

      case "play": {
        let indices = data.indices;
        if (!indices && data.index !== undefined) indices = [data.index];
        playCards(room, player, indices, data.color);
        break;
      }

      case "draw": {
        if (!room.started || room.winner) throw Error("No active game.");
        if (room.players[room.turn].id !== player.id) throw Error("It is not your turn.");

        if (room.pendingDraw > 0) {
          forceDraw(room, player);
          nextTurn(room, 1);
          break;
        }

        const card = drawCard(room);
        if (card) player.hand.push(card);
        nextTurn(room);
        announce(room, `${player.name} drew a card.`);
        break;
      }

      case "uno":
        if (player.hand.length !== 1) throw Error("You can only call UNO with one card.");
        player.calledUno = true;
        announce(room, `${player.name} called UNO!`);
        break;

      case "catch": {
        const target = playerById(room, data.playerId);
        if (!target || target.id === player.id || target.hand.length !== 1 || target.calledUno) {
          throw Error("That player cannot be caught.");
        }
        for (let i = 0; i < 2; i++) {
          const card = drawCard(room);
          if (card) target.hand.push(card);
        }
        target.calledUno = false;
        announce(room, `${player.name} caught ${target.name}! +2 penalty.`);
        break;
      }

      default:
        throw Error("Unknown game action.");
    }
  } catch (error) {
    socket.emit("gameError", error.message);
  }
}

function connectPlayer(socket, room, player) {
  socket.data.room = room.code;
  socket.data.playerId = player.id;
  sockets.set(player.id, socket.id);
  socket.join(room.code);

  socket.on("gameAction", data => handleAction(socket, data));

  socket.on("disconnect", () => {
    const current = playerById(room, player.id);
    if (current) {
      current.connected = false;
      sockets.delete(player.id);
      announce(room, `${current.name} disconnected. They can reconnect with the same ID.`);
    }
  });

  sendState(room);
}

io.on("connection", socket => {
  socket.on("createRoom", data => {
    try {
      const id = String(data.playerId || crypto.randomUUID());
      const name = String(data.name || "Player").trim().slice(0, 18) || "Player";
      updatePlayer.run(id, name);
      const room = createRoom();
      const player = addPlayer(room, id, name);
      persist(room);
      socket.emit("joined", { room: room.code, playerId: id });
      connectPlayer(socket, room, player);
    } catch (error) {
      socket.emit("gameError", error.message);
    }
  });

  socket.on("joinRoom", data => {
    try {
      const id = String(data.playerId || crypto.randomUUID());
      const name = String(data.name || "Player").trim().slice(0, 18) || "Player";
      const code = String(data.code || "").toUpperCase();
      const room = restoreRoom(code);
      if (!room) throw Error("Room not found.");
      updatePlayer.run(id, name);
      const player = addPlayer(room, id, name);
      persist(room);
      socket.emit("joined", { room: room.code, playerId: id });
      connectPlayer(socket, room, player);
    } catch (error) {
      socket.emit("gameError", error.message);
    }
  });

  socket.on("quickMatch", data => {
    try {
      const id = String(data.playerId || crypto.randomUUID());
      const name = String(data.name || "Player").trim().slice(0, 18) || "Player";
      updatePlayer.run(id, name);
      removeFromQueue(id);

      let room = null;
      while (queue.length && !room) {
        const waiting = queue.shift();
        const candidate = restoreRoom(waiting.room);
        if (candidate && !candidate.started && candidate.players.length < 4) room = candidate;
      }

      if (!room) {
        room = createRoom();
        queue.push({ id, room: room.code });
      }

      const player = addPlayer(room, id, name);
      persist(room);
      socket.emit("joined", { room: room.code, playerId: id });
      connectPlayer(socket, room, player);
    } catch (error) {
      socket.emit("gameError", error.message);
    }
  });

  socket.on("reconnectRoom", data => {
    try {
      const room = restoreRoom(String(data.code || "").toUpperCase());
      if (!room) throw Error("Room not found.");
      const player = playerById(room, String(data.playerId || ""));
      if (!player) throw Error("Player not found in this room.");
      player.connected = true;
      persist(room);
      socket.emit("joined", { room: room.code, playerId: player.id });
      connectPlayer(socket, room, player);
    } catch (error) {
      socket.emit("gameError", error.message);
    }
  });
});

app.get("/api/leaderboard", (req, res) => {
  const rows = db.prepare(`
    SELECT name, wins, games,
    CASE WHEN games > 0 THEN ROUND(wins * 100.0 / games, 1) ELSE 0 END AS winRate
    FROM players ORDER BY wins DESC, games ASC LIMIT 20
  `).all();
  res.json(rows);
});

app.get("/health", (req, res) => res.json({ status: "online" }));

app.get("/", (req, res) => res.send(PAGE));

const PAGE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta name="theme-color" content="#060910">
<meta name="apple-mobile-web-app-capable" content="yes">
<title>UNO ARENA</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Orbitron:wght@600;800;900&family=Inter:wght@400;600;700;800;900&display=swap');
:root {
  --bg: #060910;
  --panel: #0d1528;
  --border: #2a3f66;
  --accent: #00e5ff;
  --accent2: #ff2d6a;
  --gold: #ffd54a;
  --text: #e8f0ff;
  --muted: #8ba0c4;
}
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%;overflow-x:hidden}
body{
  min-height:100vh;
  background:
    radial-gradient(ellipse 120% 80% at 50% -30%, #1a2a55 0%, transparent 55%),
    radial-gradient(ellipse 80% 50% at 100% 100%, #1a0a2e 0%, transparent 50%),
    radial-gradient(ellipse 60% 40% at 0% 80%, #0a1f2e 0%, transparent 45%),
    var(--bg);
  color:var(--text);
  font-family:Inter,system-ui,sans-serif;
  -webkit-font-smoothing:antialiased;
}
button,input{font:inherit}
button{cursor:pointer;border:none;outline:none}
#app{max-width:1100px;margin:0 auto;padding:12px 14px 40px}
header{
  display:flex;justify-content:space-between;align-items:center;
  padding:10px 2px 18px;
}
.logo{
  font:900 22px Orbitron,sans-serif;
  letter-spacing:2px;
  text-shadow:0 0 24px rgba(255,45,106,.55);
}
.logo span{color:var(--accent2)}
.pill{
  background:rgba(13,21,40,.85);
  border:1px solid var(--border);
  padding:7px 12px;border-radius:999px;
  font-size:10px;letter-spacing:1.5px;color:var(--muted);
  display:flex;align-items:center;gap:6px;
}
.pill .dot{width:7px;height:7px;border-radius:50%;background:#22c55e;box-shadow:0 0 8px #22c55e}
.pill.offline .dot{background:#ef4444;box-shadow:0 0 8px #ef4444}
.screen{display:none}
.screen.active{display:block}

.hero{text-align:center;padding:28px 8px 20px}
.hero .tag{
  font-size:11px;letter-spacing:3px;color:var(--accent);
  text-transform:uppercase;font-weight:700;
}
.hero h1{
  font:900 clamp(38px,10vw,72px) Orbitron,sans-serif;
  letter-spacing:-2px;line-height:1.05;margin:10px 0 12px;
}
.hero h1 span{
  color:var(--accent2);
  text-shadow:0 0 40px rgba(255,45,106,.5);
}
.hero p{color:var(--muted);max-width:480px;margin:0 auto;font-size:14px;line-height:1.55}
.panel{
  background:linear-gradient(160deg,rgba(20,32,58,.92),rgba(10,16,32,.95));
  border:1px solid var(--border);
  border-radius:20px;
  padding:22px;
  box-shadow:0 20px 60px rgba(0,0,0,.45), inset 0 1px 0 rgba(255,255,255,.04);
}
.lobby{max-width:460px;margin:12px auto 0}
label{
  display:block;font-size:10px;letter-spacing:1.8px;
  color:var(--muted);text-transform:uppercase;font-weight:700;margin-bottom:6px;
}
input{
  width:100%;padding:14px 16px;border-radius:12px;
  border:1px solid var(--border);background:#070d1a;
  color:white;margin-bottom:14px;outline:none;transition:border .15s;
}
input:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(0,229,255,.12)}
.actions{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.btn{
  border-radius:12px;padding:14px 16px;font-weight:800;
  letter-spacing:.8px;font-size:13px;
  transition:transform .12s,box-shadow .12s,filter .12s;
  display:inline-flex;align-items:center;justify-content:center;gap:6px;
}
.btn:active{transform:scale(.97)}
.btn.primary{
  background:linear-gradient(120deg,#00e5ff,#4a9fff);
  color:#041018;
  box-shadow:0 8px 28px rgba(0,229,255,.28);
}
.btn.primary:hover{filter:brightness(1.08)}
.btn.secondary{
  background:#1a2744;color:#d4e4ff;
  border:1px solid #3a5078;
}
.btn.red{
  background:linear-gradient(120deg,#ff2d6a,#ff6b4a);
  color:white;box-shadow:0 8px 24px rgba(255,45,106,.3);
}
.btn.gold{
  background:linear-gradient(120deg,#ffe17b,#ffae45);
  color:#2a1a00;box-shadow:0 6px 20px rgba(255,174,69,.25);
}
.btn:disabled{opacity:.45;cursor:not-allowed;transform:none!important}
.wide{grid-column:1/-1}
.note{color:#5f7399;font-size:11px;text-align:center;line-height:1.55;margin-top:14px}
.leaderboard{margin:22px auto 0;max-width:460px}
.leaderboard h3{
  font:800 13px Orbitron,sans-serif;letter-spacing:1.5px;
  margin-bottom:10px;color:var(--gold);
}
.leaderboard .row{
  display:flex;justify-content:space-between;align-items:center;
  padding:9px 0;border-bottom:1px solid rgba(255,255,255,.06);
  font-size:12px;color:#c5d4ee;
}
.leaderboard .rank{color:var(--muted);width:22px}

.gameTop{
  display:flex;justify-content:space-between;align-items:center;
  gap:8px;margin-bottom:12px;flex-wrap:wrap;
}
.roomCode{
  font:800 13px Orbitron,sans-serif;color:var(--accent);
  letter-spacing:2px;
}
.table-wrap{position:relative;margin:16px 0}
.table{
  position:relative;
  min-height:380px;
  border-radius:50% / 36%;
  background:
    radial-gradient(ellipse at 50% 45%, #1a8a6e 0%, #0d5c4a 40%, #063a32 70%, #032420 100%);
  border:3px solid #2a6b5a;
  box-shadow:
    0 0 0 6px #0c1628,
    0 0 0 8px #2a4060,
    0 30px 80px rgba(0,0,0,.55),
    inset 0 0 80px rgba(0,20,25,.7);
  display:flex;align-items:center;justify-content:center;
  overflow:hidden;
}
.table::before{
  content:"";position:absolute;inset:12px;
  border:1px solid rgba(180,255,230,.18);
  border-radius:50% / 36%;
  pointer-events:none;
}
.table::after{
  content:"UNO";position:absolute;
  font:900 80px Orbitron,sans-serif;
  color:rgba(255,255,255,.03);
  letter-spacing:8px;pointer-events:none;
}
.players{position:absolute;inset:0;pointer-events:none;z-index:3}
.player{
  position:absolute;
  display:flex;align-items:center;gap:8px;
  background:rgba(8,14,28,.92);
  border:1px solid rgba(150,180,220,.25);
  border-radius:14px;padding:7px 10px;
  min-width:110px;
  box-shadow:0 8px 24px rgba(0,0,0,.4);
  transition:box-shadow .2s,border-color .2s,transform .2s;
}
.player.you{border-color:var(--accent);box-shadow:0 0 20px rgba(0,229,255,.25)}
.player.active{
  outline:2px solid var(--gold);
  box-shadow:0 0 28px rgba(255,213,74,.35);
  transform:scale(1.04);
}
.player .avatar{
  width:32px;height:32px;border-radius:50%;
  display:grid;place-items:center;
  background:linear-gradient(135deg,#3a5a8a,#152038);
  font-size:14px;flex-shrink:0;
}
.player .meta{overflow:hidden}
.player .pname{
  font-size:11px;font-weight:800;
  max-width:80px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.player .count{font-size:9px;color:var(--muted);margin-top:2px}
.player .uno-badge{
  font-size:8px;font-weight:900;color:var(--accent2);
  letter-spacing:1px;
}
.p0{bottom:10px;left:50%;transform:translateX(-50%)}
.p1{top:10px;left:50%;transform:translateX(-50%)}
.p2{right:6px;top:50%;transform:translateY(-50%)}
.p3{left:6px;top:50%;transform:translateY(-50%)}
.player.active.p0{transform:translateX(-50%) scale(1.04)}
.player.active.p1{transform:translateX(-50%) scale(1.04)}
.player.active.p2{transform:translateY(-50%) scale(1.04)}
.player.active.p3{transform:translateY(-50%) scale(1.04)}

.pile{
  z-index:2;display:flex;gap:18px;align-items:center;
  position:relative;
}
.direction{
  position:absolute;top:-28px;left:50%;transform:translateX(-50%);
  font-size:18px;opacity:.7;transition:transform .3s;
}
.direction.rev{transform:translateX(-50%) scaleX(-1)}

.card{
  width:clamp(70px,14vw,96px);
  height:clamp(105px,21vw,144px);
  border:3px solid #fff;
  border-radius:14px;
  display:flex;align-items:center;justify-content:center;
  position:relative;flex-shrink:0;
  font:900 28px Orbitron,sans-serif;
  text-shadow:1px 2px 4px rgba(0,0,0,.35);
  box-shadow:0 10px 22px rgba(0,0,0,.45), inset 0 1px 0 rgba(255,255,255,.25);
  user-select:none;
  transition:transform .15s,box-shadow .15s;
}
.card::before{
  content:"";position:absolute;inset:8px;
  border:2px solid rgba(255,255,255,.55);
  border-radius:50% / 38%;
  transform:rotate(-28deg);
  pointer-events:none;
}
.card::after{
  content:attr(data-corner);
  position:absolute;top:6px;left:8px;
  font:900 12px Inter,sans-serif;
  text-shadow:none;
}
.card .br{
  position:absolute;bottom:6px;right:8px;
  font:900 12px Inter,sans-serif;
  transform:rotate(180deg);
}
.red{background:linear-gradient(145deg,#ff6b7a,#c4002e)}
.blue{background:linear-gradient(145deg,#5bb8ff,#0648c0)}
.green{background:linear-gradient(145deg,#5ef09a,#067a42)}
.yellow{background:linear-gradient(145deg,#ffe86d,#e09000);color:#2a1f00;text-shadow:none}
.wild{
  background:conic-gradient(from 45deg,#ff2d6a 0 25%,#ffe45c 0 50%,#2ee38b 0 75%,#4a9fff 0);
  color:#fff;
}
.back{
  background:
    repeating-linear-gradient(45deg,#13203d 0 8px,#1c2f55 8px 16px);
  font-size:18px;letter-spacing:1px;
  color:rgba(255,255,255,.7);
}
.back::before{border-color:rgba(255,255,255,.2)}
.back::after{content:""}

.hand{
  display:flex;justify-content:center;align-items:flex-end;
  gap:4px;overflow-x:auto;padding:20px 6px 10px;
  min-height:150px;scrollbar-width:thin;
}
.hand .card{
  width:clamp(58px,10vw,82px);
  height:clamp(90px,15vw,122px);
  font-size:22px;
  margin-left:-6px;
  cursor:pointer;
  transition:transform .14s,box-shadow .14s,outline .14s;
}
.hand .card:first-child{margin-left:0}
.hand .card:hover{
  transform:translateY(-16px) scale(1.05);
  z-index:5;
}
.hand .card.playable{
  outline:2px solid var(--gold);
  box-shadow:0 0 22px rgba(255,213,74,.4);
}
.hand .card.selected{
  transform:translateY(-22px) scale(1.08);
  outline:3px solid var(--accent);
  box-shadow:0 0 28px rgba(0,229,255,.5);
  z-index:6;
}
.hand .card.dimmed{opacity:.4;pointer-events:none}

.controls{
  display:flex;justify-content:center;gap:8px;flex-wrap:wrap;margin:10px 0;
}
.controls .btn{padding:11px 15px;font-size:12px}
.info{
  text-align:center;color:#b8cce8;font-size:13px;
  min-height:22px;margin:8px 0;font-weight:600;
}
.subinfo{text-align:center;color:var(--muted);font-size:11px;min-height:16px}

.modal{
  position:fixed;inset:0;
  background:rgba(3,6,14,.88);
  backdrop-filter:blur(14px);
  display:none;align-items:center;justify-content:center;
  padding:20px;z-index:50;
}
.modal.open{display:flex}
.modalBox{
  max-width:360px;width:100%;text-align:center;
  background:#101c34;border:1px solid #3a5580;
  border-radius:20px;padding:24px;
  box-shadow:0 30px 80px rgba(0,0,0,.5);
}
.modalBox h2{font:800 18px Orbitron,sans-serif;margin-bottom:6px}
.modalBox p{color:var(--muted);font-size:13px;margin-bottom:16px}
.colors{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.colorBtn{
  height:58px;border:3px solid #fff;border-radius:12px;
  color:#fff;font-weight:900;font-size:14px;letter-spacing:1px;
  transition:transform .12s;
}
.colorBtn:hover{transform:scale(1.04)}
.colorBtn.red{background:linear-gradient(145deg,#ff6b7a,#c4002e)}
.colorBtn.blue{background:linear-gradient(145deg,#5bb8ff,#0648c0)}
.colorBtn.green{background:linear-gradient(145deg,#5ef09a,#067a42)}
.colorBtn.yellow{background:linear-gradient(145deg,#ffe86d,#e09000);color:#2a1f00}

.stack-hint{
  text-align:center;font-size:11px;color:var(--accent);
  margin:4px 0 8px;min-height:16px;font-weight:600;
}

@media(max-width:640px){
  #app{padding:8px 8px 30px}
  .hero{padding:18px 4px}
  .table{min-height:320px;border-radius:46% / 32%}
  .player{min-width:90px;padding:6px 8px}
  .pname{max-width:58px}
  .p2{right:2px}.p3{left:2px}
  .hand{justify-content:flex-start;padding-left:4px}
  .hand .card{width:62px;height:94px;font-size:18px}
}
</style>
</head>
<body>
<div id="app">
  <header>
    <div class="logo">UNO <span>ARENA</span></div>
    <div class="pill" id="connection"><span class="dot"></span> CONNECTING</div>
  </header>

  <section id="lobby" class="screen active">
    <div class="hero">
      <div class="tag">Live Multiplayer · 2–4 Players</div>
      <h1>PLAY <span>UNO</span></h1>
      <p>Create a private table or jump into a quick match. Stack same-value cards. Call UNO. Own the arena.</p>
    </div>
    <div class="panel lobby">
      <label>Your player name</label>
      <input id="name" maxlength="18" placeholder="Enter your name" autocomplete="off">
      <div class="actions">
        <button class="btn primary wide" id="quick">⚡ Quick Match</button>
        <button class="btn secondary" id="create">Create Room</button>
        <button class="btn secondary" id="joinToggle">Join Room</button>
      </div>
      <div id="joinArea" hidden style="margin-top:12px">
        <label>Room code</label>
        <input id="roomInput" maxlength="6" placeholder="ABC123" style="text-transform:uppercase">
        <button class="btn primary wide" id="join">Join Table</button>
      </div>
      <p class="note">Private rooms · Live multiplayer · Card stacking<br>Share the room code so friends can join from anywhere.</p>
    </div>
    <div class="leaderboard panel">
      <h3>🏆 Arena Leaderboard</h3>
      <div id="leaders">Loading rankings…</div>
    </div>
  </section>

  <section id="game" class="screen">
    <div class="gameTop">
      <button class="btn secondary" id="leave" style="padding:8px 12px;font-size:11px">← Leave</button>
      <div class="roomCode">ROOM <span id="roomCode">------</span></div>
      <div class="pill" id="turnBadge">WAITING</div>
    </div>

    <div class="table-wrap">
      <div class="table">
        <div class="players" id="players"></div>
        <div class="pile">
          <div class="direction" id="direction">➜</div>
          <div id="discard"></div>
          <div class="card back">UNO</div>
        </div>
      </div>
    </div>

    <div class="info" id="message">Waiting for players…</div>
    <div class="stack-hint" id="stackHint"></div>
    <div class="hand" id="hand"></div>
    <div class="controls">
      <button class="btn gold" id="draw">Draw / Take Penalty</button>
      <button class="btn red" id="playSelected">Play Selected</button>
      <button class="btn secondary" id="uno">UNO!</button>
      <button class="btn primary" id="start">Start Game</button>
    </div>
    <div class="subinfo" id="roomMessage"></div>
  </section>
</div>

<div class="modal" id="colorModal">
  <div class="modalBox">
    <h2>Choose Color</h2>
    <p>Pick the color that continues play.</p>
    <div class="colors">
      <button class="colorBtn red" data-color="red">RED</button>
      <button class="colorBtn blue" data-color="blue">BLUE</button>
      <button class="colorBtn green" data-color="green">GREEN</button>
      <button class="colorBtn yellow" data-color="yellow">YELLOW</button>
    </div>
  </div>
</div>

<script src="/socket.io/socket.io.js"></script>
<script>
const $ = id => document.getElementById(id);
const socket = io({ transports: ["websocket", "polling"] });
let playerId = localStorage.getItem("unoArenaPlayer") || crypto.randomUUID();
let room = "", state = null;
let selected = new Set();
let pendingWild = null;
localStorage.setItem("unoArenaPlayer", playerId);

function screen(id) {
  document.querySelectorAll(".screen").forEach(x => x.classList.remove("active"));
  $(id).classList.add("active");
}
function say(t) { $("message").textContent = t || ""; }
function safe(s) {
  return String(s).replace(/[&<>"']/g, c =>
    ({ "&":"&","<":"<",">":">",'"':""","'":"&#39;" }[c]));
}
function label(c) {
  if (!c) return "";
  if (c.value === "skip") return "⊘";
  if (c.value === "reverse") return "⇄";
  if (c.value === "wild") return "W";
  if (c.value === "+4") return "+4";
  if (c.value === "+2") return "+2";
  return c.value;
}
function emit(type, data = {}) {
  socket.emit(type, { ...data, playerId, name: $("name").value.trim() || "Player" });
}
function action(type, data = {}) {
  socket.emit("gameAction", { type, ...data });
}

socket.on("connect", () => {
  $("connection").classList.remove("offline");
  $("connection").innerHTML = '<span class="dot"></span> CONNECTED';
  loadLeaders();
});
socket.on("disconnect", () => {
  $("connection").classList.add("offline");
  $("connection").innerHTML = '<span class="dot"></span> RECONNECTING';
});
socket.on("gameError", m => { $("roomMessage").textContent = m; });
socket.on("joined", r => {
  room = r.room;
  $("roomCode").textContent = room;
  screen("game");
  localStorage.setItem("unoArenaRoom", room);
  selected.clear();
});
socket.on("state", s => { state = s; render(); });

function enter(type, code) {
  $("roomMessage").textContent = "";
  if (type === "createRoom") emit("createRoom");
  if (type === "quickMatch") emit("quickMatch");
  if (type === "joinRoom") emit("joinRoom", { code });
}

$("create").onclick = () => enter("createRoom");
$("quick").onclick = () => enter("quickMatch");
$("joinToggle").onclick = () => { $("joinArea").hidden = !$("joinArea").hidden; };
$("join").onclick = () => enter("joinRoom", $("roomInput").value.trim().toUpperCase());
$("leave").onclick = () => {
  socket.disconnect();
  socket.connect();
  room = ""; state = null; selected.clear();
  screen("lobby");
  localStorage.removeItem("unoArenaRoom");
};
$("start").onclick = () => action("start");
$("draw").onclick = () => { selected.clear(); action("draw"); };
$("uno").onclick = () => action("uno");
$("playSelected").onclick = () => playSelected();

document.querySelectorAll(".colorBtn").forEach(b => {
  b.onclick = () => {
    $("colorModal").classList.remove("open");
    if (pendingWild) {
      action("play", { indices: pendingWild, color: b.dataset.color });
      pendingWild = null;
      selected.clear();
    }
  };
});

function toggleSelect(i, card, playable) {
  if (!playable && !selected.has(i)) return;
  if (selected.has(i)) {
    selected.delete(i);
  } else {
    if (selected.size > 0) {
      const firstIdx = [...selected][0];
      const me = state.players.find(p => p.id === playerId);
      const firstCard = me?.hand?.[firstIdx];
      if (!firstCard || firstCard.value !== card.value) {
        selected.clear();
      }
    }
    selected.add(i);
  }
  renderHand();
}

function playSelected() {
  if (!selected.size) return;
  const me = state.players.find(p => p.id === playerId);
  const indices = [...selected].sort((a, b) => a - b);
  const cards = indices.map(i => me.hand[i]);
  const hasWild = cards.some(c => c.color === "wild");
  if (hasWild) {
    pendingWild = indices;
    $("colorModal").classList.add("open");
  } else {
    action("play", { indices });
    selected.clear();
  }
}

function renderHand() {
  if (!state) return;
  const me = state.players.find(p => p.id === playerId);
  const myHand = me?.hand || [];
  const active = state.players[state.turn];
  const top = state.topCard;
  const pending = state.pendingDraw || 0;
  const isMyTurn = state.started && active?.id === playerId && !state.winner;

  $("hand").innerHTML = myHand.map((c, i) => {
    let playable = false;
    if (isMyTurn) {
      if (pending > 0) {
        playable = c.value === "+2" || c.value === "+4";
      } else {
        playable = c.color === "wild" || c.color === state.activeColor || c.value === top?.value;
      }
    }
    const sel = selected.has(i);
    const dim = selected.size > 0 && !sel && (myHand[[...selected][0]]?.value !== c.value);
    return `<div class="card ${c.color} ${playable ? "playable" : ""} ${sel ? "selected" : ""} ${dim ? "dimmed" : ""}"
      data-index="${i}" data-corner="${label(c)}">
      ${label(c)}<span class="br">${label(c)}</span>
    </div>`;
  }).join("");

  $("hand").querySelectorAll(".card").forEach(el => {
    el.onclick = () => {
      const i = Number(el.dataset.index);
      const card = myHand[i];
      if (!card) return;
      const playable = el.classList.contains("playable") || selected.has(i);
      toggleSelect(i, card, playable || selected.has(i));
    };
  });

  const count = selected.size;
  $("stackHint").textContent = count > 1
    ? `Stacking ${count} cards of value "${myHand[[...selected][0]]?.value}" — press Play Selected`
    : count === 1
      ? "1 card selected — press Play Selected (or select more of the same value)"
      : isMyTurn ? "Tap cards to select · same value stacks together" : "";
  $("playSelected").disabled = !isMyTurn || selected.size === 0;
}

function render() {
  if (!state) return;
  const me = state.players.find(p => p.id === playerId);
  const active = state.players[state.turn];
  const isMyTurn = state.started && active?.id === playerId && !state.winner;

  $("turnBadge").textContent = state.winner
    ? "GAME OVER"
    : isMyTurn ? "YOUR TURN"
    : state.started ? "IN PLAY" : "WAITING";

  const dir = $("direction");
  dir.textContent = state.direction === 1 ? "➜" : "➜";
  dir.classList.toggle("rev", state.direction === -1);

  $("players").innerHTML = state.players.map((p, i) => {
    let pos = state.players.length === 2 ? (i === 0 ? 0 : 1) : i;
    const isActive = i === state.turn && state.started;
    return `<div class="player p${pos} ${p.id === playerId ? "you" : ""} ${isActive ? "active" : ""}">
      <div class="avatar">${p.id === playerId ? "⚡" : "🎮"}</div>
      <div class="meta">
        <div class="pname">${safe(p.name)}</div>
        <div class="count">${p.cards} card${p.cards !== 1 ? "s" : ""} · ${p.connected ? "online" : "offline"}</div>
        ${p.calledUno ? '<div class="uno-badge">UNO!</div>' : ""}
      </div>
    </div>`;
  }).join("");

  const top = state.topCard;
  $("discard").innerHTML = top
    ? `<div class="card ${top.color}" data-corner="${label(top)}">${label(top)}<span class="br">${label(top)}</span></div>`
    : "";

  renderHand();

  $("start").hidden = state.started || state.players[0]?.id !== playerId;
  $("draw").disabled = !isMyTurn;
  $("uno").disabled = !state.started || (me?.hand?.length !== 1) || !!state.winner;

  if (state.winner) {
    say(`🏆 ${state.winner} wins the arena!`);
  } else if (!state.started) {
    say(state.players.length < 2
      ? "Waiting for another player to join…"
      : "Ready. Host can start the game.");
  } else if (isMyTurn) {
    if (state.pendingDraw > 0) {
      say(`Draw penalty: ${state.pendingDraw} cards. Stack a +2/+4 or take the penalty.`);
    } else {
      say("Your turn — select matching card(s) or draw.");
    }
  } else {
    say(`Waiting for ${active?.name || "player"}…`);
  }
  $("roomMessage").textContent = state.message || "";
}

async function loadLeaders() {
  try {
    const rows = await fetch("/api/leaderboard").then(r => r.json());
    $("leaders").innerHTML = rows.length
      ? rows.map((p, i) =>
          `<div class="row"><span><span class="rank">${i + 1}.</span> ${safe(p.name)}</span>
           <span>${p.wins} wins · ${p.winRate}%</span></div>`
        ).join("")
      : '<div class="row">No champions yet. Be the first.</div>';
  } catch {
    $("leaders").textContent = "Leaderboard unavailable.";
  }
}
loadLeaders();

const previousRoom = localStorage.getItem("unoArenaRoom");
if (previousRoom) {
  socket.on("connect", () => {
    socket.emit("reconnectRoom", { code: previousRoom, playerId });
  });
}
</script>
</body>
</html>`;

server.listen(PORT, () => {
  console.log(`UNO ARENA running on http://localhost:${PORT}`);
});
