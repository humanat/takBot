const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const paths = require("../paths");
const { chatText, createChat } = require("../mirror/chat");
const util = require("../util");
const { Partials } = require("discord.js");
const resign = require("../commands/resign");
const rematch = require("../commands/rematch");
const h = require("./helpers");

const GUILD = "10";
const THREAD = "900";
const SENT = 1_700_000_000_000;

const ann = () => ({
  ...h.fakeMember("111", "Ann"),
  displayAvatarURL: ({ size }) => `https://cdn/ann.png?size=${size}`,
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

function message(channel, content, { id = "1000", ...fields } = {}) {
  return Object.assign(
    h.discordMessage(channel, ann(), content),
    { id, guildId: GUILD, createdTimestamp: SENT },
    fields,
  );
}

const attachments = (...urls) => new Map(urls.map((url) => [url, { url }]));

const PNG = {
  id: "5",
  name: "board.png",
  contentType: "image/png",
  width: 640,
  height: 480,
  size: 1000,
  spoiler: false,
  url: "https://cdn/board.png?hm=1",
};
const PDF = {
  id: "6",
  name: "rules.pdf",
  contentType: "application/pdf",
  width: null,
  height: null,
  size: 1000,
  spoiler: false,
  url: "https://cdn/rules.pdf?hm=2",
};
const attached = (...all) => ({
  attachments: new Map(all.map((attachment) => [attachment.id, attachment])),
});
// As it's stored
const storedImage = (url = null, { id, url: link } = PNG) => ({
  id,
  name: "board.png",
  contentType: "image/png",
  width: 640,
  height: 480,
  spoiler: false,
  link,
  url,
});

// Records what's asked of it, as [method, argument], and copies nothing
function fakeImages() {
  const calls = [];
  const images = {
    calls,
    idle: async () => {},
    settled: async () => {},
    stop() {},
  };
  for (const method of ["copy", "remove", "removeMessage"]) {
    images[method] = (argument) => void calls.push([method, argument]);
  }
  return images;
}

// A store that keeps the chat in memory, and can be made to fail
function fakeStore() {
  const store = {
    docs: new Map(),
    calls: [],
    failures: 0,
    // What channelGames answers, by channel
    games: {},
    async channelGames(channelId) {
      return store.games[channelId] ?? [];
    },
    async writeChat(id, doc) {
      store.calls.push(["write", id]);
      if (store.failures > 0) {
        store.failures--;
        throw new Error("offline");
      }
      store.docs.set(id, doc);
    },
    async createChat(id, doc) {
      store.calls.push(["create", id]);
      if (store.failures > 0) {
        store.failures--;
        throw new Error("offline");
      }
      if (store.docs.has(id)) return false;
      store.docs.set(id, doc);
      return true;
    },
    async editChat(id, fields) {
      store.calls.push(["edit", id]);
      if (!store.docs.has(id)) return false;
      const before = store.docs.get(id);
      const doc = { ...before, ...fields };
      if (!doc.mentions) delete doc.mentions;
      const had = before.images ?? [];
      const urlOf = (image) => had.find(({ id }) => id === image.id)?.url;
      const kept = (fields.images ?? []).map((image) => ({
        ...image,
        url: urlOf(image) ?? null,
      }));
      if (fields.images) doc.images = kept;
      if (!doc.images?.length) delete doc.images;
      store.docs.set(id, doc);
      const isDropped = ({ id }) => !kept.some((image) => image.id === id);
      return {
        gameId: doc.gameId,
        removed: fields.images
          ? had.filter((i) => i.url && isDropped(i)).map(({ id }) => id)
          : [],
        missing: kept.filter(({ url }) => !url),
      };
    },
    async readChat(id) {
      return store.docs.get(id) ?? null;
    },
    async deleteChat(ids) {
      store.calls.push(["delete", ...ids]);
      const had = ids
        .filter((id) => store.docs.get(id)?.images)
        .map((id) => ({ id, gameId: store.docs.get(id).gameId }));
      ids.forEach((id) => store.docs.delete(id));
      return had;
    },
  };
  return store;
}

function setup(t, { seed, guild = GUILD, images } = {}) {
  h.useTempRoot(t);
  const channel = h.fakeChannel(THREAD, "Ann-🆚-Bob");
  channel.guildId = guild;
  const game = seed === null ? null : h.seedGame(channel, seed);
  const fetches = [];
  const channels = new Map();
  const client = {
    channels: {
      async fetch(id) {
        fetches.push(id);
        return channels.get(id) ?? channel;
      },
    },
  };
  const store = fakeStore();
  const errors = [];
  const timers = [];
  const chat = createChat({
    store,
    client,
    config: { guilds: { [GUILD]: {} } },
    images,
    onError: (err) => errors.push(err.message),
    setTimeout: (callback) => void timers.push(callback),
  });
  // Fires retries until there are none
  async function drain() {
    await settle();
    while (timers.length) {
      timers.splice(0).forEach((fire) => fire());
      await settle();
    }
    await chat.idle();
  }
  return {
    channel,
    game,
    client,
    channels,
    fetches,
    store,
    errors,
    timers,
    chat,
    drain,
  };
}

const chatFile = () => path.join(paths.channelDir(THREAD), "meta", "chat.json");
const lastId = () => JSON.parse(fs.readFileSync(chatFile(), "utf8")).lastId;

test("chatText keeps what people say", (t) => {
  const { channel } = setup(t, { seed: null });
  const text = (content, fields) => chatText(message(channel, content, fields));

  assert.strictEqual(text("good game"), "good game");
  assert.strictEqual(text("e4 is strong"), "e4 is strong");
  assert.strictEqual(text("a reply", { type: 19 }), "a reply");
  assert.strictEqual(text("<:tak:123> gg <a:wave:456>"), ":tak: gg :wave:");
  assert.strictEqual(text("hi <@111>", { cleanContent: "hi @Ann" }), "hi @Ann");
  assert.strictEqual(
    text("look", { attachments: attachments("https://a", "https://b") }),
    "look\nhttps://a\nhttps://b",
  );
  assert.strictEqual(
    text("", { attachments: attachments("https://a") }),
    "https://a",
  );
  assert.strictEqual(text("x".repeat(5000)).length, 4000);
});

test("chatText leaves out moves, commands, bots and notices", (t) => {
  const { channel } = setup(t, { seed: null });
  const text = (content, fields) => chatText(message(channel, content, fields));

  for (const content of ["a1", "Sa1'", "a1 {nice}", "!TAK 5", "!rng", ""]) {
    assert.strictEqual(text(content), "", content);
  }
  assert.strictEqual(text("hi", { author: { id: "9", bot: true } }), "");
  assert.strictEqual(text("hi", { webhookId: "7" }), "");
  assert.strictEqual(text("hi", { type: 6 }), "");
});

test("a message is written with every field, then after the game ends and a rematch", async (t) => {
  const { channel, game, store, chat, drain } = setup(t);
  await h.play(channel, ["a1", "e5", "b2"]);

  assert.strictEqual(chat.onCreate(message(channel, "hello")), undefined);
  await drain();
  assert.deepStrictEqual(store.docs.get("1000"), {
    gameId: game.gameId,
    channelId: THREAD,
    discordId: "111",
    name: "Ann",
    avatar: "https://cdn/ann.png?size=128",
    text: "hello",
    content: "hello",
    createdAt: new Date(SENT),
    editedAt: null,
    plyIndex: 3,
    via: "discord",
  });

  await resign.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  chat.onCreate(message(channel, "gg", { id: "1001" }));
  await drain();
  assert.strictEqual(store.docs.get("1001").gameId, game.gameId);

  await rematch.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  chat.onCreate(message(channel, "again!", { id: "1002" }));
  await drain();
  const { gameId, plyIndex } = store.docs.get("1002");
  assert.notStrictEqual(gameId, game.gameId);
  assert.strictEqual(plyIndex, 0);
});

test("a name and avatar that can't be had", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  chat.onCreate(
    message(channel, "hi", {
      member: null,
      author: { id: "333", username: "cy" },
    }),
  );
  await drain();
  const { name, avatar } = store.docs.get("1000");
  assert.deepStrictEqual({ name, avatar }, { name: "cy", avatar: null });
});

test("a channel with no game is left alone, and Discord isn't asked", async (t) => {
  const { channel, store, fetches, chat, drain } = setup(t, { seed: null });
  chat.onCreate(message(channel, "hello"));
  await drain();
  assert.deepStrictEqual(store.calls, []);
  assert.deepStrictEqual(fetches, []);
  assert.strictEqual(await chat.gameOf(THREAD), null);
});

test("another server's channel isn't mirrored", async (t) => {
  const { channel, store, fetches, chat, drain } = setup(t, { guild: "11" });
  chat.onCreate(message(channel, "hello", { guildId: "11" }));
  chat.onUpdate(
    message(channel, "a", { guildId: "11" }),
    message(channel, "b", { guildId: "11" }),
  );
  chat.onDelete(message(channel, "b", { guildId: "11" }));
  await drain();
  assert.deepStrictEqual(store.calls, []);
  // The guild is fetched once, and kept
  await chat.gameOf(THREAD);
  assert.deepStrictEqual(fetches, [THREAD]);
});

test("an ongoing blind game's chat is kept back until it ends", async (t) => {
  const { channel, game, store, chat, drain } = setup(t, {
    seed: { blind: true },
  });
  chat.onCreate(message(channel, "secret"));
  await drain();
  assert.deepStrictEqual(store.calls, []);

  await resign.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  chat.onCreate(message(channel, "gg", { id: "1001" }));
  await drain();
  assert.deepStrictEqual([...store.docs.keys()], ["1001"]);
  assert.strictEqual(store.docs.get("1001").gameId, game.gameId);
});

test("an edit changes the text, or deletes what is no longer chat", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const first = message(channel, "helo");
  chat.onCreate(first);
  await drain();

  const second = message(channel, "hello", { editedTimestamp: SENT + 5 });
  chat.onUpdate(first, second);
  await drain();
  assert.strictEqual(store.docs.get("1000").text, "hello");
  assert.deepStrictEqual(store.docs.get("1000").editedAt, new Date(SENT + 5));

  // Without a time of its own, the event's is used
  const before = Date.now();
  const third = message(channel, "hello!");
  chat.onUpdate(second, third);
  await drain();
  assert(store.docs.get("1000").editedAt >= new Date(before));

  chat.onUpdate(third, message(channel, "a1"));
  await drain();
  assert.strictEqual(store.docs.has("1000"), false);
});

