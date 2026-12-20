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

// A plain channel message: it has no reply(), so takBot sends to the channel.
function discordMessage(channel, member, content) {
  return {
    channel,
    channelId: channel.id,
    author: member,
    member,
    content,
  };
}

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
  seedGame,
};
