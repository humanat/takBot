const Discord = require("discord.js");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { compressToEncodedURIComponent } = require("lz-string");
const { TPStoCanvas, parseTPS } = require("./TPS-Ninja/src");
const { Ply } = require("./TPS-Ninja/src/Ply");
const paths = require("./paths");
const { emitGameChanged } = require("./events");

// Constants
// Board position fields getGameData derives from the tps files; never stored.
const DERIVED_GAME_FIELDS = ["tps", "hl", "turnMarker", "moveNumber", "before"];
const DELETE_TIMER_MS = 864e5;
// When the bot restarts and finds an inactive reminder that came due while it
// was offline, wait this base delay (plus a random stagger) before firing,
// rather than bursting all overdue reminders the instant we reconnect.
const REMINDER_STARTUP_GRACE_MS = 6e4; // 1 minute
const REMINDER_STARTUP_JITTER_MS = 3e5; // up to 5 minutes of stagger
const INACTIVE_MESSAGES = [
  "It's been a while since your last move. Please take your turn soon, @player.",
  "Ready to jump back in, @player? The game is waiting for your move!",
  "Hey, @player. Just wanted to let you know it's still your turn.",
  "@player the game awaits your next move. What are you gonna do?",
  "Hey @player, we're eager to see your next move. You got this!",
  "Hope all is well, @player! It's your turn when you're ready.",
  "@player, the game needs you! Make your move when you can.",
  "Still thinking, @player? Don't stress it, just have fun!",
  "Long time no see, @player! Don't forget, it's your turn.",
  "The game's still here, @player! It's your turn to play.",
  "@player, time to pick up where we left off! Your move.",
  "@player, it's your turn! Let's keep the game rolling.",
  "Just a friendly reminder, @player: it's your turn!",
  "We've missed you, @player! Time to make your move.",
  "Hey @player, we've been waiting! It's your turn.",
  "It's your turn, @player! What's your next move?",
  "Your turn, @player! Let's see what you've got.",
  "@player, it's your turn. Ready to make a move?",
  "Don't forget, @player, it's your turn now!",
];

// Persisting variables

let client;
const defaultTheme = "discord";
const deleteTimers = {};
const inactiveTimers = {};
const reminderTimers = {};

// Non-exported functions

function tagDateTime() {
  const pad = (num) => {
    return (num < 9 ? "0" : "") + num;
  };
  const now = new Date();
  return (
    `[Date "${now.getUTCFullYear()}.${pad(now.getUTCMonth() + 1)}.${pad(
      now.getUTCDate(),
    )}"]\n` +
    `[Time "${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(
      now.getUTCSeconds(),
    )}"]\n`
  );
}

function getLastFilename(msg) {
  let tpsDir = path.join(
    paths.channelDir(msg.channelId || msg.channel.id),
    "tps",
  );
  if (!fs.existsSync(tpsDir)) {
    return false;
  }
  let files = fs.readdirSync(tpsDir);
  files.sort();
  return files && files.length
    ? path.join(tpsDir, files[files.length - 1])
    : false;
}

function createTimer(timer, channelId) {
  const { type, timestamp } = timer;
  const timersDir = path.join(paths.channelDir(channelId), "timers");
  const timerPath = path.join(
    timersDir,
    type === "reminder" ? `${type}.${timestamp}.json` : `${type}.json`,
  );
  try {
    fs.mkdirSync(timersDir, { recursive: true });
    fs.writeFileSync(timerPath, JSON.stringify(timer));
    module.exports.setTimer(timer, channelId);
  } catch (err) {
    console.error(`Failed to save timer ${timerPath}:`, err);
  }
}

function clearTimer(type, channelId, timestamp) {
  const timerDir = path.join(paths.channelDir(channelId), "timers");
  let timerId;
  let filePath;
  switch (type) {
    case "delete":
      timerId = deleteTimers[channelId];
      if (timerId) {
        clearTimeout(timerId);
        delete deleteTimers[channelId];
      }
      filePath = path.join(timerDir, `${type}.json`);
      break;
    case "inactive":
      timerId = inactiveTimers[channelId];
      if (timerId) {
        clearTimeout(timerId);
        delete inactiveTimers[channelId];
      }
      filePath = path.join(timerDir, `${type}.json`);
      break;
    case "reminder":
      timerId = reminderTimers[`${channelId}.${timestamp}`];
      if (timerId) {
        clearTimeout(timerId);
        delete reminderTimers[`${channelId}.${timestamp}`];
      }
      filePath = path.join(timerDir, `${type}.${timestamp}.json`);
      break;
  }
  if (filePath) {
    try {
      fs.unlinkSync(filePath);
    } catch (err) {
      // Assume file doesn't exist
    }
  }
}

function getInactiveMessage(playerId, seed, index) {
  const messages = shuffle(INACTIVE_MESSAGES, seed);
  return messages[index % messages.length].replace("@player", `<@${playerId}>`);
}