test("an edit of a message never written creates nothing", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  chat.onUpdate({ partial: true }, message(channel, "new", editedAt(SENT)));
  await drain();
  assert.deepStrictEqual(store.calls, [["edit", "1000"]]);
  assert.strictEqual(store.docs.size, 0);
});

const editedAt = (editedTimestamp) => ({ editedTimestamp });

test("updates that change no text are ignored", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const same = message(channel, "hi");
  chat.onUpdate(same, message(channel, "hi"));
  chat.onUpdate(same, message(channel, "no", { partial: true }));
  // Uncached and never edited, as when an old message is pinned
  chat.onUpdate({ partial: true }, same);
  // takBot's own posts, made for PTN Ninja, aren't the gateway's to change
  chat.onUpdate({ partial: true }, message(channel, "x", { webhookId: "7" }));
  await drain();
  assert.deepStrictEqual(store.calls, []);
});

test("an edit before the first write ends with the edited text", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const first = message(channel, "helo");
  chat.onCreate(first);
  chat.onUpdate(first, message(channel, "hello", editedAt(SENT + 5)));
  await drain();
  assert.strictEqual(store.docs.get("1000").text, "hello");
});

test("an edit while the write is being retried isn't lost", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  store.failures = 1;
  const first = message(channel, "helo");
  chat.onCreate(first);
  await settle();
  chat.onUpdate(first, message(channel, "hello", editedAt(SENT + 5)));
  await drain();
  assert.strictEqual(store.docs.get("1000").text, "hello");
  assert.deepStrictEqual(store.docs.get("1000").editedAt, new Date(SENT + 5));
});

test("deletes and bulk deletes remove the messages", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const messages = ["1", "2", "3", "4"].map((id) =>
    message(channel, `m${id}`, { id }),
  );
  messages.forEach(chat.onCreate);
  await drain();

  chat.onDelete(messages[0]);
  await drain();
  assert.deepStrictEqual([...store.docs.keys()], ["2", "3", "4"]);

  chat.onBulkDelete(new Map(messages.slice(1, 3).map((m) => [m.id, m])));
  await drain();
  assert.deepStrictEqual([...store.docs.keys()], ["4"]);
});

test("a delete before the first write leaves nothing", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const msg = message(channel, "oops");
  chat.onCreate(msg);
  chat.onDelete(msg);
  await drain();
  assert.strictEqual(store.docs.size, 0);
});

test("a failed write is retried, with the game it was sent in", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  store.failures = 2;
  assert.strictEqual(chat.onCreate(message(channel, "hello")), undefined);
  await settle();
  await h.play(channel, ["a1"]);
  await drain();
  assert.strictEqual(store.docs.get("1000").plyIndex, 0);
  assert.deepStrictEqual(errors, ["offline", "offline"]);
});

