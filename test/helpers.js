const fs = require("fs");
const os = require("os");
const path = require("path");
const paths = require("../paths");
const util = require("../util");

// Point takBot's files at a temporary folder for the length of one test.
function useTempRoot(t) {
  const previous = paths.getRoot();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "takbot-test-"));
  fs.mkdirSync(path.join(dir, "data"));
  fs.mkdirSync(path.join(dir, "ptn"));
  paths.setRoot(dir);
  // There is no Discord client in tests, so never start a real timer: the
  // timer files are still written, but nothing is scheduled.
  t.mock.method(util, "setTimer", async () => {});
  t.after(() => {
    paths.setRoot(previous);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function fakeMember(id, displayName) {
  return { id, displayName, user: { id } };
}

function fakeChannel(id, name = "") {
  const channel = {
    id,
    name,
    sent: [],
    createdThreads: [],
    addedMembers: [],
    deleted: false,
    async send(content) {
      const entry =
        typeof content === "string"
          ? { content, files: [], pinned: false }
          : {
              content: content.content,
              files: content.files || [],
              pinned: false,
              ...(content.allowedMentions && {
                allowedMentions: content.allowedMentions,
              }),
            };
      channel.sent.push(entry);
      return {
        id: String(channel.sent.length),
        content: entry.content,
        async pin() {
          entry.pinned = true;
        },
      };
    },
    async setName(newName) {
      channel.name = newName;
    },
    threads: {
      create({ name }) {
        const thread = fakeChannel(
          `${id}-thread-${channel.createdThreads.length + 1}`,
          name,
        );
        channel.createdThreads.push(thread);
        return thread;
      },
    },
    members: {
      add(memberId) {
        channel.addedMembers.push(memberId);
      },
    },
    async delete() {
      channel.deleted = true;
    },
  };
  return channel;
}

// A typed channel message, shaped like a discord.js Message: type 0, or 19
// when it is itself a reply to another message; reply() posts a message
// replying to it and resolves to that message; and, unlike an interaction, it
// has no fetchReply().
function discordMessage(channel, member, content, type = 0) {
  return {
    type,
    channel,
    channelId: channel.id,
    author: member,
    member,
    content,
    cleanContent: content,
    attachments: new Map(),
    webhookId: null,
    createdTimestamp: Date.now(),
    editedTimestamp: null,
    replies: [],
    async reply(payload) {
      this.replies.push(payload);
      return {
        id: "r" + this.replies.length,
        content: payload.content,
        async pin() {},
      };
    },
  };
}

// The same message, typed as a Discord reply to another message (type 19).
function replyingMessage(channel, member, content) {
  return discordMessage(channel, member, content, 19);
}

// A slash command interaction. `type` marks it as one, so boards are sent
// as replies rather than channel messages.
function interaction(channel, member) {
  return {
    type: 2,
    channel,
    channelId: channel.id,
    member,
    user: member.user,
    replied: false,
    deferred: false,
    replies: [],
    async reply(payload) {
      this.replies.push(payload);
      this.replied = true;
    },
    async fetchReply() {
      return {
        id: "r",
        content: this.replies.at(-1).content,
        async pin() {},
      };
    },
  };
}

// The options of a slash command: each getter returns the value given under
// that option's name, or null when it wasn't given.
function options(values = {}) {
  const get = (name) => values[name] ?? null;
  return {
    getString: get,
    getInteger: get,
    getNumber: get,
    getBoolean: get,
    getMember: get,
    getUser: get,
  };
}

// Play the plies in turn order, each by whichever seeded player is to move.
async function play(channel, plies) {
  for (const ply of plies) {
    const game = util.getGameData({ channel });
    const id = game.turnMarker === "1" ? game.player1Id : game.player2Id;
    const name = id === game.player1Id ? game.player1 : game.player2;
    await util.handleMove(
      discordMessage(channel, fakeMember(id, name), ply),
      ply,
    );
  }
}

// client.users, for a mirror: every user can be fetched, with no avatar
const fakeUsers = () => ({
  fetch: async () => ({ displayAvatarURL: () => "" }),
});

// Write a game the way /tak does, and return its gameData.
function seedGame(channel, overrides = {}) {
  const gameData = {
    player1Id: "111",
    player2Id: "222",
    player1: "Ann",
    player2: "Bob",
    size: 5,
    komi: 0,
    opening: "swap",
    inactiveInterval: -1,
    ...overrides,
  };
  gameData.gameId = util.createPtnFile(gameData);
  const canvas = util.drawBoard({ ...gameData, tps: gameData.size });
  util.saveGameData({ channel }, { tps: canvas.id, gameData });
  util.setInactiveTimer({ channel }, gameData, canvas);
  return gameData;
}

module.exports = {
  useTempRoot,
  fakeMember,
  fakeChannel,
  discordMessage,
  replyingMessage,
  interaction,
  options,
  play,
  seedGame,
  fakeUsers,
};