function shuffle(array, seed) {
  array = array.concat();
  let m = array.length;
  let i;

  while (m) {
    i = Math.floor(seedRandom(seed) * m--);
    [array[m], array[i]] = [array[i], array[m]];
    ++seed;
  }

  return array;
}

function seedRandom(seed) {
  var x = Math.sin(seed++) * 1e4;
  return x - Math.floor(x);
}

Ply.prototype.toString = function () {
  let minDistribution, minPieceCount;
  if (this.movement) {
    this.specialPiece = "";
    minDistribution =
      this.pieceCount === this.distribution ? "" : this.distribution;
    minPieceCount = this.pieceCount === "1" ? "" : this.pieceCount;
  }
  return (
    (minPieceCount || "") +
    (this.specialPiece || "") +
    this.column +
    this.row +
    (this.direction || "") +
    (minDistribution || "") +
    (this.wallSmash || "") +
    (this.evalText || "")
  );
};

// Set while a mirror is running, so messages can point at the game in the app
let liveLinkFor = null;
// The app's address, while a mirror with one is running
let appUrl = null;

// The pieces each player has by board size, as TPS-Ninja counts them
const PIECE_COUNTS = {
  3: [10, 0],
  4: [15, 0],
  5: [21, 1],
  6: [30, 1],
  7: [40, 2],
  8: [50, 2],
};
const OPENING_NAMES = {
  swap: "Swap",
  "no-swap": "No Swap",
  "no-edge swap": "No-Edge Swap",
  "double black stack": "Double Black Stack",
};

const REMINDER_SUMMARIES = {
  [-1]: "no reminders",
  1728e5: "reminder every 2 days",
  2592e5: "reminder every 3 days",
  6048e5: "reminder every week",
};

// Exported functions