test("record writes takBot's post under the given author", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const post = message(channel, "<:tak:123> from the app", {
    author: { id: "999", bot: true },
    webhookId: "7",
  });
  chat.record(post, { discordId: "222", name: "Bob", avatar: null });
  await drain();
  const { discordId, name, avatar, text, via } = store.docs.get("1000");
  assert.deepStrictEqual(
    { discordId, name, avatar, text, via },
    {
      discordId: "222",
      name: "Bob",
      avatar: null,
      text: ":tak: from the app",
      via: "app",
    },
  );
  assert.strictEqual(fs.existsSync(chatFile()), false);
});

test("record files a message under the game it was sent for", async (t) => {
  const { channel, game, store, chat, drain } = setup(t);
  await h.play(channel, ["a1", "e5"]);
  await resign.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  // Between the post and the record
  await rematch.execute(h.interaction(channel, h.fakeMember("111", "Ann")));

  const post = message(channel, "gg", { webhookId: "7" });
  const author = { discordId: "222", name: "Bob", avatar: null };
  chat.record(post, author, game.gameId);
  await drain();
  const { gameId, plyIndex } = store.docs.get("1000");
  assert.deepStrictEqual(
    { gameId, plyIndex },
    { gameId: game.gameId, plyIndex: 2 },
  );
});

test("an edit or deletion in a channel with no game queues nothing", async (t) => {
  const { channel, store, chat, drain } = setup(t, { seed: null });
  const first = message(channel, "helo");
  const second = message(channel, "hello", editedAt(SENT + 5));
  chat.onUpdate(first, second);
  chat.onUpdate(first, message(channel, "a1", editedAt(SENT + 5)));
  chat.onDelete(second);
  chat.onBulkDelete(new Map([[second.id, second]]));
  await drain();
  assert.deepStrictEqual(store.calls, []);
});

test("600 messages with the store failing leave the newest 500", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  store.failures = 600;
  for (let id = 1; id <= 600; id++) {
    chat.onCreate(message(channel, `m${id}`, { id: String(id) }));
  }
  await settle();
  store.failures = 0;
  await drain();
  assert.strictEqual(store.docs.size, 500);
  assert.strictEqual(store.docs.has("100"), false);
  assert.strictEqual(store.docs.has("101"), true);
  assert.strictEqual(errors.filter((e) => /queue is full/.test(e)).length, 1);
});

test("meta/chat.json holds the highest id written", async (t) => {
  const { channel, chat, drain } = setup(t);
  // Above 2^53, and longer is higher
  for (const id of [
    "999999999999999999",
    "1000000000000000001",
    "1000000000000000000",
  ]) {
    chat.onCreate(message(channel, "hi", { id }));
    await drain();
  }
  assert.strictEqual(lastId(), "1000000000000000001");
});

test("a deleted channel's folder isn't made again", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  store.failures = 1;
  chat.onCreate(message(channel, "bye"));
  await settle();
  fs.rmSync(paths.channelDir(THREAD), { recursive: true });
  await drain();
  assert.strictEqual(store.docs.size, 1);
  assert.strictEqual(fs.existsSync(paths.channelDir(THREAD)), false);
  assert.deepStrictEqual(errors, ["offline"]);
});

test("after stop, nothing more is written", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  store.failures = 1;
  chat.onCreate(message(channel, "hello"));
  await settle();
  chat.stop();
  chat.onCreate(message(channel, "more", { id: "1001" }));
  await drain();
  assert.deepStrictEqual(store.calls, [["write", "1000"]]);
});

// The channel's history, answered as discord.js does: the messages after an id
// that are closest to it, newest first
function history(channel, messages, { isThread = true } = {}) {
  const asked = [];
  channel.isThread = () => isThread;
  channel.messages = {
    async fetch({ limit, after }) {
      asked.push(after);
      const page = messages
        .filter(({ id }) => BigInt(id) > BigInt(after))
        .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
        .slice(0, limit);
      return new Map(page.reverse().map((msg) => [msg.id, msg]));
    },
  };
  return asked;
}

// Sent after the seeded game was started
const later = (channel, id, fields) =>
  message(channel, `m${id}`, {
    id: String(id),
    createdTimestamp: Date.now() + Number(id),
    ...fields,
  });

const writeLastId = (channelId, lastId) =>
  fs.writeFileSync(
    path.join(paths.channelDir(channelId), "meta", "chat.json"),
    JSON.stringify({ lastId }),
  );

const written = (store) =>
  store.calls
    .filter(([method]) => method === "write" || method === "create")
    .map(([, id]) => id);

test("catching up writes what came after the last one mirrored", async (t) => {
  const { channel, game, store, errors, chat, drain } = setup(t);
  writeLastId(THREAD, "2");
  const sent = [1, 2, 3, 4].map((id) => later(channel, id));
  sent.push(later(channel, 5, { author: { id: "9", bot: true } }));
  sent[3].editedTimestamp = SENT;
  const asked = history(channel, sent);

  await chat.catchUp([THREAD]);
  await drain();

  assert.deepStrictEqual(asked, ["2"]);
  assert.deepStrictEqual(written(store), ["3", "4"]);
  assert.deepStrictEqual(store.docs.get("3"), {
    gameId: game.gameId,
    channelId: THREAD,
    discordId: "111",
    name: "Ann",
    avatar: "https://cdn/ann.png?size=128",
    text: "m3",
    content: "m3",
    createdAt: new Date(sent[2].createdTimestamp),
    editedAt: null,
    plyIndex: null,
    via: "discord",
  });
  assert.deepStrictEqual(store.docs.get("4").editedAt, new Date(SENT));
  // Past what isn't chat too, so that it isn't fetched again
  assert.strictEqual(lastId(), "5");
  assert.deepStrictEqual(errors, []);
});

test("a thread never mirrored is read from its start", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const asked = history(channel, [later(channel, 1)]);
  await chat.catchUp([THREAD]);
  await drain();
  assert.deepStrictEqual(asked, ["0"]);
  assert.deepStrictEqual(written(store), ["1"]);
});

test("a channel that isn't a thread, never mirrored, isn't fetched", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  const asked = history(channel, [later(channel, 1)], { isThread: false });
  await chat.catchUp([THREAD]);
  await drain();
  assert.deepStrictEqual(asked, []);
  assert.deepStrictEqual(store.calls, []);
  assert.deepStrictEqual(errors, []);
  // Nothing was skipped, so what's said now moves the mark on
  chat.onCreate(later(channel, 2));
  await drain();
  assert.strictEqual(lastId(), "2");
});

