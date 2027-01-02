const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder
} = require("discord.js");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

// Allow Discord Activity proxy (*.discordsays.com) to call /api/* cleanly
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: "1mb" }));
// Serve index.html and all game .html files directly from the repo root
app.use(express.static(path.join(__dirname)));

// ------------------------------------------------------------------
// 1. REAL-TIME MULTIPLAYER ROOMS (Socket.IO)
// ------------------------------------------------------------------
const rooms = new Map(); // roomId -> { p1Id, p2Id, gameType, state, online: Set }

function getRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      p1Id: null,
      p2Id: null,
      p1Name: null,
      p2Name: null,
      gameType: "battleship",
      state: null,
      online: new Set(),
      httpSeen: new Map(), // playerId -> timestamp (ms)
      playerNames: new Map() // playerId -> displayName
    });
  }
  return rooms.get(roomId);
}

function pruneRoom(room) {
  const now = Date.now();
  if (room.httpSeen) {
    for (const [pid, ts] of room.httpSeen.entries()) {
      if (now - ts > 10000) {
        room.httpSeen.delete(pid);
        if (room.p1Id === pid) {
          room.p1Id = null;
          room.p1Name = null;
        }
        if (room.p2Id === pid) {
          room.p2Id = null;
          room.p2Name = null;
        }
      }
    }
  }
  // If no one is connected via Socket.IO or recent HTTP poll, clear stale seats & state
  const httpCount = room.httpSeen ? room.httpSeen.size : 0;
  if (room.online.size === 0 && httpCount === 0) {
    room.p1Id = null;
    room.p2Id = null;
    room.p1Name = null;
    room.p2Name = null;
    room.state = null;
  }
  return Math.max(room.online.size, httpCount);
}

// Live list of active rooms for the Lobby (Join as P2 or Spectate)
app.get("/api/rooms", (_req, res) => {
  const active = [];
  for (const [roomId, room] of rooms.entries()) {
    const count = pruneRoom(room);
    if (count === 0) {
      rooms.delete(roomId);
      continue;
    }
    const players = (room.p1Id ? 1 : 0) + (room.p2Id ? 1 : 0);
    active.push({
      roomId,
      gameType: room.gameType || "battleship",
      online: count,
      players,
      p1Name: room.p1Name || "Player 1",
      p2Name: room.p2Name || null,
      phase: room.state?.phase || "waiting"
    });
  }
  res.json(active);
});

// In-memory community leaderboard (survives inside Discord's proxy without CORS/404 issues)
const leaderboard = new Map(); // playerName -> { wins, games, lastGame }

app.get("/api/leaderboard", (_req, res) => {
  const list = Array.from(leaderboard.entries())
    .map(([name, stats]) => ({ name, ...stats }))
    .sort((a, b) => b.wins - a.wins || a.games - b.games);
  res.json(list);
});

app.post("/api/leaderboard", (req, res) => {
  const { winnerName, loserName, gameType } = req.body || {};
  const gameLabel = gameType ? gameType.charAt(0).toUpperCase() + gameType.slice(1) : "Battleship";
  if (winnerName && typeof winnerName === "string") {
    const cleanWinner = winnerName.trim().slice(0, 24);
    if (cleanWinner) {
      const entry = leaderboard.get(cleanWinner) || { wins: 0, games: 0, lastGame: gameLabel };
      entry.wins += 1;
      entry.games += 1;
      entry.lastGame = gameLabel;
      leaderboard.set(cleanWinner, entry);
    }
  }
  if (loserName && typeof loserName === "string") {
    const cleanLoser = loserName.trim().slice(0, 24);
    if (cleanLoser) {
      const entry = leaderboard.get(cleanLoser) || { wins: 0, games: 0, lastGame: gameLabel };
      entry.games += 1;
      entry.lastGame = gameLabel;
      leaderboard.set(cleanLoser, entry);
    }
  }
  res.json({ ok: true });
});

