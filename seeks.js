// Open games ("seeks"): each is a message in a channel that anyone can answer
// to start a game with whoever posted it.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
} = require("discord.js");
const paths = require("./paths");
const { emitSeekChanged } = require("./events");
const { createRemoteMessage, runRemote } = require("./remote");
const {
  BOT_OPPONENT_MESSAGE,
  prepareGame,
  startGame,
} = require("./commands/tak");
const { actorName, gameSummary, getTheme, isGameChannel } = require("./util");

const SEEK_TTL_MS = 6048e5; // 7 days
const UNAVAILABLE = "Seek unavailable";
const ALREADY_OPEN = "You already have an open game";
const FAILED = "Something went wrong.";
// What a button press is told, where the bare reason isn't worded for people
const BUTTON_WORDING = {
  [UNAVAILABLE]: "That game was already taken or is gone.",
};
const EXPIRY_CHECK_MS = 36e5; // 1 hour
// At most one ping per poster per server in this long
const SEEK_PING_COOLDOWN_MS = 36e5; // 1 hour
// Discord's answers that a channel or a message isn't there
const GONE = [10003, 10008];
const isGone = (err) => GONE.includes(err?.code);
// and that someone isn't in the server
const UNKNOWN_MEMBER = 10007;

// Every seek on disk, by id
let seeks = new Map();
// Whether the last save failed, so that the file is behind
let unsaved = false;
// The ids of seeks whose game is being started. Only ever in memory, so that a
// crash meanwhile leaves the seek open rather than taken by nobody.
const claimed = new Set();
// Who is having a seek posted, as guild:member
const posting = new Set();
// The ids of those whose message is being sent, and so aren't kept yet
const sending = new Set();
// The role a seek's post mentions, or null for none
let pingRole = null;
// When each guild:member's post last pinged it. Only ever in memory, as a
// restart allowing one early ping does no harm.
const pinged = new Map();

function setPingRole(role) {
  pingRole = role;
}

// Whether a post by this guild:member is to mention the role
function shouldPing(guild, poster, now) {
  if (!pingRole || !guild.roles.cache.has(pingRole)) return false;
  // The @everyone role has its guild's id
  if (pingRole === guild.id) return false;
  return !(now - pinged.get(poster) < SEEK_PING_COOLDOWN_MS);
}

function notePing(poster, now) {
  // Those past their cooldown no longer matter, so the map can't keep growing
  for (const [key, at] of pinged) {
    if (now - at >= SEEK_PING_COOLDOWN_MS) pinged.delete(key);
  }
  pinged.set(poster, now);
}

const isExpired = (seek, now = Date.now()) => now >= seek.expiresAt;
const escaped = (displayName) => actorName({ member: { displayName } });
const cancelledText = ({ posterName }) =>
  `${escaped(posterName)}'s open game was cancelled.`;
const messageUrl = ({ guildId, channelId, messageId }) =>
  `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;

function load() {
  const file = paths.seeksFile();
  seeks = new Map();
  unsaved = false;
  pinged.clear();
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    seeks = new Map(saved.map((seek) => [seek.id, seek]));
  } catch (err) {
    if (err.code === "ENOENT") return;
    console.error(err);
    setAside(file);
  }
}

// Keep a file that can't be read for someone to look at, as the next save would
// overwrite it
function setAside(file) {
  try {
    fs.renameSync(file, `${file}.unreadable-${Date.now()}`);
  } catch (err) {
    console.error(err);
  }
}

// Written whole beside the file, then moved over it, so that a crash leaves
// either the old seeks or the new ones. Returns whether it worked.
function save() {
  const file = paths.seeksFile();
  const temporary = `${file}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(all()));
    fs.renameSync(temporary, file);
    unsaved = false;
  } catch (err) {
    console.error(err);
    unsaved = true;
  }
  return !unsaved;
}

function all() {
  return [...seeks.values()];
}

function get(id) {
  return seeks.get(id);
}

function byMessage(messageId) {
  return all().find((seek) => seek.messageId === messageId);
}

// The seek someone has open in a server, if any
function openFor(guildId, posterId) {
  return all().find(
    (seek) =>
      seek.guildId === guildId &&
      seek.posterId === posterId &&
      !isExpired(seek),
  );
}

function components({ id }) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`seek:join:${id}`)
        .setLabel("Join")
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`seek:cancel:${id}`)
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
    ),
  ];
}

// What a seek's message becomes once it can't be joined
const closed = (content) => ({
  content,
  components: [],
  allowedMentions: { parse: [] },
});