test("catching up writes at most 1,000 messages", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  const sent = Array.from({ length: 1500 }, (_, i) => later(channel, i + 1));
  const asked = history(channel, sent);
  await chat.catchUp([THREAD]);
  await drain();
  assert.strictEqual(asked.length, 10);
  assert.deepStrictEqual(
    written(store),
    sent.slice(0, 1000).map(({ id }) => id),
  );
  assert.strictEqual(lastId(), "1000");
  assert.deepStrictEqual(errors, []);
});

test("a caught-up message goes to the game it was sent in", async (t) => {
  const { channel, game, store, chat, drain } = setup(t);
  await resign.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  await rematch.execute(h.interaction(channel, h.fakeMember("111", "Ann")));
  const second = util.getGameData({ channel }).gameId;
  assert.notStrictEqual(second, game.gameId);
  const start = Date.now() - 10_000;
  store.games[THREAD] = [
    { gameId: game.gameId, createdAt: new Date(start) },
    { gameId: second, createdAt: new Date(start + 100) },
  ];
  history(
    channel,
    [-1, 0, 99, 100, 101].map((offset, i) =>
      message(channel, "hi", {
        id: String(i + 1),
        createdTimestamp: start + offset,
      }),
    ),
  );

  await chat.catchUp([THREAD]);
  await drain();

  assert.deepStrictEqual(
    [...store.docs].map(([id, { gameId }]) => [id, gameId]),
    [
      ["2", game.gameId],
      ["3", game.gameId],
      ["4", second],
      ["5", second],
    ],
  );
});

test("a current game that isn't stored yet still gets its messages", async (t) => {
  const { channel, game, store, chat, drain } = setup(t);
  store.games[THREAD] = [{ gameId: "earlier", createdAt: new Date(SENT) }];
  history(channel, [later(channel, 1)]);
  await chat.catchUp([THREAD]);
  await drain();
  assert.strictEqual(store.docs.get("1").gameId, game.gameId);
});

test("a failed fetch is reported once, and the next channel is done", async (t) => {
  const { channel, channels, store, errors, chat, drain } = setup(t);
  channel.isThread = () => true;
  channel.messages = {
    async fetch() {
      throw new Error("Missing Access");
    },
  };
  const other = h.fakeChannel("901", "Cy-🆚-Di");
  other.guildId = GUILD;
  h.seedGame(other);
  history(other, [later(other, 2)]);
  channels.set("901", other);

  await chat.catchUp([THREAD, "901"]);
  await drain();

  assert.deepStrictEqual(errors, ["Missing Access"]);
  assert.deepStrictEqual(written(store), ["2"]);
  // Left for the next start: what's said now doesn't skip what was missed
  chat.onCreate(later(channel, 3));
  await drain();
  assert.strictEqual(store.docs.has("3"), true);
  assert.strictEqual(fs.existsSync(chatFile()), false);
});

test("a message said before its channel's turn skips nothing", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  writeLastId(THREAD, "1");
  const live = later(channel, 3);
  history(channel, [later(channel, 2), live]);

  const done = chat.catchUp([THREAD]);
  chat.onCreate(live);
  await done;
  await drain();

  assert.deepStrictEqual(written(store).sort(), ["2", "3"]);
  // Mirrored live, it isn't written again without its place in the game
  assert.strictEqual(store.docs.get("3").plyIndex, 0);
});

test("a message deleted while it's fetched isn't written", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const gone = later(channel, 1);
  channel.isThread = () => true;
  channel.messages = {
    async fetch() {
      chat.onDelete(gone);
      return new Map([[gone.id, gone]]);
    },
  };
  await chat.catchUp([THREAD]);
  await drain();
  assert.strictEqual(store.docs.size, 0);
});

test("a caught-up author's name is the server's", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  let asked = 0;
  const guild = {
    members: {
      async fetch() {
        asked++;
        return { displayName: "Annie", displayAvatarURL: () => "annie.png" };
      },
    },
  };
  const fields = { member: null, guild, author: { id: "111", username: "a" } };
  history(channel, [later(channel, 1, fields), later(channel, 2, fields)]);
  await chat.catchUp([THREAD]);
  await drain();
  const { name, avatar } = store.docs.get("2");
  assert.deepStrictEqual(
    { name, avatar },
    { name: "Annie", avatar: "annie.png" },
  );
  assert.strictEqual(asked, 1);
});

test("the client is told of changes to messages it never saw", () => {
  const { partials } = util.createClient().options;
  assert.ok(partials.includes(Partials.Message));
  assert.ok(partials.includes(Partials.Channel));
});

test("lastId waits for every write of the page", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  writeLastId(THREAD, "0");
  history(
    channel,
    [1, 2, 3].map((id) => later(channel, id)),
  );
  store.failures = 1;

  const done = chat.catchUp([THREAD]);
  await settle();
  assert.strictEqual(store.docs.size, 2);
  assert.strictEqual(lastId(), "0");
  await drain();
  await done;
  assert.strictEqual(store.docs.size, 3);
  assert.strictEqual(lastId(), "3");
  assert.deepStrictEqual(errors, ["offline"]);
});

test("a page holding no chat still moves lastId on", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  writeLastId(THREAD, "0");
  history(channel, [later(channel, 1, { author: { id: "9", bot: true } })]);
  await chat.catchUp([THREAD]);
  await drain();
  assert.deepStrictEqual(store.calls, []);
  assert.strictEqual(lastId(), "1");
});

// What's said live after a catch-up that couldn't find the game mustn't move
// lastId past what was missed, which a later one then gets
async function missedThenCaughtUp({ channel, store, chat, drain }, repair) {
  chat.onCreate(later(channel, 3));
  await drain();
  assert.strictEqual(lastId(), "1");
  repair();
  await chat.catchUp([THREAD]);
  await drain();
  assert.strictEqual(store.docs.has("2"), true);
  assert.strictEqual(lastId(), "3");
}

test("a channel Discord couldn't be asked about isn't caught up", async (t) => {
  const context = setup(t);
  const { channel, client, errors, chat, drain } = context;
  writeLastId(THREAD, "1");
  history(
    channel,
    [2, 3].map((id) => later(channel, id)),
  );
  const { fetch } = client.channels;
  client.channels.fetch = async () => {
    throw new Error("503");
  };
  await chat.catchUp([THREAD]);
  await drain();
  assert.deepStrictEqual(errors, ["503"]);
  client.channels.fetch = fetch;
  await missedThenCaughtUp(context, () => {});
});