// HTTP fallback for Discord Activities if /socket.io/socket.io.js is blocked
app.get("/api/room/:roomId", (req, res) => {
  const room = getRoom(req.params.roomId);
  const playerId = req.query.playerId || null;
  const playerName = (req.query.playerName || "").trim().slice(0, 24) || null;
  if (req.query.gameType) room.gameType = req.query.gameType;
  if (playerId) {
    if (!room.httpSeen) room.httpSeen = new Map();
    room.httpSeen.set(playerId, Date.now());
    if (playerName) room.playerNames.set(playerId, playerName);
  }
  const onlineCount = pruneRoom(room);

  let seat = "spectator";
  if (playerId) {
    if (!room.p1Id || room.p1Id === playerId) {
      room.p1Id = playerId;
      room.p1Name = playerName || room.playerNames.get(playerId) || room.p1Name || "Player 1";
      seat = "p1";
    } else if (!room.p2Id || room.p2Id === playerId) {
      room.p2Id = playerId;
      room.p2Name = playerName || room.playerNames.get(playerId) || room.p2Name || "Player 2";
      seat = "p2";
    }
  }
  if (room.state) {
    room.state.p1Id = room.p1Id;
    room.state.p2Id = room.p2Id;
    room.state.p1Name = room.p1Name;
    room.state.p2Name = room.p2Name;
  }
  res.json({ seat, state: room.state, online: onlineCount, p1Name: room.p1Name, p2Name: room.p2Name });
});

app.post("/api/room/:roomId", (req, res) => {
  const room = getRoom(req.params.roomId);
  const { state, gameType } = req.body || {};
  if (gameType) room.gameType = gameType;
  if (state) {
    room.state = {
      ...state,
      p1Id: room.p1Id || state.p1Id || null,
      p2Id: room.p2Id || state.p2Id || null,
      p1Name: room.p1Name || state.p1Name || null,
      p2Name: room.p2Name || state.p2Name || null
    };
    io.to(req.params.roomId).emit("state-update", room.state);
  }
  res.json({ ok: true });
});

io.on("connection", (socket) => {
  let currentRoomId = null;
  let currentPlayerId = null;

  socket.on("join-room", ({ roomId, gameType, playerId, playerName }) => {
    if (!roomId) return;
    currentRoomId = roomId;
    currentPlayerId = playerId || socket.id;
    const cleanName = (playerName || "").trim().slice(0, 24) || null;
    socket.join(roomId);

    const room = getRoom(roomId);
    if (gameType) room.gameType = gameType;
    room.online.add(socket.id);
    if (cleanName) room.playerNames.set(currentPlayerId, cleanName);

    // Assign P1 / P2 seats persistently by playerId
    let seat = "spectator";
    if (!room.p1Id || room.p1Id === currentPlayerId) {
      room.p1Id = currentPlayerId;
      room.p1Name = cleanName || room.playerNames.get(currentPlayerId) || room.p1Name || "Player 1";
      seat = "p1";
    } else if (!room.p2Id || room.p2Id === currentPlayerId) {
      room.p2Id = currentPlayerId;
      room.p2Name = cleanName || room.playerNames.get(currentPlayerId) || room.p2Name || "Player 2";
      seat = "p2";
    }

    socket.emit("room-init", {
      seat,
      state: room.state,
      online: room.online.size,
      p1Name: room.p1Name,
      p2Name: room.p2Name
    });

    io.to(roomId).emit("presence", { online: room.online.size });
  });

  socket.on("state-update", (state) => {
    if (!currentRoomId || !state) return;
    const room = getRoom(currentRoomId);
    room.state = state;
    socket.to(currentRoomId).emit("state-update", state);
  });

  socket.on("disconnect", () => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;
    room.online.delete(socket.id);
    io.to(currentRoomId).emit("presence", { online: room.online.size });
  });
});