module.exports = {
  // What a channel is drawn in until it's given a theme
  defaultTheme,
  // /tak's openings, by stored value
  OPENING_NAMES,

  createClient() {
    client = new Discord.Client({
      intents: [
        Discord.GatewayIntentBits.Guilds,
        Discord.GatewayIntentBits.GuildMessages,
        Discord.GatewayIntentBits.MessageContent,
      ],
      // Without these, the mirror never hears of an edit or deletion of a
      // message sent before takBot started
      partials: [Discord.Partials.Message, Discord.Partials.Channel],
    });
    return client;
  },

  // Helper functions

  parsePly(cmd) {
    if (typeof cmd !== "string") return null;
    cmd = cmd.trim();
    const match = cmd.match(
      /^(\d)?([CcSs])?([a-hA-H])([1-8])(([<>+-])([1-8]+)?\*?)?['"’”?!]*/i,
    );
    if (!match) return null;
    const ply = match[0];
    let rest = cmd.substring(ply.length).trim();
    const comments = [];
    while (rest.length) {
      if (rest[0] !== "{") return null;
      const end = rest.indexOf("}");
      if (end === -1) return null;
      comments.push(rest.substring(1, end).trim());
      rest = rest.substring(end + 1).trim();
    }
    return { ply, comments };
  },

  validPly(cmd) {
    return !!module.exports.parsePly(cmd);
  },

  // Who acted, as plain text: a mention would ping them about their own act
  actorName(msg) {
    // A name written as a masked link would otherwise post as one
    return Discord.escapeMarkdown(msg.member?.displayName ?? "Someone", {
      maskedLink: true,
    });
  },

  // A remote action has no Discord message of its own to say who took it, so
  // its post says so, by plain name: a mention would look like a ping, and
  // bold shows as asterisks in a desktop notification. It pings only whoever's
  // turn it becomes: nobody when there is no next player, or when it's the
  // turn of whoever acted (an undo, or a game against oneself). The ids in
  // alsoPing are pinged too, and an actor among them is mentioned, as they
  // did nothing just now. `did` follows the actor's name, or is a function of
  // it giving the whole sentence. Other posts are left as they are.
  remotePost(msg, text, nextPlayerId, did, alsoPing = []) {
    if (!msg.isRemote) return { content: text };
    const name = alsoPing.includes(msg.author.id)
      ? `<@${msg.author.id}>`
      : module.exports.actorName(msg);
    const users = new Set(alsoPing);
    if (nextPlayerId && nextPlayerId !== msg.author.id) users.add(nextPlayerId);
    return {
      // A move needs no telling: the post reads as one typed in Discord does
      content: !did
        ? text
        : typeof did === "function"
          ? `${did(name)} ${text}`
          : `${name} ${did} ${text}`,
      allowedMentions: { users: [...users] },
    };
  },

  // A game's options in one line: the board size, then whatever differs from
  // the defaults. Only safe on params prepareGame has accepted.
  gameSummary(params) {
    const { tps, komi, color, opening, inactiveInterval } = params;
    const size = (tps && parseTPS(tps).size) || params.size || 6;
    const parts = [`${size}x${size}`];
    if (komi) parts.push(`komi ${komi}`);
    if (color) parts.push(color);
    if (opening && opening !== "swap") parts.push(OPENING_NAMES[opening]);
    if (tps) parts.push("custom position");

    const standard = PIECE_COUNTS[size];
    const [white, black] = [1, 2].map((player) => [
      params[`flats${player}`] ?? params.flats ?? standard[0],
      params[`caps${player}`] ?? params.caps ?? standard[1],
    ]);
    if (white.join() !== black.join()) {
      parts.push(`white ${white.join("/")}`, `black ${black.join("/")}`);
    } else if (white.join() !== standard.join()) {
      const [flats, caps] = white;
      parts.push(`${flats} flats`, `${caps} ${caps === 1 ? "cap" : "caps"}`);
    }

    const reminder = REMINDER_SUMMARIES[inactiveInterval];
    if (reminder) parts.push(reminder);
    if (params.scratchboard === false) parts.push("no scratch board");
    if (params.blind) parts.push("blind");
    return parts.join(", ");
  },

  async handleMove(msg, raw) {
    const gameData =
      module.exports.isGameOngoing(msg) && module.exports.getGameData(msg);
    if (!gameData) {
      return msg.isRemote
        ? module.exports.sendMessage(
            msg,
            "There is no ongoing game in this channel.",
            true,
          )
        : undefined;
    }

    if (!module.exports.isPlayer(msg.author.id, gameData)) {
      return msg.isRemote
        ? module.exports.sendMessage(msg, "This isn't your game.", true)
        : undefined;
    }

    if (
      (gameData.turnMarker === "1" && msg.author.id != gameData.player1Id) ||
      (gameData.turnMarker === "2" && msg.author.id != gameData.player2Id)
    ) {
      return module.exports.sendMessage(
        msg,
        "You are not the active player.",
        true,
      );
    }

    const parsed = module.exports.parsePly(raw);
    if (!parsed) {
      return module.exports.sendMessage(msg, "Invalid move.", true);
    }
    let ply = parsed.ply;
    const comments = parsed.comments;

    let canvas;
    try {
      ply = new Ply(ply.replace("’", "'").replace("”", '"'));
      // In the No-Edge Swap opening, Player 1 can't place the opponent's
      // first flat on an edge of the board
      if (
        gameData.opening === "no-edge swap" &&
        (gameData.moveNumber || 1) === 1 &&
        (gameData.turnMarker || "1") === "1" &&
        !ply.movement &&
        [ply.x, ply.y].some((i) => i === 0 || i === gameData.size - 1)
      ) {
        return module.exports.sendMessage(
          msg,
          "Invalid move: in this opening, the first flat can't go on an edge.",
          true,
        );
      }
      ply = ply.toString();
      canvas = module.exports.drawBoard(
        gameData,
        module.exports.getTheme(msg),
        ply,
      );
    } catch (err) {
      if (!/^Invalid|stones remaining$/.test(err.message)) {
        console.error(err);
      }
      return module.exports.sendMessage(msg, "Invalid move.", true);
    }

    if (gameData.gameId) {
      module.exports.addPlyToPtnFile(gameData.gameId, ply, comments);
    }

    let nextPlayer = gameData.player1Id;
    if (gameData.turnMarker === "1") nextPlayer = gameData.player2Id;

    module.exports.clearDrawOffer(msg);

    if (!canvas.isGameEnd) {
      // Game is still in progress
      module.exports.saveGameData(msg, { tps: canvas.id, ply });
      emitGameChanged(msg.channelId || msg.channel.id, "move", gameData.gameId);
      const message = module.exports.getTurnMessage(
        gameData,
        canvas,
        ply,
        comments,
      );
      const { content, ...options } = module.exports.remotePost(
        msg,
        message,
        nextPlayer,
        null,
      );
      await module.exports.sendPngToDiscord(msg, canvas, content, options);

      module.exports.clearInactiveTimer(msg);
      module.exports.setInactiveTimer(msg, gameData, canvas);
    } else {
      // Game is over
      const result = canvas.id;
      module.exports.cleanupFiles(msg.channel.id);
      if (gameData.gameId) {
        module.exports.addToHistoryFile({
          gameId: gameData.gameId,
          player1: gameData.player1,
          player2: gameData.player2,
          komi: gameData.komi,
          opening: gameData.opening,
          result: result,
        });
      }
      emitGameChanged(msg.channelId || msg.channel.id, "end", gameData.gameId);
      const echoPly = module.exports.formatPlyForEcho(gameData, canvas, ply);
      const { content, ...options } = module.exports.remotePost(
        msg,
        `${echoPly} | GG <@${nextPlayer}>! Game Ended ${result}` +
          module.exports.formatComments(comments) +
          `\nHere's a link to the completed game:\nID: [${
            gameData.gameId
          }](${module.exports.getLink(gameData.gameId)})`,
        null,
        null,
      );
      const finalMessage = await module.exports.sendPngToDiscord(
        msg,
        canvas,
        content,
        options,
      );
      await module.exports.pinMessage(finalMessage);
      module.exports.clearInactiveTimer(msg);
      const timed = module.exports.setDeleteTimer(msg);
      // Its timer is written only once its notice is sent, which for a remote
      // caller must come before the channel's next action
      if (msg.isRemote) await timed.catch(console.error);
      // A rename can be held back for minutes, which a remote caller's next
      // action in the channel mustn't wait out
      const renamed = module.exports.renameChannel(msg, false);
      return msg.isRemote ? undefined : renamed;
    }
  },

  getPlies(gameId) {
    let ptn;
    let filePath = paths.ptnFile(gameId);
    try {
      ptn = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      if (!err.message.includes("no such file or directory")) {
        console.error(err);
      }
    }
    if (!ptn) {
      throw "Game not found";
    } else {
      return ptn;
    }
  },

  getLink(gameId) {
    return `<https://ptn.ninja/${compressToEncodedURIComponent(
      module.exports.getPlies(gameId),
    )}>`;
  },

  // Whether a game still being played, in any channel, has its scratch board
  // off. Once it ends, its link is given like any other game's.
  isScratchboardOff(gameId) {
    let channelIds;
    try {
      channelIds = fs.readdirSync(path.join(paths.getRoot(), "data"));
    } catch (err) {
      return false;
    }
    return channelIds.some((channelId) => {
      if (!module.exports.isGameOngoing({ channelId })) return false;
      const gameData = module.exports.getGameData({ channelId });
      return (
        !!gameData &&
        String(gameData.gameId) === String(gameId) &&
        gameData.scratchboard === false
      );
    });
  },

  setLiveLink(fn) {
    liveLinkFor = fn;
  },

  setAppUrl(url) {
    appUrl = url || null;
  },

  // "PTN Ninja", linked to the app where its address is known. The angle
  // brackets keep Discord from adding a preview of the site.
  appName() {
    return appUrl ? `[PTN Ninja](<${appUrl}>)` : "PTN Ninja";
  },

  // The URL of the game as it's played, or "" when there's none
  liveLink(channelId, gameId) {
    try {
      return liveLinkFor?.(channelId, gameId) || "";
    } catch (err) {
      console.error(err);
      return "";
    }
  },

  // A game's first board post, followed by its live link if it has one
  withLiveLink(message, channelId, gameId) {
    const url = module.exports.liveLink(channelId, gameId);
    return url ? `${message}\n[Play or watch on PTN Ninja](<${url}>)` : message;
  },

  getGameData(msg) {
    const channelDir = paths.channelDir(msg.channelId || msg.channel.id);
    const metaDir = path.join(channelDir, "meta");
    const tpsDir = path.join(channelDir, "tps");
    let data;

    try {
      // Get meta info
      data = JSON.parse(
        fs.readFileSync(path.join(metaDir, "game.json"), "utf8"),
      );
      // Older versions stored the derived fields here; never trust them.
      for (const key of DERIVED_GAME_FIELDS) delete data[key];
      // The option was once called allow-links, and stored under that name
      if (data.allowLinks === false) data.scratchboard = false;
      delete data.allowLinks;

      // Get the latest board state
      if (fs.existsSync(tpsDir)) {
        const files = fs.readdirSync(tpsDir).sort();
        const read = (file) =>
          fs.readFileSync(path.join(tpsDir, file), "utf8").split("\n");
        [data.tps, data.hl] = read(files[files.length - 1]);
        // The position the last move was played from, to draw it as played
        if (data.hl && files.length > 1) {
          [data.before] = read(files[files.length - 2]);
        }
        const parsedTPS = parseTPS(data.tps);
        data.turnMarker = String(parsedTPS.player);
        data.moveNumber = Number(parsedTPS.linenum);
      }
    } catch (err) {
      // On error we assume that the file doesn't exist
    }
    return data;
  },

  saveGameData(msg, { gameData, tps, ply }) {
    const channelDir = paths.channelDir(msg.channelId || msg.channel.id);
    const metaDir = path.join(channelDir, "meta");
    const tpsDir = path.join(channelDir, "tps");

    // Meta data. The board position (tps, hl, turnMarker, moveNumber) is
    // derived by getGameData from the tps files, so it never goes in here: a
    // stale copy would outlive the tps files and make a finished game look
    // like it was still in progress.
    if (gameData) {
      try {
        const stored = { ...gameData };
        for (const key of DERIVED_GAME_FIELDS) delete stored[key];
        fs.mkdirSync(metaDir, { recursive: true });
        fs.writeFileSync(
          path.join(metaDir, "game.json"),
          JSON.stringify(stored),
        );
      } catch (err) {
        console.error(err);
      }
    }

    // Board state: only when there is one to save (a draw offer has none)
    if (tps === undefined) return;
    let filename = Date.now() + crypto.randomBytes(2).toString("hex");
    while (filename.length < 19) {
      filename = "0" + filename;
    }
    if (ply) {
      tps += "\n" + ply;
    }
    try {
      fs.mkdirSync(tpsDir, { recursive: true });
      fs.writeFileSync(path.join(tpsDir, filename + ".tps"), tps);
    } catch (err) {
      console.error(err);
    }
  },

  clearDrawOffer(msg) {
    const metaPath = path.join(
      paths.channelDir(msg.channelId || msg.channel.id),
      "meta",
      "game.json",
    );
    try {
      if (!fs.existsSync(metaPath)) {
        return;
      }
      const data = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (data.drawOffer) {
        delete data.drawOffer;
        fs.writeFileSync(metaPath, JSON.stringify(data));
      }
    } catch (err) {
      console.error(err);
    }
  },

  isPlayer(playerId, gameData) {
    return playerId === gameData.player1Id || playerId === gameData.player2Id;
  },

  // The board preferences for a new game, as the options the board is drawn
  // with: whatever was given with the command, and for the rest, what the
  // channel's previous game used. Only departures from the defaults are kept.
  getBoardPrefs(given, previous) {
    previous = previous || {};
    const prefs = {};
    ["flatCounts", "stackCounts", "showRoads"].forEach((key) => {
      const value = given[key] ?? previous[key];
      if (value === false) prefs[key] = false;
    });
    const highlight =
      given.highlight ||
      (previous.hlPieces
        ? previous.hlSquares
          ? "both"
          : "pieces"
        : previous.hlSquares === false
          ? "none"
          : "squares");
    if (highlight === "pieces") {
      prefs.hlPieces = true;
    } else if (highlight === "both") {
      // TPS-Ninja takes hlPieces alone as instead of the squares
      prefs.hlPieces = true;
      prefs.hlSquares = true;
    } else if (highlight === "none") {
      prefs.hlSquares = false;
    }
    return prefs;
  },

  // The image is named for the last ply played in the position shown, as
  // <number><w|b>.png. With `ply`, gameData is the position before that move,
  // so it is the mover's own number and colour. Without, gameData is the
  // position to play from: after black's turn, white's move N was last; after
  // white's, black's move N-1. A position with no ply before it is 0w.
  boardImageName(gameData, hasPly) {
    const number = Number(gameData.moveNumber) || 0;
    const black = gameData.turnMarker === "2";
    if (hasPly) return `${number || 0}${black ? "b" : "w"}.png`;
    if (black) return number > 0 ? `${number}w.png` : "0w.png";
    return number > 1 ? `${number - 1}b.png` : "0w.png";
  },

  drawBoard(gameData, theme, ply) {
    // The current position, shown again (after an undo, or by /redraw), is
    // drawn as its last move was: played from the position before, so the
    // image has that move's marks ("!", "?") as it first did
    if (!ply && gameData.hl && gameData.before) {
      try {
        const before = parseTPS(gameData.before);
        const { before: _, hl, ...rest } = gameData;
        return module.exports.drawBoard(
          {
            ...rest,
            tps: gameData.before,
            turnMarker: String(before.player),
            moveNumber: Number(before.linenum),
          },
          theme,
          hl,
        );
      } catch (err) {
        // A position file that doesn't lead here: draw the position alone
      }
    }
    let moveNumber = gameData.moveNumber;
    if (!ply && gameData.hl && gameData.turnMarker === "1") {
      moveNumber -= 1;
    }
    let options = {
      ...gameData,
      // The renderer knows a no-edge swap only as a swap; handleMove holds
      // the first move to its rule
      opening: gameData.opening === "no-edge swap" ? "swap" : gameData.opening,
      moveNumber,
      theme,
      bgAlpha: 0,
      padding: false,
      font: "roboto",
    };
    if (ply) {
      options.ply = ply;
    }
    let canvas = TPStoCanvas(options);
    canvas.filename = module.exports.boardImageName(gameData, !!ply);
    canvas.komi = gameData.komi;
    canvas.blind = gameData.blind;
    return canvas;
  },

  getTheme(msg) {
    const metaDir = path.join(
      paths.channelDir(msg.channelId || msg.channel.id),
      "meta",
    );
    try {
      return (
        fs.readFileSync(path.join(metaDir, "theme"), "utf8") || defaultTheme
      );
    } catch (err) {
      if (!err.message.includes("no such file or directory")) {
        console.error(err);
      }
    }
    return defaultTheme;
  },

  setTheme(msg, theme) {
    const metaDir = path.join(
      paths.channelDir(msg.channelId || msg.channel.id),
      "meta",
    );
    try {
      if (typeof theme !== "string") {
        if (theme.id && theme.isBuildIn) {
          theme = theme.id;
        } else {
          theme = JSON.stringify(theme);
        }
      }
      fs.mkdirSync(metaDir, { recursive: true });
      fs.writeFileSync(path.join(metaDir, "theme"), theme);
      return true;
    } catch (err) {
      module.exports.sendMessage(
        msg,
        "Something went wrong when I tried to save the theme.",
        true,
      );
      console.error(err);
      return false;
    }
  },

  formatComments(comments) {
    if (!comments || !comments.length) return "";
    return (
      "\n" +
      comments
        .map((c) =>
          String(c)
            .split("\n")
            .map((line) => "> " + line)
            .join("\n"),
        )
        .join("\n")
    );
  },

  formatPlyForEcho(gameData, canvas, ply) {
    if (!ply) return ply;
    // For the Double Black Stack opening, echo Player 1's first move with a
    // leading piece count of 2 (e.g. "2a1") to reflect that two stones were
    // placed. Any other leading count the player typed (e.g. "3a1") is
    // silently rewritten to "2".
    if (
      gameData.opening === "double black stack" &&
      canvas.linenum === 1 &&
      canvas.player === 2 &&
      !/[<>+\-]/.test(ply)
    ) {
      return "2" + ply.replace(/^\d+/, "");
    }
    return ply;
  },

  getTurnMessage(gameData, canvas, ply = gameData.hl, comments) {
    const nextPlayer = gameData[`player${canvas.player}Id`];
    let message = `Your turn ${canvas.linenum}, <@${nextPlayer}>.`;
    if (ply) {
      const lastPlayer = canvas.player == 1 ? 2 : 1;
      const echoPly = module.exports.formatPlyForEcho(gameData, canvas, ply);
      message = echoPly + " | " + message;
      message += module.exports.formatComments(comments);
      if (/''|"/.test(ply)) {
        message += "\n*" + gameData[`player${lastPlayer}`];
        message += ply.includes("?")
          ? " thinks that might be"
          : " is pretty sure that's";
        message += " Tinuë.*";
      } else if (/'/.test(ply)) {
        message += "\n*Tak!*";
      }
    } else {
      message +=
        "\nType a valid move in [PTN](<https://ustak.org/portable-tak-notation/>) to play.";
    }
    return message;
  },

  deleteLastTurn(msg, gameData) {
    try {
      fs.unlinkSync(getLastFilename(msg));
      if (gameData.gameId) {
        let filePath = paths.ptnFile(gameData.gameId);
        let data = fs.readFileSync(filePath, "utf8");
        data = data.replace(/\s+$/, "");
        while (data.endsWith("}")) {
          const openIdx = data.lastIndexOf("{");
          if (openIdx === -1) break;
          data = data.substring(0, openIdx).replace(/\s+$/, "");
        }
        const sep = Math.max(data.lastIndexOf(" "), data.lastIndexOf("\n"));
        if (sep !== -1) {
          data = data.substring(0, sep);
        }
        fs.writeFileSync(filePath, data);
      }
    } catch (err) {
      console.error(err);
    }
  },

  renameChannel(msg, inProgress) {
    return msg.channel
      .setName(
        inProgress
          ? msg.channel.name.replace("-vs-", "-🆚-")
          : msg.channel.name.replace("-🆚-", "-vs-"),
      )
      .catch((err) => console.error(err));
  },

  isGameChannel(msg) {
    return fs.existsSync(
      path.join(
        paths.channelDir(msg.channelId || msg.channel.id),
        "meta",
        "game.json",
      ),
    );
  },

  isGameOngoing(msg) {
    return fs.existsSync(
      path.join(paths.channelDir(msg.channelId || msg.channel.id), "tps"),
    );
  },

  cleanupFiles(channelId, channelDeleted = false) {
    const channelDir = paths.channelDir(channelId);
    try {
      if (channelDeleted) {
        fs.rmSync(channelDir, { recursive: true, force: true });
      } else {
        if (!fs.existsSync(channelDir)) {
          return false;
        } else {
          return fs.rmSync(path.join(channelDir, "tps"), {
            recursive: true,
            force: true,
          });
        }
      }
      // Clean up timers
      if (channelId in deleteTimers) {
        clearTimer("delete", channelId);
      }
      if (channelId in inactiveTimers) {
        clearTimer("inactive", channelId);
      }
      Object.keys(reminderTimers).forEach((id) => {
        if (id.startsWith(channelId + ".")) {
          clearTimer("reminder", channelId, id.split(".")[1]);
        }
      });
    } catch (err) {
      console.error(err);
    }
  },

  createPtnFile(gameData) {
    const ptnDir = path.join(paths.getRoot(), "ptn");
    try {
      fs.mkdirSync(ptnDir, { recursive: true });
    } catch (err) {
      console.error(err);
    }

    let gameId = Date.now() + crypto.randomBytes(2).toString("hex");
    let filePath = path.join(ptnDir, `${gameId}.ptn`);
    let data =
      tagDateTime() +
      `[Site "https://github.com/humanat/takBot"]\n` +
      `[Player1 "${gameData.player1}"]\n` +
      `[Player2 "${gameData.player2}"]\n` +
      `[Size "${gameData.size}"]\n`;
    if (gameData.komi) {
      data += `[Komi "${gameData.komi}"]\n`;
    }
    if (gameData.opening != "swap") {
      data += `[Opening "${gameData.opening}"]\n`;
    }
    if (gameData.initialTPS) {
      data += `[TPS "${gameData.initialTPS}"]\n`;
    }
    for (const tag of ["caps", "flats", "caps1", "flats1", "caps2", "flats2"]) {
      if (gameData[tag] != null) {
        data += `[${tag} "${gameData[tag]}"]\n`;
      }
    }
    try {
      fs.writeFileSync(filePath, data);
    } catch (err) {
      console.error(err);
    }
    return gameId;
  },

  deletePtnFile(gameData) {
    if (!gameData || !gameData.gameId) {
      return false;
    }
    try {
      fs.unlinkSync(paths.ptnFile(gameData.gameId));
    } catch (err) {
      console.error(err);
    }
    return true;
  },

  addPlyToPtnFile(gameId, ply, comments = []) {
    const filePath = paths.ptnFile(gameId);
    try {
      let data = fs.readFileSync(filePath, "utf8");
      data += " " + ply;
      for (const comment of comments) {
        data += " {" + String(comment).replace(/[{}]/g, "") + "}";
      }
      fs.writeFileSync(filePath, data);
    } catch (err) {
      console.error(err);
    }
  },

  addToHistoryFile({ gameId, player1, player2, komi, opening, result }) {
    let historyFilename = paths.resultsFile();
    let ptnFilename = paths.ptnFile(gameId);
    let resultString = `${gameId}, ${player1}, ${player2}, ${komi}, ${opening}, ${result}\n`;
    try {
      fs.appendFileSync(historyFilename, resultString);
      // Update PTN
      let data = fs.readFileSync(ptnFilename, "utf8").replace(/\]\[/g, "]\n[");
      let lastTag = data.indexOf(/\]\s+[!\[]/) + 1;
      data =
        data.substring(0, lastTag) +
        tagDateTime() +
        `[Result "${result}"]\n` +
        data.substring(lastTag) +
        "\n" +
        result;
      fs.writeFileSync(ptnFilename, data);
    } catch (err) {
      console.error(err);
    }
  },

  getHistoryFromFile(page) {
    try {
      if (isNaN(page) || page < 1) {
        return;
      }
      let filename = paths.resultsFile();
      let gamesPerPage = 10;
      let history = fs.readFileSync(filename, "utf8");
      let historyArray = history.split("\n");
      let header = historyArray[0];
      historyArray.shift();
      while (historyArray[historyArray.length - 1] == "") {
        historyArray.pop();
      }
      let numPages = Math.ceil(historyArray.length / gamesPerPage);
      if (page > numPages) {
        return;
      }
      historyArray = historyArray.reverse();
      historyArray = historyArray.slice(
        (page - 1) * gamesPerPage,
        page * gamesPerPage,
      );
      history =
        `Page ${page} of ${numPages}\n\n${header}\n` + historyArray.join("\n");
      return history;
    } catch (err) {
      console.error(err);
    }
  },

  // A Discord channel or thread was deleted: forget its game files.
  removeChannelFolder(channel) {
    const gameData = module.exports.getGameData({ channel });
    const isOngoing = module.exports.isGameOngoing({ channel });
    if (gameData) {
      module.exports.cleanupFiles(channel.id, true);
      if (isOngoing) {
        module.exports.deletePtnFile(gameData);
      }
      emitGameChanged(channel.id, "channelDeleted", gameData.gameId);
    }
  },

  async handleDelete(msg, playerId) {
    const channel = msg.channel;
    if (!channel) {
      console.log("Channel not found:", channel.id);
      return;
    }
    if (module.exports.isGameOngoing(msg)) {
      return module.exports.sendMessage(
        msg,
        "There is an ongoing game in this channel! If you're sure you about this, please use `/end` first, then try again.",
        true,
      );
    } else {
      if (!module.exports.isGameChannel(msg)) {
        return module.exports.sendMessage(
          msg,
          "I can't delete this channel.",
          true,
        );
      } else {
        try {
          await module.exports.sendMessage(
            msg,
            "Deleting channel. Please be patient, as this sometimes takes a while.",
            true,
          );
          return channel.delete();
        } catch (err) {
          console.error(err);
          return module.exports.sendMessage(
            msg,
            "Sorry, I wasn't able to delete the channel; something went wrong.",
            true,
          );
        }
      }
    }
  },

  async setTimer(timer, channelId) {
    let { type, timestamp, playerId, interval, seed, index } = timer;
    let channel;
    try {
      channel = await client.channels.fetch(channelId);
    } catch (err) {
      console.log("Channel not found:", channelId);
      return false;
    }
    let delay = timestamp * 1e3 - new Date().getTime();
    switch (type) {
      case "delete":
        if (deleteTimers[channelId]) {
          clearTimeout(deleteTimers[channelId]);
        }
        deleteTimers[channelId] = setTimeout(
          module.exports.handleDelete,
          delay,
          { channel },
          playerId,
        );
        break;
      case "inactive":
        if (!seed) {
          seed = Math.random() * 1e4;
        }
        if (!index) {
          index = 0;
        }
        if (!interval) {
          interval = DELETE_TIMER_MS;
        }
        if (delay <= 0) {
          // The scheduled time already passed (e.g. the bot was offline), so
          // the player is genuinely overdue. Fire soon, after a short
          // staggered grace delay, rather than bursting all overdue reminders
          // the instant we reconnect. The normal cadence resumes afterward.
          delay =
            REMINDER_STARTUP_GRACE_MS +
            Math.floor(Math.random() * REMINDER_STARTUP_JITTER_MS);
        }
        if (inactiveTimers[channelId]) {
          clearTimeout(inactiveTimers[channelId]);
        }
        inactiveTimers[channelId] = setTimeout(() => {
          module.exports.sendMessage(
            { channel },
            getInactiveMessage(playerId, seed, index),
            true,
          );
          if (!interval) {
            interval = DELETE_TIMER_MS;
          }
          timestamp = Math.round((new Date().getTime() + interval) / 1e3);
          index = (index + 1) % INACTIVE_MESSAGES.length;
          createTimer(
            { type, timestamp, playerId, interval, seed, index },
            channelId,
          );
        }, delay);
        break;
      case "reminder":
        reminderTimers[`${channelId}.${timestamp}`] = setTimeout(() => {
          module.exports.sendMessage(
            { channel },
            `Hey <@${playerId}>, you wanted me to remind you about this channel.`,
            true,
          );
          clearTimer(type, channelId, timestamp);
        }, delay);
        break;
    }
    return true;
  },

  async setDeleteTimer(msg) {
    const delay = DELETE_TIMER_MS;
    const timestamp = Math.round((new Date().getTime() + delay) / 1e3);
    const notice = `This channel will self-destruct <t:${timestamp}:R> unless a new game is started (e.g. via \`/rematch\`).`;
    await msg.channel.send(
      msg.isRemote
        ? { content: notice, allowedMentions: { users: [] } }
        : notice,
    );
    createTimer(
      {
        type: "delete",
        timestamp,
        playerId: msg.author ? msg.author.id : msg.member.id,
      },
      msg.channelId || msg.channel.id,
    );
  },

  clearDeleteTimer(msg) {
    clearTimer("delete", msg.channelId || msg.channel.id);
  },

  setInactiveTimer(msg, gameData, canvas) {
    const interval = gameData.inactiveInterval || DELETE_TIMER_MS;
    if (interval < 0) {
      // Reminders disabled
      return;
    }
    const timestamp = Math.round((new Date().getTime() + interval) / 1e3);
    createTimer(
      {
        type: "inactive",
        timestamp,
        playerId: gameData[`player${canvas.player}Id`],
        interval,
      },
      msg.channelId || msg.channel.id,
    );
  },

  clearInactiveTimer(msg) {
    clearTimer("inactive", msg.channelId || msg.channel.id);
  },

  async setReminder(msg, delay) {
    const timestamp = Math.round((new Date().getTime() + delay) / 1e3);
    await module.exports.sendMessage(
      msg,
      `OK, I will ping you in this channel <t:${timestamp}:R>.`,
    );
    createTimer(
      {
        type: "reminder",
        timestamp,
        playerId: msg.author ? msg.author.id : msg.member.id,
      },
      msg.channelId || msg.channel.id,
    );
  },

  // Functions to send to Discord

  async sendPngToDiscord(msg, canvas, message, extra) {
    const files = [];
    if (!canvas.blind) {
      files.push(
        new Discord.AttachmentBuilder(canvas.toBuffer(), {
          name: canvas.filename,
          description: `${canvas.id} ${canvas.komi}`,
        }),
      );
    }

    try {
      const content = {
        content: message,
        files,
        ...extra,
      };
      if (module.exports.isInteraction(msg)) {
        await msg.reply(content);
        return await msg.fetchReply();
      }
      // A typed message, a reply to one included, or a remote caller
      return await msg.channel.send(content);
    } catch (err) {
      console.error(err);
    }
  },

  async sendMessage(msg, content, ephemeral = false, options) {
    try {
      if (msg.isRemote && ephemeral) {
        if (!msg.rejection) msg.rejection = content;
        return;
      }
      const isReply = msg.reply && !msg.replied && !msg.deferred;
      const payload =
        typeof content == "string" && content.length <= 2000
          ? content
          : "I wanted to send a message but it was too long 😢";
      if (isReply) {
        const reply = await msg.reply({ content: payload, ephemeral });
        return module.exports.isInteraction(msg)
          ? await msg.fetchReply()
          : reply;
      }
      return await msg.channel.send(
        options?.allowedMentions ? { content: payload, ...options } : payload,
      );
    } catch (err) {
      console.error(err);
    }
  },

  // A slash command interaction, which can be answered with reply() and then
  // fetchReply(). A Message also has reply() (and a type of 19 when it is a
  // reply to another message), but only an interaction has fetchReply().
  isInteraction(msg) {
    return typeof msg.fetchReply === "function";
  },

  async pinMessage(message) {
    if (!message || typeof message.pin !== "function") return;
    try {
      await message.pin();
    } catch (err) {
      console.error("Failed to pin message:", err);
    }
  },

  async sendHelp(msg) {
    let help = fs.readFileSync(path.join(__dirname, "USAGE.md"), "utf8");
    help = help.substring(help.indexOf("\n") + 1);
    return module.exports.sendMessage(msg, help, true);
  },
};