test("a channel whose game couldn't be read isn't caught up", async (t) => {
  const context = setup(t);
  const { channel, game, errors, chat, drain } = context;
  writeLastId(THREAD, "1");
  history(
    channel,
    [2, 3].map((id) => later(channel, id)),
  );
  const ptn = paths.ptnFile(game.gameId);
  const text = fs.readFileSync(ptn);
  fs.rmSync(ptn);
  fs.mkdirSync(ptn);
  const repair = () => {
    fs.rmdirSync(ptn);
    fs.writeFileSync(ptn, text);
  };
  await chat.catchUp([THREAD]);
  await drain();
  assert.strictEqual(errors.length, 1);
  repair();
  await missedThenCaughtUp(context, () => {});
});

test("a catch-up cut off by stopping leaves lastId", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  writeLastId(THREAD, "1");
  channel.isThread = () => true;
  channel.messages = {
    async fetch() {
      chat.stop();
      return new Map([["2", later(channel, 2)]]);
    },
  };
  await chat.catchUp([THREAD]);
  await drain();
  assert.deepStrictEqual(store.calls, []);
  assert.strictEqual(lastId(), "1");
});

test("catching up leaves a message mirrored live as it is", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const live = later(channel, 2);
  history(channel, [live]);
  chat.onCreate(live);
  await drain();
  const stored = store.docs.get("2");
  assert.strictEqual(stored.plyIndex, 0);

  for (let start = 0; start < 2; start++) {
    // As when lastId never got there
    writeLastId(THREAD, "1");
    await chat.catchUp([THREAD]);
    await drain();
    assert.deepStrictEqual(store.docs.get("2"), stored);
    assert.strictEqual(lastId(), "2");
  }
});

test("a caught-up channel's lastId reaches what was said meanwhile", async (t) => {
  const { channel, chat, drain } = setup(t);
  writeLastId(THREAD, "1");
  history(channel, []);
  const done = chat.catchUp([THREAD]);
  chat.onCreate(later(channel, 2));
  await done;
  await drain();
  assert.strictEqual(lastId(), "2");
});

test("an edit of a message being caught up reaches the stored one", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const old = later(channel, 2);
  store.docs.set("2", { text: "m2", plyIndex: 4 });
  history(channel, [old]);
  store.failures = 1;
  const done = chat.catchUp([THREAD]);
  await settle();
  chat.onUpdate(old, { ...old, content: "new", cleanContent: "new" });
  await drain();
  await done;
  const { text, plyIndex } = store.docs.get("2");
  assert.deepStrictEqual({ text, plyIndex }, { text: "new", plyIndex: 4 });
});

test("catching up keeps nothing it fetches in the cache", async (t) => {
  const { channel, chat } = setup(t);
  const asked = [];
  channel.isThread = () => true;
  const fetch = async (options) => {
    asked.push(options);
    return options.message
      ? later(channel, 1)
      : new Map([
          ["2", reply(channel, null, { id: "2", createdTimestamp, fetch })],
        ]);
  };
  const createdTimestamp = Date.now() + 2;
  channel.messages = { fetch };
  await chat.catchUp([THREAD]);
  assert.deepStrictEqual(asked, [
    { limit: 100, after: "0", cache: false },
    { message: "500", cache: false },
  ]);
});

// A server knowing of Alice, a role and a channel, as discord.js caches them
const guild = (members = [["1", { displayName: "Alice" }]]) => ({
  members: {
    cache: new Map(members),
    async fetch() {
      throw h.discordError(10007);
    },
  },
  roles: { cache: new Map([["7", { name: "judges" }]]) },
  channels: { cache: new Map([["9", { name: "games" }]]) },
});

const RAW = "**hi** <@1> and <#9> <:tak:5>";
const CLEAN = "**hi** @Alice and #games <:tak:5>";
const NAMES = { users: { 1: "Alice" }, channels: { 9: "games" } };

test("a message keeps its raw text and the names it mentions", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  chat.onCreate(message(channel, RAW, { cleanContent: CLEAN, guild: guild() }));
  await drain();
  const { text, content, mentions } = store.docs.get("1000");
  assert.deepStrictEqual(
    { text, content, mentions },
    { text: "**hi** @Alice and #games :tak:", content: RAW, mentions: NAMES },
  );
});

test("only what the text refers to is kept", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  // As a reply's ping is: mentioned, but nowhere in the text
  const mentions = { users: new Map([["2", { username: "bo" }]]) };
  chat.onCreate(
    message(channel, "<@&7> <@!3>", {
      guild: guild(),
      mentions: {
        users: new Map([...mentions.users, ["3", { username: "cy" }]]),
      },
    }),
  );
  await drain();
  assert.deepStrictEqual(store.docs.get("1000").mentions, {
    users: { 3: "cy" },
    roles: { 7: "judges" },
  });
});

test("a message with no mentions has no mentions field", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  // One that can't be named counts for nothing
  chat.onCreate(message(channel, "hi <@404> <#405>", { guild: guild() }));
  await drain();
  assert.strictEqual("mentions" in store.docs.get("1000"), false);
  assert.strictEqual("replyTo" in store.docs.get("1000"), false);
});

test("the raw text and its names are bounded", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const ids = Array.from({ length: 60 }, (_, i) => String(100 + i));
  const members = ids.map((id) => [id, { displayName: `m${id}` }]);
  const content = ids.map((id) => `<@${id}>`).join("") + "x".repeat(5000);
  chat.onCreate(message(channel, `<#9>${content}`, { guild: guild(members) }));
  await drain();
  const doc = store.docs.get("1000");
  assert.strictEqual(doc.content.length, 4000);
  assert.deepStrictEqual(doc.mentions.channels, { 9: "games" });
  assert.deepStrictEqual(Object.keys(doc.mentions.users), ids.slice(0, 49));
});

test("attachments are added to the raw text", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  chat.onCreate(
    message(channel, "<:tak:5>", {
      attachments: attachments("https://a", "https://b"),
    }),
  );
  await drain();
  assert.strictEqual(
    store.docs.get("1000").content,
    "<:tak:5>\nhttps://a\nhttps://b",
  );
});

test("an edit replaces the raw text and the names with it", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const edits = [];
  const { editChat } = store;
  store.editChat = (id, fields) => {
    edits.push(fields);
    return editChat(id, fields);
  };
  const first = message(channel, "hi", { guild: guild() });
  chat.onCreate(first);
  await drain();

  // A mention added by the edit is named, as the gateway brings the member
  const second = message(channel, "hi <@1>", {
    cleanContent: "hi @Alice",
    guild: guild([]),
    mentions: { members: new Map([["1", { displayName: "Alice" }]]) },
    ...editedAt(SENT + 5),
  });
  chat.onUpdate(first, second);
  await drain();
  assert.deepStrictEqual(edits, [
    {
      text: "hi @Alice",
      content: "hi <@1>",
      mentions: { users: { 1: "Alice" } },
      editedAt: new Date(SENT + 5),
    },
  ]);
  assert.deepStrictEqual(store.docs.get("1000").mentions, {
    users: { 1: "Alice" },
  });

  chat.onUpdate(second, message(channel, "bye", editedAt(SENT + 9)));
  await drain();
  assert.strictEqual(store.docs.get("1000").content, "bye");
  assert.strictEqual("mentions" in store.docs.get("1000"), false);
});

