# 🃏 UNO ARENA

**Real-time multiplayer UNO** with private rooms, quick-match, card stacking, and a polished neon arena UI.

Play with 2–4 friends (or strangers) from anywhere. No accounts required — just pick a name and jump in.

![UNO Arena](https://img.shields.io/badge/multiplayer-real--time-brightgreen) ![Socket.io](https://img.shields.io/badge/Socket.io-4-black) ![Node](https://img.shields.io/badge/Node-18%2B-green)

## Features

- **Live multiplayer** via Socket.io (rooms + quick match)
- **Private rooms** with shareable 6-character codes
- **Quick Match** — get matched into an open table
- **Card stacking** — play multiple cards of the **same value** in one turn
- **Full UNO rules**: Skip, Reverse, +2, Wild, Wild +4, UNO call & catch
- **Reconnect support** — leave and rejoin the same room with the same player ID
- **Persistent leaderboard** (SQLite)
- **Modern neon UI** — glowing table, animated cards, responsive design
- Works great on desktop **and** mobile

## Quick Start

```bash
# Clone
git clone https://github.com/aross197/uno-arena.git
cd uno-arena

# Install
npm install

# Run
npm start
```

Open **http://localhost:3000**

### Environment

| Variable | Default | Description          |
|----------|---------|----------------------|
| `PORT`   | `3000`  | Server port          |

## How to Play

1. Enter a name on the lobby screen.
2. **Quick Match** → join an open table, or **Create Room** / **Join Room** with a code.
3. Host clicks **Start Game** when 2–4 players are ready.
4. Match the top card by **color** or **value**. Wild cards let you choose the color.
5. **Stacking**: On your turn you can select and play several cards that share the **same value** (e.g. three 7s, or two +2s) as long as the first one is legal.
6. Call **UNO!** when you have one card left. Other players can **Catch** you if you forget.
7. First player to empty their hand wins.

### Stacking rules (house rules)

- You may play 2+ cards of identical value in a single action.
- The first card must be playable against the current top card / active color.
- Subsequent stacked cards must match the value of the first card in the stack.
- Special cards (+2, Skip, Reverse) apply their effect only from the **last** card of the stack (or once, depending on house preference — currently the final card drives the effect).

## Project Structure

```
uno-arena/
├── server.js          # Express + Socket.io + game logic + embedded UI
├── package.json
├── README.md
└── uno-arena.sqlite   # Created automatically (leaderboard + room state)
```

The entire frontend is served from a single HTML page embedded in `server.js` for easy deployment.

## Deploy

Works on any Node host (Railway, Render, Fly.io, VPS, etc.).

```bash
npm install
npm start
```

Make sure the process can write a SQLite file (or mount a volume).

## Tech

- **Backend**: Node.js, Express, Socket.io, better-sqlite3
- **Frontend**: Vanilla JS + modern CSS (Orbitron + Inter, neon gradients, responsive)
- **Persistence**: SQLite for rooms + player stats

## License

MIT