// Never fails: the seek is already forgotten, so a button left on its message
// only says so
async function closeMessage(client, seek, content) {
  try {
    const channel = await client.channels.fetch(seek.channelId);
    const message = await channel.messages.fetch(seek.messageId);
    await message.edit(closed(content));
  } catch (err) {
    if (!isGone(err)) console.error(err);
  }
}

// Forget a seek and say why. `extra` is what else the announcement tells.
function remove(seek, kind, extra) {
  seeks.delete(seek.id);
  save();
  emitSeekChanged({ ...seek, ...extra }, kind);
}

// `error` is worded for the poster. A second seek's links to the first, and
// comes with the bare `reason` for callers that word refusals themselves.
async function post({ channel, member, params, now = Date.now() }) {
  // Only where joining makes a thread: elsewhere another game could take its
  // place first
  if (channel.isThread() || !channel.threads || isGameChannel({ channel })) {
    return { error: "Post it in a regular channel" };
  }
  const { guildId } = channel;
  const open = openFor(guildId, member.id);
  if (open) {
    return {
      error: `${ALREADY_OPEN}: ${messageUrl(open)}`,
      reason: ALREADY_OPEN,
    };
  }
  const poster = `${guildId}:${member.id}`;
  if (posting.has(poster)) return { error: ALREADY_OPEN, reason: ALREADY_OPEN };

  // Whoever joins, the options must be ones a game can start with
  const player = { id: member.id, displayName: member.displayName };
  const { error } = prepareGame({
    starter: player,
    opponent: player,
    params,
    channelTheme: getTheme({ channel }),
  });
  if (error) return { error };

  posting.add(poster);
  const createdAt = now;
  const id = createdAt + crypto.randomBytes(2).toString("hex");
  sending.add(id);
  try {
    const seek = {
      id,
      guildId,
      channelId: channel.id,
      messageId: null,
      posterId: member.id,
      posterName: member.displayName,
      posterAvatar: member.displayAvatarURL({ size: 128 }),
      params: Object.fromEntries(
        Object.entries(params).filter(([, value]) => value != null),
      ),
      // The @everyone role has its guild's id
      isPublic: !!channel
        .permissionsFor(guildId)
        ?.has(PermissionFlagsBits.ViewChannel),
      createdAt,
      expiresAt: createdAt + SEEK_TTL_MS,
    };
    const name = escaped(seek.posterName);
    const text = `${name} is looking for a game: ${gameSummary(seek.params)}`;
    const ping = shouldPing(channel.guild, poster, now);
    const message = await channel.send({
      content: ping ? `${text} <@&${pingRole}>` : text,
      components: components(seek),
      allowedMentions: { parse: [], ...(ping && { roles: [pingRole] }) },
    });
    // The role has been pinged, whatever happens to the seek from here
    if (ping) notePing(poster, now);
    seek.messageId = message.id;
    seeks.set(seek.id, seek);
    if (!save()) {
      // A restart would forget it
      seeks.delete(seek.id);
      await message.edit(closed(cancelledText(seek)));
      return { error: FAILED };
    }
    emitSeekChanged(seek, "posted");
    return { seek };
  } catch (err) {
    console.error(err);
    return { error: FAILED };
  } finally {
    posting.delete(poster);
    sending.delete(id);
  }
}

// The answer has madeThread once a start was tried: whether it made a thread,
// even one deleted again
async function join({ id, member, client }) {
  const seek = seeks.get(id);
  if (!seek || claimed.has(id) || isExpired(seek)) {
    return { error: UNAVAILABLE };
  }
  if (member.id === seek.posterId) return { error: "That's your own game" };
  if (member.user?.bot) return { error: BOT_OPPONENT_MESSAGE };

  // Before anything is awaited, so that of two joins at once one is first
  claimed.add(id);
  try {
    return await startSeek(seek, member, client);
  } finally {
    claimed.delete(id);
  }
}

