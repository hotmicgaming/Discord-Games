const express = require("express");
const http = require("http");
const path = require("path");
const { Server } = require("socket.io");
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder
} = require("discord.js");

const PORT = process.env.PORT || 3000;
const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID || "1587947695883030693";
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, "");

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

// 1. Web Server + Socket.IO Real-Time Rooms
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

// Serve all your existing HTML files (index.html, battleship.html, etc.)
app.use(express.static(path.join(__dirname)));

// In-memory rooms (survives players leaving and rejoining)
const rooms = {};

io.on("connection", (socket) => {
  socket.on("join-room", ({ roomId, gameType, playerId }) => {
    socket.join(roomId);
    if (!rooms[roomId]) {
      rooms[roomId] = { gameType, state: null, seats: { p1: null, p2: null }, players: new Set() };
    }
    const room = rooms[roomId];
    room.players.add(socket.id);

    // Assign P1 / P2 / Spectator automatically
    if (!room.seats.p1) room.seats.p1 = playerId;
    else if (!room.seats.p2 && room.seats.p1 !== playerId) room.seats.p2 = playerId;

    const seat =
      room.seats.p1 === playerId ? "p1" :
      room.seats.p2 === playerId ? "p2" : "spectator";

    socket.emit("room-init", { seat, state: room.state, online: room.players.size });
    io.to(roomId).emit("presence", { online: room.players.size });

    socket.on("state-update", (newState) => {
      room.state = newState;
      socket.to(roomId).emit("state-update", newState);
    });

    socket.on("disconnect", () => {
      room.players.delete(socket.id);
      io.to(roomId).emit("presence", { online: room.players.size });
    });
  });
});

server.listen(PORT, () => console.log(`✅ Game Hub running at ${BASE_URL}`));

// 2. Discord /play Bot
if (DISCORD_BOT_TOKEN) {
  const playCommand = new SlashCommandBuilder()
    .setName("play")
    .setDescription("Launch a multiplayer game for the server!")
    .addStringOption((option) =>
      option
        .setName("game")
        .setDescription("Which game do you want to play?")
        .setRequired(true)
        .addChoices(...Object.entries(GAMES).map(([value, g]) => ({ name: `${g.emoji} ${g.name}`, value })))
    );

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  client.once("ready", async () => {
    console.log(`✅ Bot logged in as ${client.user.tag}`);
    const rest = new REST({ version: "10" }).setToken(DISCORD_BOT_TOKEN);
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: [playCommand.toJSON()] });
    console.log("✅ /play command registered!");
  });

  client.on("interactionCreate", async (interaction) => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== "play") return;
    const game = GAMES[interaction.options.getString("game")];
    if (!game) return;

    const roomId = `ch-${interaction.channelId}-${Date.now().toString(36)}`;
    const url = `${BASE_URL}/${game.file}?room=${encodeURIComponent(roomId)}`;

    const embed = new EmbedBuilder()
      .setColor(0xff8422)
      .setTitle(`${game.emoji} ${game.name}`)
      .setDescription(`**${interaction.user.username}** started a match!\nClick below to join **Room ${roomId.slice(-5)}**.`);

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setLabel(`Join ${game.name}`).setEmoji(game.emoji).setStyle(ButtonStyle.Link).setURL(url)
    );

    await interaction.reply({ embeds: [embed], components: [row] });
  });

  client.login(DISCORD_BOT_TOKEN);
} else {
  console.log("⚠️ Set DISCORD_BOT_TOKEN in Environment Variables to turn on the /play bot.");
}
