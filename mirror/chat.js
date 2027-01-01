// Mirrors the chat of a game's channel into Firestore, as it happens. takBot is
// the only writer. Which game a message belongs to, and what it says, are read
// when it arrives, so a write that is retried stores what was true then.
const fs = require("fs");
const path = require("path");
const paths = require("../paths");
const util = require("../util");
const { isHiddenWhileOngoing } = require("./build");
const { resolveDiscord } = require("./discord");
const { imagesOf } = require("./images");
const { parsePtn } = require("./ptn");
const { createQueue } = require("./queue");

// Default and Reply
const CHAT_TYPES = [0, 19];
const MAX_TEXT_LENGTH = 4000;
const MAX_MENTIONS = 50;
const MAX_REPLY_LENGTH = 120;
// A user's (<@id>, <@!id>), a role's (<@&id>) or a channel's (<#id>)
const MENTION = /<(@[!&]?|#)(\d+)>/g;
const MAX_WAITING = 500;
const DROP_REPORT_MS = 60e3;
// The game couldn't be looked up, as against there being none to mirror
const FAILED = Symbol("failed");
// Of one channel, at one start
const MAX_CAUGHT_UP = 1000;
const PAGE_SIZE = 100;

// The words, with the message's attachments after them, but for the images given
function withAttachments(words, msg, images = []) {
  const urls = [...(msg.attachments?.values() ?? [])]
    .filter(({ id }) => !images.some((image) => image.id === id))
    .map(({ url }) => url);
  return [words, ...urls]
    .filter(Boolean)
    .join("\n")
    .trim()
    .slice(0, MAX_TEXT_LENGTH);
}

// A message's words and attachments as plain text, but for the images given
const storedText = (msg, images) =>
  withAttachments(
    (msg.cleanContent ?? "").replace(/<a?:(\w+):\d+>/g, ":$1:"),
    msg,
    images,
  );

// The kind and id of each mention in the text, in the order they appear
const mentionsIn = (content) =>
  [...content.matchAll(MENTION)].map(([, mark, id]) => ({
    kind: mark === "#" ? "channels" : mark === "@&" ? "roles" : "users",
    id,
  }));

// What the server calls whoever or whatever is mentioned, if that's known.
// `members` holds those asked for because they weren't cached.
function nameOf(msg, kind, id, members) {
  const { mentions, guild, client } = msg;
  if (kind === "users") {
    const member =
      members?.get(id) ??
      mentions?.members?.get(id) ??
      guild?.members.cache.get(id);
    const user = mentions?.users?.get(id) ?? client?.users?.cache.get(id);
    return member?.displayName ?? user?.username;
  }
  if (kind === "roles") {
    return (mentions?.roles?.get(id) ?? guild?.roles.cache.get(id))?.name;
  }
  const channel =
    mentions?.channels?.get(id) ??
    guild?.channels.cache.get(id) ??
    client?.channels?.cache?.get(id);
  return channel?.name;
}

// The message's text as Discord holds it, and the names it refers to, with the
// images given beside the text rather than in it
function richOf(msg, { members, images = [] } = {}) {
  const content = withAttachments(msg.content ?? "", msg, images);
  const mentions = {};
  let count = 0;
  for (const { kind, id } of mentionsIn(content)) {
    if (count === MAX_MENTIONS) break;
    if (mentions[kind]?.[id] !== undefined) continue;
    const name = nameOf(msg, kind, id, members);
    if (name === undefined) continue;
    (mentions[kind] ??= {})[id] = name;
    count++;
  }
  return {
    content,
    ...(count && { mentions }),
    ...(images.length && { images }),
  };
}

// What an edit can change that's the sender's doing: Discord can sign an
// attachment's address anew at any time
function isSameMessage(a, b) {
  const idsOf = (msg) =>
    [...(msg.attachments?.values() ?? [])]
      .map(({ id }) => id)
      .sort()
      .join();
  return (a.content ?? "") === (b.content ?? "") && idsOf(a) === idsOf(b);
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

function avatarOf(msg, member) {
  try {
    return (member ?? msg.author).displayAvatarURL({ size: 128 });
  } catch {
    return null;
  }
}

const authorOf = (msg, member = msg.member) => ({
  discordId: msg.author.id,
  name: member?.displayName ?? msg.author.username,
  avatar: avatarOf(msg, member),
});

const chatFile = (channelId) =>
  path.join(paths.channelDir(channelId), "meta", "chat.json");

// The newest id mirrored in the channel, or undefined
function readLastId(channelId) {
  try {
    const text = fs.readFileSync(chatFile(channelId), "utf8");
    return String(BigInt(JSON.parse(text).lastId));
  } catch {
    // Absent or damaged: it's written afresh
    return undefined;
  }
}

// Keep the newest id mirrored in the channel, for catching up from
function raiseLastId(channelId, id) {
  const lastId = readLastId(channelId);
  if (lastId !== undefined && BigInt(lastId) >= BigInt(id)) return;
  try {
    // Never makes the folder: the channel may have been deleted
    fs.writeFileSync(chatFile(channelId), JSON.stringify({ lastId: id }));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

function createChat({
  store,
  config,
  client,
  // Copies the messages' images, or null to leave them as links
  images = null,
  onError = console.error,
  setTimeout,
}) {
  let isStopped = false;
  let lastDropReport = -Infinity;
  // The messages still to be written, by id, so that an edit can change one
  // that isn't stored yet: { document: a promise of it, isCaughtUp }
  const unwritten = new Map();
  // The channels yet to be caught up, each with the newest id stored from what
  // was said there since. lastId is left as it is until then, so that nothing
  // missed before is skipped, now or at a later start.
  const behind = new Map();
  // While catching up, the messages the gateway has told of, which what was
  // fetched must not write again or bring back
  let heard = null;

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

  // The message's images to store and copy, if any are
  const picturesIn = (msg) => (images ? imagesOf(msg) : []);

  // The fields of a message that an edit replaces
  const editOf = ({ text, content, mentions, images: pictures, editedAt }) => ({
    text,
    content,
    mentions,
    ...(images && { images: pictures ?? [] }),
    editedAt,
  });

  // Change a stored message, and its copied images with it. Does nothing if it
  // isn't stored.
  async function edit(id, fields) {
    const result = await store.editChat(id, editOf(fields));
    if (!result || !images) return;
    const { gameId, removed, missing } = result;
    if (removed.length) images.remove({ id, gameId, imageIds: removed });
    // Even if it's none, as one the message lost may be waiting to be copied
    images.copy({ id, gameId, images: missing });
  }

  // Who sent the message answered. A webhook's is one takBot may have posted
  // for PTN Ninja, and stored with its sender.
  async function answeredAuthor(msg) {
    const { id, username } = msg.author;
    if (!msg.webhookId) {
      const member =
        msg.member ??
        (await msg.guild?.members.fetch(id).catch(() => null)) ??
        null;
      return { discordId: id, name: member?.displayName ?? username };
    }
    let stored = null;
    try {
      // It may be waiting to be written
      stored =
        (await unwritten.get(msg.id)?.document) ??
        (await store.readChat(msg.id));
    } catch (err) {
      report(err);
    }
    return {
      discordId: stored?.discordId ?? null,
      name: stored?.name ?? username,
    };
  }

  // What the message replies to, or null if it isn't a reply. Never rejects.
  async function replyOf(msg) {
    const id = msg.type === 19 && msg.reference?.messageId;
    if (!id) return null;
    let answered;
    try {
      // Not kept in discord.js's cache, as there's little memory to spare
      answered = await msg.channel.messages.fetch({
        message: id,
        cache: false,
      });
    } catch {
      return { id, gone: true };
    }
    const author = await answeredAuthor(answered);
    const pictures = picturesIn(answered);
    const text = storedText(answered, pictures) || pictures[0]?.name || "";
    return { id, ...author, text: text.slice(0, MAX_REPLY_LENGTH) };
  }

  // The game the channel's chat belongs to now, or the one it was sent for,
  // null when there's none to mirror, or FAILED, once reported, when that
  // couldn't be found out
  async function findGame(channelId, sentFor) {
    let hasFailed = false;
    function fail(err) {
      hasFailed = true;
      report(err);
    }

    try {
      // Looked for first, so that Discord is only asked about game channels
      if (!util.getGameData({ channelId })?.gameId) return null;
      const discord = await resolveDiscord(client, channelId, fail);
      if (!discord) return hasFailed ? FAILED : null;
      if (!Object.hasOwn(config.guilds, discord.guildId)) return null;

      const gameData = util.getGameData({ channelId });
      const currentId = gameData?.gameId;
      if (!currentId) return null;
      const gameId = sentFor ?? currentId;
      // A game the channel has moved on from has ended, so isn't hidden
      if (
        gameId === currentId &&
        util.isGameOngoing({ channelId }) &&
        isHiddenWhileOngoing(gameData)
      ) {
        return null;
      }
      const ptn = fs.readFileSync(paths.ptnFile(gameId), "utf8");
      return { gameId, plyIndex: parsePtn(ptn).plies.length };
    } catch (err) {
      if (err.code === "ENOENT") return null;
      report(err);
      return FAILED;
    }
  }

  // The game the channel's chat belongs to now, or the one it was sent for, or
  // null
  async function gameOf(channelId, sentFor) {
    const game = await findGame(channelId, sentFor);
    return game === FAILED ? null : game;
  }

  // What was said live is stored, so lastId can reach it, unless there may be
  // something missed before it
  function noteLive(channelId, id) {
    if (behind.has(channelId)) {
      const newest = behind.get(channelId);
      if (newest === null || BigInt(id) > BigInt(newest)) {
        behind.set(channelId, id);
      }
      return;
    }
    try {
      raiseLastId(channelId, id);
    } catch (err) {
      // The message is stored, so there's nothing to retry
      report(err);
    }
  }

  // A caught-up message is only ever created, as one stored already was
  // mirrored with more known of it; an edit heard since is still applied
  function write(id, document, { isCaughtUp = false, isEdited = false } = {}) {
    const entry = { document, isCaughtUp };
    unwritten.set(id, entry);
    // Once the message is stored, as the copy's address goes into it. Not if an
    // edit or deletion is waiting, as that sees to the images itself.
    function copyImages({ gameId, images: pictures }) {
      if (!pictures || unwritten.get(id) !== entry) return;
      images?.copy({ id, gameId, images: pictures });
    }
    queue.push(id, async () => {
      const message = await document;
      if (message) {
        if (isCaughtUp) {
          const isNew = await store.createChat(id, message);
          if (isNew) copyImages(message);
          else if (isEdited) await edit(id, message);
        } else {
          await store.writeChat(id, message);
          copyImages(message);
          if (message.via === "discord") noteLive(message.channelId, id);
        }
      }
      if (unwritten.get(id) === entry) unwritten.delete(id);
    });
  }

  function remove(id) {
    heard?.add(id);
    unwritten.delete(id);
    queue.push(id, async () => {
      const pictured = await store.deleteChat([id]);
      if (images) pictured.forEach(images.removeMessage);
    });
  }

  // Reads all it needs of the message before returning
  function create(msg, { text, rich, author, via, gameId }) {
    const { channelId } = msg;
    heard?.add(msg.id);
    const message = {
      channelId,
      ...author,
      text,
      ...rich,
      createdAt: new Date(msg.createdTimestamp),
      editedAt: null,
      via,
    };
    const document = gameOf(channelId, gameId).then(async (game) => {
      if (!game) return null;
      const replyTo = await replyOf(msg);
      return { ...message, ...(replyTo && { replyTo }), ...game };
    });
    write(msg.id, orNothing(document));
  }

  // A message that couldn't be put together is reported, and left unwritten
  const orNothing = (document) =>
    document.catch((err) => {
      report(err);
      return null;
    });

  // Another server's messages are no concern of the store's
  const isElsewhere = (msg) =>
    !!msg.guildId && !Object.hasOwn(config.guilds, msg.guildId);

  // Whether the channel has ever held a game, and so may have chat stored
  const hasGame = ({ channelId }) => !!util.getGameData({ channelId })?.gameId;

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
    if (!isElsewhere(msg) && hasGame(msg)) remove(msg.id);
  }

  // Write what was said in the channel since lastId, or since a thread began.
  // False if that couldn't be done, having been reported or stopped.
  async function catchUpChannel(channelId, lastId) {
    const current = await findGame(channelId);
    if (current === FAILED || isStopped) return false;
    if (!current) return true;
    const channel = await client.channels.fetch(channelId);
    // A channel that isn't a thread held many games in a row: from now on only
    if (lastId === undefined && !channel.isThread()) return true;
    const games = await store.channelGames(channelId);
    // The current game's first write may still be waiting
    if (!games.some(({ gameId }) => gameId === current.gameId)) {
      const createdAt = new Date(Number(current.gameId.slice(0, 13)));
      games.push({ gameId: current.gameId, createdAt });
      games.sort((a, b) => a.createdAt - b.createdAt);
    }

    // A fetched message comes without its author's membership of the server
    const members = new Map();
    function memberById(guild, id) {
      if (!members.has(id)) {
        // They may have left it
        members.set(
          id,
          guild.members.fetch(id).catch(() => null),
        );
      }
      return members.get(id);
    }
    const memberOf = (msg) =>
      msg.member || !msg.guild
        ? msg.member
        : memberById(msg.guild, msg.author.id);

    // Those the message mentions who aren't cached, for their names there
    async function mentionedMembers(msg) {
      const found = new Map();
      if (!msg.guild) return found;
      const ids = mentionsIn(richOf(msg).content)
        .filter(({ kind }) => kind === "users")
        .map(({ id }) => id);
      for (const id of [...new Set(ids)].slice(0, MAX_MENTIONS)) {
        if (msg.guild.members.cache.has(id)) continue;
        const member = await memberById(msg.guild, id);
        if (member) found.set(id, member);
      }
      return found;
    }

    // Handed to the queue before anything is asked of Discord, so that an edit
    // or deletion heard meanwhile still reaches it
    function caughtUp(msg) {
      const text = chatText(msg);
      if (!text || heard.has(msg.id)) return;
      const game = games.findLast(
        ({ createdAt }) => createdAt.getTime() <= msg.createdTimestamp,
      );
      if (!game) return;
      const document = async () => {
        const member = await memberOf(msg);
        const mentioned = await mentionedMembers(msg);
        const replyTo = await replyOf(msg);
        return {
          gameId: game.gameId,
          channelId,
          ...authorOf(msg, member),
          text,
          ...richOf(msg, { members: mentioned, images: picturesIn(msg) }),
          ...(replyTo && { replyTo }),
          createdAt: new Date(msg.createdTimestamp),
          editedAt: msg.editedTimestamp ? new Date(msg.editedTimestamp) : null,
          plyIndex: null,
          via: "discord",
        };
      };
      write(msg.id, orNothing(document()), { isCaughtUp: true });
    }

    let after = lastId ?? "0";
    let left = MAX_CAUGHT_UP;
    while (left > 0 && !isStopped) {
      // Or the images of page after page would pile up. Not for those waiting
      // to be tried again, as the next messages mustn't be held up by them.
      if (images) await images.settled();
      if (isStopped) return false;
      // Not kept in discord.js's cache, as there's little memory to spare
      const fetched = await channel.messages.fetch({
        limit: PAGE_SIZE,
        after,
        cache: false,
      });
      if (isStopped) return false;
      const page = [...fetched.values()].sort((a, b) =>
        BigInt(a.id) < BigInt(b.id) ? -1 : 1,
      );
      const taken = page.slice(0, left);
      taken.forEach(caughtUp);
      left -= taken.length;
      // Before more are fetched, or the queue would overflow and drop some
      await queue.idle();
      if (isStopped) return false;
      // Only now that all of the page is stored; past what isn't chat too
      if (taken.length) raiseLastId(channelId, taken.at(-1).id);
      if (page.length < PAGE_SIZE) return true;
      after = page.at(-1).id;
    }
    return !isStopped;
  }

  return {
    gameOf,

    // Writes what was missed while takBot wasn't listening, a channel at a
    // time. Never rejects: a channel that fails is left for the next start.
    async catchUp(channelIds) {
      // All read now, before anything said live can move one on
      const lastIds = channelIds.map((id) => [id, readLastId(id)]);
      channelIds.forEach((id) => behind.set(id, null));
      heard = new Set();
      for (const [channelId, lastId] of lastIds) {
        if (isStopped) break;
        try {
          if (!(await catchUpChannel(channelId, lastId))) continue;
          const newest = behind.get(channelId);
          behind.delete(channelId);
          if (newest !== null) noteLive(channelId, newest);
        } catch (err) {
          report(err);
        }
      }
      heard = null;
    },

    onCreate: safely((msg) => {
      if (isElsewhere(msg)) return;
      const text = chatText(msg);
      if (!text) return;
      const rich = richOf(msg, { images: picturesIn(msg) });
      create(msg, { text, rich, author: authorOf(msg), via: "discord" });
    }),

    onUpdate: safely((oldMsg, newMsg) => {
      if (newMsg.partial || isElsewhere(newMsg)) return;
      // takBot's own posts are never taken from the gateway
      if (!isFromPerson(newMsg) || !hasGame(newMsg)) return;
      const text = chatText(newMsg);
      if (oldMsg.partial) {
        // Never edited, so it's something else about it that changed
        if (!newMsg.editedTimestamp) return;
      } else if (
        isSameMessage(oldMsg, newMsg) ||
        (!text && !chatText(oldMsg))
      ) {
        return;
      }
      const { id } = newMsg;
      if (!text) return remove(id);
      const editedAt = new Date(newMsg.editedTimestamp ?? Date.now());
      const rich = richOf(newMsg, { images: picturesIn(newMsg) });
      const entry = unwritten.get(id);
      if (entry) {
        const { document, isCaughtUp } = entry;
        write(
          id,
          document.then((message) => {
            if (!message) return message;
            const { mentions: _, images: __, ...kept } = message;
            return { ...kept, text, ...rich, editedAt };
          }),
          { isCaughtUp, isEdited: true },
        );
      } else {
        queue.push(id, () => edit(id, { text, ...rich, editedAt }));
      }
    }),

    onDelete: safely(deleted),

    onBulkDelete: safely((msgs) => [...msgs.values()].forEach(deleted)),

    // A message takBot posted for PTN Ninja, under the sender's name, and for
    // the game given, as the channel may have moved on since it was checked
    record: safely((msg, { discordId, name, avatar }, gameId) => {
      const text = storedText(msg);
      if (!text) return;
      const author = { discordId, name, avatar };
      // Stored as its plain text, with no names to look up
      const rich = { content: text };
      create(msg, { text, rich, author, via: "app", gameId });
    }),

    // Resolves once nothing is waiting to be written, and no image to be copied
    async idle() {
      await queue.idle();
      await images?.idle();
    },

    // Writes already under way finish; nothing else is written or retried
    stop() {
      isStopped = true;
      images?.stop();
    },
  };
}

module.exports = { chatText, createChat, richOf };