// ------------------------------------------------------------------
// 2. DISCORD SLASH COMMAND BOT (/play)
// ------------------------------------------------------------------
const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const BASE_URL = (process.env.BASE_URL || "http://localhost:3000").replace(/\/+$/, "") + "/";

const GAMES = {
  battleship: { name: "Battleship", emoji: "🚢", file: "battleship.html" },
  connect4: { name: "Connect Four", emoji: "🔴", file: "connect4.html" },
  wordguess: { name: "Word Guess", emoji: "🔤", file: "wordguess.html" },
  tictactoe: { name: "Tic-Tac-Toe", emoji: "❌", file: "tictactoe.html" },
  checkers: { name: "Checkers", emoji: "♟️", file: "checkers.html" },
  rps: { name: "Rock Paper Scissors", emoji: "✊", file: "rps.html" },
  memory: { name: "Memory Match", emoji: "🃏", file: "memory.html" },
  minesweeper: { name: "Minesweeper", emoji: "💣", file: "minesweeper.html" },
  uno: { name: "UNO (2–4 Players)", emoji: "🃏", file: "uno.html" },
  blackjack: { name: "Blackjack (21)", emoji: "🎰", file: "blackjack.html" },
  snakes: { name: "Snakes & Ladders", emoji: "🐍", file: "snakes.html" },
  dots: { name: "Dots & Boxes", emoji: "🔲", file: "dots.html" }
};

const playCommand = new SlashCommandBuilder()
  .setName("play")
  .setDescription("Launch a multiplayer game for the server!")
  .addStringOption((option) =>
    option
      .setName("game")
      .setDescription("Which game do you want to play?")
      .setRequired(true)
      .addChoices(
        ...Object.entries(GAMES).map(([key, info]) => ({
          name: `${info.emoji} ${info.name}`,
          value: key
        }))
      )
  );

if (DISCORD_BOT_TOKEN) {
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  client.once("clientReady", async () => {
    console.log(`✅ Bot logged in as ${client.user.tag}`);
    try {
      // Uses create() instead of bulk put() so Discord's Activity Entry Point command is preserved
      await client.application.commands.create(playCommand.toJSON());
      console.log("✅ /play command registered!");
    } catch (err) {
      console.error("Failed to register /play command:", err);
    }
  });

  client.on("interactionCreate", async (interaction) => {
    if (interaction.isChatInputCommand() && interaction.commandName === "play") {
      const key = interaction.options.getString("game");
      const game = GAMES[key];
      if (!game) return;

      const roomId = `ch-${interaction.channelId}`;

      const embed = new EmbedBuilder()
        .setColor(0xff8422)
        .setTitle(`${game.emoji} ${game.name}`)
        .setDescription(
          `**${interaction.user.username}** started a game of **${game.name}**!\n\nClick below to **play or spectate live inside Discord**.`
        )
        .setFooter({ text: `Room: ${roomId}` });

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`launch_${key}`)
          .setLabel(`Play / Spectate ${game.name}`)
          .setEmoji(game.emoji)
          .setStyle(ButtonStyle.Primary)
      );

      await interaction.reply({ embeds: [embed], components: [row] });
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith("launch_")) {
      try {
        // Opens the Activity directly inside Discord for players & spectators
        await interaction.launchActivity();
      } catch (err) {
        console.error("Failed to launch Discord Activity:", err);
        await interaction.reply({
          content:
            "⚠️ Could not launch the game inside Discord right now. Please try again in a moment!",
          ephemeral: true
        });
      }
    }
  });

  client.login(DISCORD_BOT_TOKEN).catch((err) => {
    console.error("Discord login failed:", err);
  });
} else {
  console.log("⚠️ Set DISCORD_BOT_TOKEN in Railway Variables to enable the /play bot.");
}

// ------------------------------------------------------------------
// 3. START SERVER
// ------------------------------------------------------------------
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`✅ Game Hub running at ${BASE_URL} (port ${PORT})`);
});