test("an edit that only the raw text shows is stored", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const first = message(channel, "<:tak:5>");
  chat.onCreate(first);
  await drain();
  chat.onUpdate(first, message(channel, "<:tak:6>", editedAt(SENT + 5)));
  await drain();
  assert.strictEqual(store.docs.get("1000").content, "<:tak:6>");
});

test("an edit before the first write replaces the names too", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const first = message(channel, "<@1>", { guild: guild() });
  chat.onCreate(first);
  chat.onUpdate(first, message(channel, "no one", editedAt(SENT + 5)));
  await drain();
  assert.strictEqual(store.docs.get("1000").content, "no one");
  assert.strictEqual("mentions" in store.docs.get("1000"), false);
});

// A reply to the message given, which is gone if there's none
function reply(channel, answered, { fetch, ...fields } = {}) {
  return message(channel, "yes", {
    type: 19,
    reference: { messageId: "500" },
    channel: {
      messages: {
        async fetch(options) {
          if (fetch) return fetch(options);
          if (!answered) throw h.discordError(10008);
          return answered;
        },
      },
    },
    ...fields,
  });
}

test("a reply says what it answers", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  const answered = message(channel, "<:tak:5> " + "x".repeat(200), {
    id: "500",
  });
  chat.onCreate(reply(channel, answered));
  await drain();
  assert.deepStrictEqual(store.docs.get("1000").replyTo, {
    id: "500",
    discordId: "111",
    name: "Ann",
    text: ":tak: " + "x".repeat(114),
  });
  assert.deepStrictEqual(errors, []);
});

test("a reply to a message sent from PTN Ninja names its sender", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const posted = message(channel, "gg", {
    id: "500",
    webhookId: "7",
    member: null,
    author: { id: "7", username: "Bob", bot: true },
  });
  chat.onCreate(reply(channel, posted));
  await drain();
  assert.deepStrictEqual(store.docs.get("1000").replyTo, {
    id: "500",
    discordId: null,
    name: "Bob",
    text: "gg",
  });

  store.docs.set("500", { discordId: "222", name: "Bobby" });
  chat.onCreate(reply(channel, posted, { id: "1001" }));
  await drain();
  const { discordId, name } = store.docs.get("1001").replyTo;
  assert.deepStrictEqual(
    { discordId, name },
    { discordId: "222", name: "Bobby" },
  );
});

test("a reply to a message still to be stored names its sender", async (t) => {
  const { channel, store, timers, chat, drain } = setup(t);
  store.failures = 1;
  const posted = message(channel, "gg", {
    id: "500",
    webhookId: "7",
    author: { id: "7", username: "Bob", bot: true },
  });
  chat.record(posted, { discordId: "222", name: "Bobby", avatar: null });
  await settle();
  assert.strictEqual(timers.length, 1);

  chat.onCreate(reply(channel, posted));
  await settle();
  assert.strictEqual(store.docs.has("500"), false);
  const { discordId, name } = store.docs.get("1000").replyTo;
  assert.deepStrictEqual(
    { discordId, name },
    { discordId: "222", name: "Bobby" },
  );
  await drain();
});

test("a reply is written when the store can't be read", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  store.readChat = async () => {
    throw new Error("offline");
  };
  const posted = message(channel, "gg", {
    id: "500",
    webhookId: "7",
    author: { id: "7", username: "Bob" },
  });
  chat.onCreate(reply(channel, posted));
  await drain();
  assert.strictEqual(store.docs.get("1000").replyTo.discordId, null);
  assert.deepStrictEqual(errors, ["offline"]);
});

test("a reply to a message that's gone says so", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  chat.onCreate(reply(channel, null));
  await drain();
  assert.deepStrictEqual(store.docs.get("1000").replyTo, {
    id: "500",
    gone: true,
  });
  assert.deepStrictEqual(errors, []);
});

test("a channel with no game has no reply looked up", async (t) => {
  const { channel, chat, drain } = setup(t, { seed: null });
  let asked = 0;
  chat.onCreate(reply(channel, null, { fetch: async () => asked++ }));
  await drain();
  assert.strictEqual(asked, 0);
});

test("caught-up messages carry the same fields", async (t) => {
  const { channel, store, errors, chat, drain } = setup(t);
  // Fetched messages come without members, so those named are asked for
  const server = guild([]);
  server.members.fetch = async (id) => {
    if (id === "1") return { displayName: "Alice" };
    throw h.discordError(10007);
  };
  const sent = reply(channel, later(channel, 1), {
    id: "2",
    createdTimestamp: Date.now() + 2,
    content: RAW,
    cleanContent: CLEAN,
    guild: server,
  });
  history(channel, [sent]);
  await chat.catchUp([THREAD]);
  await drain();
  const { content, mentions, replyTo } = store.docs.get("2");
  assert.deepStrictEqual(
    { content, mentions, replyTo },
    {
      content: RAW,
      mentions: NAMES,
      replyTo: { id: "500", discordId: "111", name: "Ann", text: "m1" },
    },
  );
  assert.deepStrictEqual(errors, []);
});

test("an edit heard while a caught-up reply is looked up is kept", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  let answer;
  const old = reply(channel, null, {
    id: "2",
    createdTimestamp: Date.now() + 2,
    fetch: () => new Promise((resolve) => (answer = resolve)),
  });
  history(channel, [old]);
  const done = chat.catchUp([THREAD]);
  await settle();
  chat.onUpdate(old, { ...old, content: "new", cleanContent: "new" });
  answer(later(channel, 1));
  await done;
  await drain();
  assert.strictEqual(store.docs.get("2").content, "new");
});

test("a deletion heard while a caught-up reply is looked up is kept", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  let answer;
  const old = reply(channel, null, {
    id: "2",
    createdTimestamp: Date.now() + 2,
    fetch: () => new Promise((resolve) => (answer = resolve)),
  });
  history(channel, [old]);
  const done = chat.catchUp([THREAD]);
  await settle();
  chat.onDelete(old);
  answer(later(channel, 1));
  await done;
  await drain();
  assert.strictEqual(store.docs.size, 0);
});