// Start the game of a seek that is claimed for the member
async function startSeek(seek, member, client) {
  let channel;
  try {
    channel = await client.channels.fetch(seek.channelId);
    // It may have been deleted while takBot was offline
    await channel.messages.fetch(seek.messageId);
  } catch (err) {
    if (isGone(err)) {
      await drop(seek.id);
      return { error: UNAVAILABLE };
    }
    console.error(err);
    if (!channel) return { error: FAILED };
  }

  // As they are now: days may have passed
  let posterName = seek.posterName;
  try {
    const { members } = channel.guild;
    const options = { user: seek.posterId, force: true };
    posterName = (await members.fetch(options)).displayName;
  } catch (err) {
    if (err?.code === UNKNOWN_MEMBER) {
      if (seeks.has(seek.id)) remove(seek, "gone");
      await closeMessage(client, seek, cancelledText(seek));
      return { error: UNAVAILABLE };
    }
    console.error(err);
  }
  // Or its message was deleted just now
  if (!seeks.has(seek.id)) return { error: UNAVAILABLE };

  const joiner = escaped(member.displayName);
  const msg = createRemoteMessage({
    channel,
    member: {
      id: seek.posterId,
      displayName: posterName,
      user: { id: seek.posterId },
    },
  });
  let game;
  const { error } = await runRemote(
    (msg) =>
      startGame(msg, member, seek.params, {
        // The joiner acted, though the post is sent as the poster
        did: (poster) => `${joiner} joined ${poster}'s game.`,
        alsoPing: [seek.posterId],
        // At once, as a crash from here on would leave a seek that starts a
        // second game
        onStarted(started) {
          game = started;
          remove(seek, "joined", {
            gameId: game.gameId,
            joinedName: member.displayName,
          });
        },
      }),
    msg,
  );
  const { madeThread } = msg;
  // What fails after the start doesn't undo it
  if (!game) return { error, madeThread };

  await closeMessage(
    client,
    seek,
    `${escaped(posterName)} vs ${joiner}: <#${game.channelId}>`,
  );
  return { ...game, madeThread };
}

async function cancel({ id, memberId, client }) {
  const seek = seeks.get(id);
  if (!seek || claimed.has(id)) return { error: UNAVAILABLE };
  if (memberId !== seek.posterId) {
    return { error: "Only whoever posted it can cancel it." };
  }
  remove(seek, "cancelled");
  await closeMessage(client, seek, cancelledText(seek));
  return {};
}

// A button on a seek's message was pressed. Other buttons are left alone.
async function handleButton(interaction, client) {
  const [, action, id] =
    interaction.customId.match(/^seek:(join|cancel):(.+)$/) || [];
  const refusal = (error) => ({
    content: BUTTON_WORDING[error] || error,
    ephemeral: true,
  });
  if (!action) return;
  // Acknowledged first, as either can outlast Discord's 3 seconds
  await interaction.deferUpdate();
  // Both read before acting, which claims or forgets the seek itself
  const isForgotten = !seeks.has(id) && !sending.has(id);
  // Its game is on the way, so it isn't gone yet
  const isStarting = claimed.has(id) && seeks.has(id);
  let result =
    action === "join"
      ? await join({ id, member: interaction.member, client })
      : await cancel({ id, memberId: interaction.user.id, client });
  if (isStarting && result.error === UNAVAILABLE) {
    result = { error: "That game is being started." };
  }
  // So that nobody else presses them. They're gone if the message is.
  if (isForgotten) {
    await interaction.editReply({ components: [] }).catch(() => {});
  }
  if (result.error) await interaction.followUp(refusal(result.error));
}

// Close every seek past its time. One whose game is being started is left: if
// that fails, the next call closes it. Called regularly, so it also retries a
// save that failed: a seek still on disk would be back after a restart.
async function expire(client, now = Date.now()) {
  const due = all().filter(
    (seek) => isExpired(seek, now) && !claimed.has(seek.id),
  );
  for (const seek of due) remove(seek, "expired");
  if (unsaved) save();
  for (const seek of due) {
    await closeMessage(
      client,
      seek,
      `${escaped(seek.posterName)}'s open game expired.`,
    );
  }
}

// Forget a seek whose message is gone
async function drop(id) {
  const seek = seeks.get(id);
  if (seek) remove(seek, "gone");
}

function messagesDeleted(messageIds) {
  for (const messageId of messageIds) {
    const seek = byMessage(messageId);
    if (seek) drop(seek.id);
  }
}

function channelDeleted(channelId) {
  for (const seek of all()) {
    if (seek.channelId === channelId) drop(seek.id);
  }
}

// Forget the seeks nobody could join from their message: one deleted while
// takBot was offline would block its poster until it expired
async function dropStale(client) {
  for (const { id, channelId, messageId } of all()) {
    try {
      const channel = await client.channels.fetch(channelId);
      const message = await channel.messages.fetch(messageId);
      if (!message.components.length) await drop(id);
    } catch (err) {
      if (isGone(err)) await drop(id);
      else console.error(err);
    }
  }
}

// Once takBot is connected, and after load(): close what expired or went while
// it was down, and go on expiring
async function start(client) {
  setInterval(
    () => expire(client).catch(console.error),
    EXPIRY_CHECK_MS,
  ).unref();
  await expire(client);
  await dropStale(client);
}

module.exports = {
  SEEK_TTL_MS,
  SEEK_PING_COOLDOWN_MS,
  setPingRole,
  messageUrl,
  load,
  all,
  get,
  byMessage,
  openFor,
  post,
  join,
  cancel,
  expire,
  drop,
  components,
  handleButton,
  messagesDeleted,
  channelDeleted,
  start,
};
