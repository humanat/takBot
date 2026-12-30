// Mirrors the chat of a game's channel into Firestore, as it happens. takBot is
// the only writer. Which game a message belongs to, and what it says, are read
// when it arrives, so a write that is retried stores what was true then.
const fs = require("fs");
const path = require("path");
const paths = require("../paths");
const util = require("../util");
const { isHiddenWhileOngoing } = require("./build");
const { resolveDiscord } = require("./discord");
const { parsePtn } = require("./ptn");
const { createQueue } = require("./queue");

// Default and Reply
const CHAT_TYPES = [0, 19];
const MAX_TEXT_LENGTH = 4000;
const MAX_WAITING = 500;
const DROP_REPORT_MS = 60e3;

// A message's words and attachments as they're stored
function storedText(msg) {
  const content = (msg.cleanContent ?? "").replace(/<a?:(\w+):\d+>/g, ":$1:");
  const urls = [...(msg.attachments?.values() ?? [])].map(({ url }) => url);
  return [content, ...urls]
    .filter(Boolean)
    .join("\n")
    .trim()
    .slice(0, MAX_TEXT_LENGTH);
}

// Whether the message is one a person typed to the channel
const isFromPerson = (msg) =>
  !msg.author?.bot && !msg.webhookId && CHAT_TYPES.includes(msg.type);

// The text to store, or "" when the message isn't chat
function chatText(msg) {
  if (!isFromPerson(msg)) return "";
  // Moves and the old commands, as bot.js tells them
  const content = (msg.content ?? "").trim();
  if (util.validPly(content) || /^!(tak|rng)/i.test(content)) return "";
  return storedText(msg);
}

function avatarOf(msg) {
  try {
    return (msg.member ?? msg.author).displayAvatarURL({ size: 128 });
  } catch {
    return null;
  }
}

const authorOf = (msg) => ({
  discordId: msg.author.id,
  name: msg.member?.displayName ?? msg.author.username,
  avatar: avatarOf(msg),
});

// Keep the newest id mirrored in the channel, for catching up from
function raiseLastId(channelId, id) {
  const file = path.join(paths.channelDir(channelId), "meta", "chat.json");
  let lastId;
  try {
    lastId = BigInt(JSON.parse(fs.readFileSync(file, "utf8")).lastId);
  } catch {
    // Absent or damaged: it's written afresh
  }
  if (lastId !== undefined && lastId >= BigInt(id)) return;
  try {
    // Never makes the folder: the channel may have been deleted
    fs.writeFileSync(file, JSON.stringify({ lastId: id }));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

function createChat({
  store,
  config,
  client,
  onError = console.error,
  setTimeout,
}) {
  let isStopped = false;
  let lastDropReport = -Infinity;
  // The messages still to be written, by id, so that an edit can change one
  // that isn't stored yet: promises of documents
  const unwritten = new Map();

  function report(err) {
    try {
      onError(err);
    } catch {
      // Nowhere left to report it
    }
  }

  const queue = createQueue({
    async run(job) {
      if (!isStopped) await job();
    },
    maxKeys: MAX_WAITING,
    onDrop(id) {
      unwritten.delete(id);
      if (Date.now() - lastDropReport < DROP_REPORT_MS) return;
      lastDropReport = Date.now();
      report(new Error("The chat queue is full: dropping the oldest messages"));
    },
    setTimeout,
    onError: report,
  });

  // The game the channel's chat belongs to now, or null
  async function gameOf(channelId) {
    // Looked for first, so that Discord is only asked about game channels
    if (!util.getGameData({ channelId })?.gameId) return null;
    const discord = await resolveDiscord(client, channelId, report);
    if (!discord || !Object.hasOwn(config.guilds, discord.guildId)) return null;

    const gameData = util.getGameData({ channelId });
    const gameId = gameData?.gameId;
    if (!gameId) return null;
    if (util.isGameOngoing({ channelId }) && isHiddenWhileOngoing(gameData)) {
      return null;
    }
    try {
      const ptn = fs.readFileSync(paths.ptnFile(gameId), "utf8");
      return { gameId, plyIndex: parsePtn(ptn).plies.length };
    } catch (err) {
      if (err.code !== "ENOENT") report(err);
      return null;
    }
  }

  function write(id, document) {
    unwritten.set(id, document);
    queue.push(id, async () => {
      const message = await document;
      if (message) {
        await store.writeChat(id, message);
        if (message.via === "discord") {
          try {
            raiseLastId(message.channelId, id);
          } catch (err) {
            // The message is stored, so there's nothing to retry
            report(err);
          }
        }
      }
      if (unwritten.get(id) === document) unwritten.delete(id);
    });
  }

  function remove(id) {
    unwritten.delete(id);
    queue.push(id, () => store.deleteChat([id]));
  }

  // Reads all it needs of the message before returning
  function create(msg, { text, author, via }) {
    const { channelId } = msg;
    const message = {
      channelId,
      ...author,
      text,
      createdAt: new Date(msg.createdTimestamp),
      editedAt: null,
      via,
    };
    const document = gameOf(channelId)
      .then((game) => game && { ...message, ...game })
      .catch((err) => {
        report(err);
        return null;
      });
    write(msg.id, document);
  }

  // Another server's messages are no concern of the store's
  const isElsewhere = (msg) =>
    !!msg.guildId && !Object.hasOwn(config.guilds, msg.guildId);

  // A handler that never throws, and does nothing once stopped
  const safely =
    (handler) =>
    (...args) => {
      if (isStopped) return;
      try {
        handler(...args);
      } catch (err) {
        report(err);
      }
    };

  function deleted(msg) {
    if (!isElsewhere(msg)) remove(msg.id);
  }

  return {
    gameOf,

    onCreate: safely((msg) => {
      if (isElsewhere(msg)) return;
      const text = chatText(msg);
      if (!text) return;
      create(msg, { text, author: authorOf(msg), via: "discord" });
    }),

    onUpdate: safely((oldMsg, newMsg) => {
      if (newMsg.partial || isElsewhere(newMsg)) return;
      // takBot's own posts are never taken from the gateway
      if (!isFromPerson(newMsg)) return;
      const text = chatText(newMsg);
      if (oldMsg.partial) {
        // Never edited, so it's something else about it that changed
        if (!newMsg.editedTimestamp) return;
      } else if (chatText(oldMsg) === text) {
        return;
      }
      const { id } = newMsg;
      if (!text) return remove(id);
      const editedAt = new Date(newMsg.editedTimestamp ?? Date.now());
      const document = unwritten.get(id);
      if (document) {
        write(
          id,
          document.then((message) => message && { ...message, text, editedAt }),
        );
      } else {
        queue.push(id, () => store.editChat(id, { text, editedAt }));
      }
    }),

    onDelete: safely(deleted),

    onBulkDelete: safely((msgs) => [...msgs.values()].forEach(deleted)),

    // A message takBot posted for PTN Ninja, under the sender's name
    record: safely((msg, { discordId, name, avatar }) => {
      const text = storedText(msg);
      if (!text) return;
      create(msg, { text, author: { discordId, name, avatar }, via: "app" });
    }),

    // Resolves once nothing is waiting to be written
    idle: () => queue.idle(),

    // Writes already under way finish; nothing else is written or retried
    stop() {
      isStopped = true;
    },
  };
}

module.exports = { chatText, createChat };