test("a stop while a page is fetched starts no lookups", async (t) => {
  const { channel, chat, drain } = setup(t);
  let asked = 0;
  channel.isThread = () => true;
  channel.messages = {
    async fetch() {
      chat.stop();
      const fields = {
        id: "2",
        createdTimestamp: Date.now() + 2,
        fetch: async () => asked++,
      };
      return new Map([["2", reply(channel, null, fields)]]);
    },
  };
  await chat.catchUp([THREAD]);
  await drain();
  assert.strictEqual(asked, 0);
});

test("a message sent from PTN Ninja stores its text as content", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const post = message(channel, "<:tak:5> <@1>", {
    webhookId: "7",
    guild: guild(),
    cleanContent: "<:tak:5> @Alice",
  });
  chat.record(post, { discordId: "222", name: "Bob", avatar: null });
  await drain();
  const doc = store.docs.get("1000");
  assert.strictEqual(doc.content, ":tak: @Alice");
  assert.strictEqual(doc.content, doc.text);
  assert.strictEqual("mentions" in doc, false);
});

test("an image is stored beside the text, not in it", async (t) => {
  const { channel, store, chat, drain } = setup(t, { images: fakeImages() });
  chat.onCreate(message(channel, "look", attached(PNG, PDF)));
  await drain();
  const { text, content, images } = store.docs.get("1000");
  assert.strictEqual(content, `look\n${PDF.url}`);
  assert.deepStrictEqual(images, [storedImage()]);
  assert.strictEqual(text, `look\n${PNG.url}\n${PDF.url}`);
});

test("a message of only an image has empty content", async (t) => {
  const { channel, store, chat, drain } = setup(t, { images: fakeImages() });
  chat.onCreate(message(channel, "", attached(PNG)));
  await drain();
  const { text, content } = store.docs.get("1000");
  assert.deepStrictEqual({ text, content }, { text: PNG.url, content: "" });
});

test("a message with no images has no images field", async (t) => {
  const images = fakeImages();
  const { channel, store, chat, drain } = setup(t, { images });
  chat.onCreate(message(channel, "look", attached(PDF)));
  await drain();
  assert.strictEqual("images" in store.docs.get("1000"), false);
  assert.deepStrictEqual(images.calls, []);
});

test("the message is written though its image can't be copied", async (t) => {
  const { createImages } = require("../mirror/images");
  const failures = [];
  const images = createImages({
    store: {},
    bucket: {},
    prefix: "",
    onError: (err) => failures.push(err.message),
    fetch: async () => {
      throw new Error("offline");
    },
    setTimeout: () => {},
  });
  const { channel, store, errors, chat } = setup(t, { images });
  chat.onCreate(message(channel, "look", attached(PNG)));
  await settle();
  await settle();
  assert.deepStrictEqual(store.docs.get("1000").images, [storedImage()]);
  assert.strictEqual(failures.length, 1);
  assert.deepStrictEqual(errors, []);
  chat.stop();
});

test("copying waits for the message's write", async (t) => {
  const images = fakeImages();
  const { channel, game, store, chat, drain } = setup(t, { images });
  store.failures = 1;
  chat.onCreate(message(channel, "look", attached(PNG)));
  await settle();
  assert.deepStrictEqual(store.calls, [["write", "1000"]]);
  assert.deepStrictEqual(images.calls, []);
  await drain();
  assert.deepStrictEqual(images.calls, [
    ["copy", { id: "1000", gameId: game.gameId, images: [storedImage()] }],
  ]);
});

test("an edit that removes an image removes its file, and keeps the other's address", async (t) => {
  const images = fakeImages();
  const { channel, game, store, chat, drain } = setup(t, { images });
  const other = { ...PNG, id: "7", url: "https://cdn/7?hm=1" };
  const added = { ...PNG, id: "8", url: "https://cdn/8?hm=1" };
  const first = message(channel, "look", attached(PNG, other));
  chat.onCreate(first);
  await drain();
  store.docs.get("1000").images.forEach((image) => {
    image.url = `https://ours/${image.id}`;
  });
  images.calls.length = 0;

  const fields = { ...attached(other, added), ...editedAt(SENT + 5) };
  chat.onUpdate(first, message(channel, "look", fields));
  await drain();
  const { gameId } = game;
  assert.deepStrictEqual(store.docs.get("1000").images, [
    storedImage("https://ours/7", other),
    storedImage(null, added),
  ]);
  assert.deepStrictEqual(images.calls, [
    ["remove", { id: "1000", gameId, imageIds: ["5"] }],
    ["copy", { id: "1000", gameId, images: [storedImage(null, added)] }],
  ]);
});

test("an edit before the first write is landed copies only what's left", async (t) => {
  const images = fakeImages();
  const { channel, store, chat, drain } = setup(t, { images });
  const other = { ...PNG, id: "7", url: "https://cdn/7?hm=1" };
  // The write is under way as the edit comes
  const { writeChat } = store;
  let land;
  store.writeChat = async (...args) => {
    store.writeChat = writeChat;
    await new Promise((resolve) => (land = resolve));
    return writeChat(...args);
  };
  const first = message(channel, "look", attached(PNG, other));
  chat.onCreate(first);
  await settle();
  const fields = { ...attached(other), ...editedAt(SENT + 5) };
  chat.onUpdate(first, message(channel, "look", fields));
  land();
  await drain();
  const left = [storedImage(null, other)];
  assert.deepStrictEqual(store.docs.get("1000").images, left);
  assert.deepStrictEqual(
    images.calls.map(([method, { images }]) => [method, images]),
    [["copy", left]],
  );

  chat.onCreate(message(channel, "one", { id: "1001", ...attached(PNG) }));
  chat.onUpdate(
    message(channel, "one", { id: "1001", ...attached(PNG) }),
    message(channel, "none", { id: "1001", ...editedAt(SENT + 5) }),
  );
  await drain();
  assert.strictEqual("images" in store.docs.get("1001"), false);
});

test("a new signature on the same attachment is no edit", async (t) => {
  const { channel, store, chat, drain } = setup(t, { images: fakeImages() });
  const resigned = (attachment) => ({
    ...attachment,
    url: attachment.url.replace(/hm=.*/, "hm=new"),
  });
  const first = message(channel, "look", attached(PNG, PDF));
  const second = message(channel, "look", {
    ...attached(resigned(PNG), resigned(PDF)),
    ...editedAt(SENT + 5),
  });
  chat.onUpdate(first, second);
  await drain();
  assert.deepStrictEqual(store.calls, []);
});

test("deleting a message removes its files; one with no images asks for nothing", async (t) => {
  const images = fakeImages();
  const { channel, game, chat, drain } = setup(t, { images });
  const pictured = message(channel, "look", attached(PNG));
  const plain = message(channel, "hi", { id: "1001" });
  chat.onCreate(pictured);
  chat.onCreate(plain);
  await drain();
  images.calls.length = 0;
  chat.onDelete(pictured);
  chat.onDelete(plain);
  await drain();
  assert.deepStrictEqual(images.calls, [
    ["removeMessage", { id: "1000", gameId: game.gameId }],
  ]);
});

test("an edit that leaves no chat removes the message's files", async (t) => {
  const images = fakeImages();
  const { channel, game, chat, drain } = setup(t, { images });
  const first = message(channel, "look", attached(PNG));
  chat.onCreate(first);
  await drain();
  images.calls.length = 0;
  chat.onUpdate(first, message(channel, "a1", editedAt(SENT + 5)));
  await drain();
  assert.deepStrictEqual(images.calls, [
    ["removeMessage", { id: "1000", gameId: game.gameId }],
  ]);
});

test("a caught-up message's images are copied; one already stored isn't copied again", async (t) => {
  const images = fakeImages();
  const { channel, game, store, chat, drain } = setup(t, { images });
  store.docs.set("1", { gameId: game.gameId, images: [storedImage()] });
  history(channel, [
    later(channel, 1, attached(PNG)),
    later(channel, 2, attached(PNG)),
  ]);
  await chat.catchUp([THREAD]);
  await drain();
  assert.deepStrictEqual(images.calls, [
    ["copy", { id: "2", gameId: game.gameId, images: [storedImage()] }],
  ]);
  assert.strictEqual(store.docs.get("2").content, "m2");
});

test("no more is caught up while a page's images are being copied", async (t) => {
  const images = fakeImages();
  let copied;
  images.settled = () =>
    images.calls.length
      ? new Promise((resolve) => (copied = resolve))
      : Promise.resolve();
  const { channel, chat } = setup(t, { images });
  const sent = Array.from({ length: 101 }, (_, i) => later(channel, i + 1));
  Object.assign(sent[0], attached(PNG));
  const asked = history(channel, sent);
  const done = chat.catchUp([THREAD]);
  await settle();
  await settle();
  assert.deepStrictEqual(asked, ["0"]);
  // Nothing of the page is left to do over
  assert.strictEqual(lastId(), "100");
  images.calls.length = 0;
  copied();
  await done;
  assert.deepStrictEqual(asked, ["0", "100"]);
});

test("a failing image doesn't hold the next page", async (t) => {
  const { createImages } = require("../mirror/images");
  const delays = [];
  const images = createImages({
    store: {},
    bucket: {},
    onError: () => {},
    fetch: async () => {
      throw new Error("offline");
    },
    // Never fired
    setTimeout: (callback, ms) => void delays.push(ms),
  });
  const { channel, store, chat } = setup(t, { images });
  const sent = Array.from({ length: 101 }, (_, i) => later(channel, i + 1));
  Object.assign(sent[0], attached(PNG));
  history(channel, sent);
  const done = chat.catchUp([THREAD]);
  for (let i = 0; i < 20; i++) await settle();
  assert.deepStrictEqual(delays, [5000]);
  assert.strictEqual(store.docs.has("101"), true);
  await done;
  chat.stop();
});

test("an edit during a copy doesn't lose the image", async (t) => {
  const { createImages } = require("../mirror/images");
  const files = new Map();
  const timers = [];
  let fetches = 0;
  let puts = 0;
  let land;
  // Filled in by setup()
  const store = {};
  const images = createImages({
    store,
    bucket: {
      async put(path) {
        if (++puts > 1) throw new Error("offline");
        await new Promise((resolve) => (land = resolve));
        files.set(path, true);
      },
      remove: async (path) => void files.delete(path),
      addressOf: (path) => path,
    },
    onError: () => {},
    fetch: async () => {
      fetches++;
      return new Response("x");
    },
    setTimeout: (callback) => void timers.push(callback),
  });
  const world = setup(t, { images });
  const { channel, chat } = world;
  store.readChat = world.store.readChat;
  store.setImageUrl = async (id, imageId, url) => {
    const found = world.store.docs
      .get(id)
      ?.images?.find((image) => image.id === imageId);
    if (found) found.url = url;
    return !!found;
  };
  const first = message(channel, "look", attached(PNG));
  chat.onCreate(first);
  while (!land) await settle();
  const fields = { ...attached(PNG), ...editedAt(SENT + 5) };
  chat.onUpdate(first, message(channel, "see", fields));
  await settle();
  assert.strictEqual(world.store.docs.get("1000").content, "see");
  land();
  for (let i = 0; i < 20; i++) {
    await settle();
    timers.splice(0).forEach((fire) => fire());
  }
  await images.idle();
  const [{ url }] = world.store.docs.get("1000").images;
  assert.ok(url);
  assert.deepStrictEqual([...files.keys()], [url]);
  assert.strictEqual(fetches, 1);
});

test("a reply to a bare image names the file", async (t) => {
  const { channel, store, chat, drain } = setup(t, { images: fakeImages() });
  const bare = message(channel, "", { id: "500", ...attached(PNG) });
  chat.onCreate(reply(channel, bare));
  const captioned = message(channel, "mine", { id: "500", ...attached(PNG) });
  chat.onCreate(reply(channel, captioned, { id: "1001" }));
  await drain();
  assert.strictEqual(store.docs.get("1000").replyTo.text, "board.png");
  assert.strictEqual(store.docs.get("1001").replyTo.text, "mine");
});

test("without a bucket, attachments are stored as they were", async (t) => {
  const { channel, store, chat, drain } = setup(t);
  const both = `look\n${PNG.url}\n${PDF.url}`;
  const first = message(channel, "look", attached(PNG, PDF));
  chat.onCreate(first);
  await drain();
  const doc = store.docs.get("1000");
  assert.strictEqual(doc.content, both);
  assert.strictEqual(doc.text, both);
  assert.strictEqual("images" in doc, false);

  const fields = { ...attached(PNG), ...editedAt(SENT + 5) };
  const second = message(channel, "look", fields);
  chat.onUpdate(first, second);
  await drain();
  assert.strictEqual(store.docs.get("1000").content, `look\n${PNG.url}`);
  assert.strictEqual("images" in store.docs.get("1000"), false);
  chat.onDelete(second);
  await drain();
  assert.strictEqual(store.docs.size, 0);
});

test("stopping the chat stops its images", (t) => {
  const images = fakeImages();
  let stops = 0;
  images.stop = () => stops++;
  setup(t, { images }).chat.stop();
  assert.strictEqual(stops, 1);
});
