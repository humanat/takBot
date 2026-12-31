const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");
const resign = require("../commands/resign");
const { createRemoteMessage, runRemote } = require("../remote");

const remote = (channel, member) => createRemoteMessage({ channel, member });

test("player 1 resigning records 0-1", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const ix = h.interaction(channel, ann());
  await resign.execute(ix);
  assert.match(ix.replies[0].content, /^GG <@\d+>! Game Ended 0-1\n/);
  assert.strictEqual(util.isGameOngoing({ channel }), false);
  assert.ok(fs.readFileSync(paths.resultsFile(), "utf8").includes(", 0-1"));
  assert.strictEqual(channel.name, "Ann-vs-Bob");
});

test("player 2 resigning records 1-0", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const ix = h.interaction(channel, bob());
  await resign.execute(ix);
  assert.match(ix.replies[0].content, /^GG <@\d+>! Game Ended 1-0\n/);
  assert.strictEqual(util.isGameOngoing({ channel }), false);
  assert.ok(fs.readFileSync(paths.resultsFile(), "utf8").includes(", 1-0"));
});

test("a non-player can't resign the game", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  h.seedGame(channel);
  const ix = h.interaction(channel, h.fakeMember("333", "Cy"));
  await resign.execute(ix);
  assert.deepStrictEqual(ix.replies, [
    { content: "You are not an active player.", ephemeral: true },
  ]);
  assert.strictEqual(util.isGameOngoing({ channel }), true);
  assert.strictEqual(fs.existsSync(paths.resultsFile()), false);
});

for (const [how, resignAgain] of [
  [
    "from a remote message",
    async (channel) => {
      const out = await runRemote(
        (m) => resign.execute(m),
        remote(channel, ann()),
      );
      assert.deepStrictEqual(out, {
        ok: false,
        error: "There is no ongoing game in this channel.",
      });
    },
  ],
  [
    "through Discord",
    async (channel) => {
      const ix = h.interaction(channel, ann());
      await resign.execute(ix);
      assert.deepStrictEqual(ix.replies, [
        {
          content: "There is no ongoing game in this channel.",
          ephemeral: true,
        },
      ]);
    },
  ],
]) {
  test(`resigning a finished game ${how} is refused`, async (t) => {
    h.useTempRoot(t);
    const channel = h.fakeChannel("900", "Ann-🆚-Bob");
    h.seedGame(channel);
    await resign.execute(h.interaction(channel, ann()));
    const results = fs.readFileSync(paths.resultsFile(), "utf8");
    const sent = channel.sent.length;
    await resignAgain(channel);
    assert.strictEqual(fs.readFileSync(paths.resultsFile(), "utf8"), results);
    assert.strictEqual(channel.sent.length, sent);
  });
}

test("a remote resignation says who resigned, and pings nobody", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const game = h.seedGame(channel);
  await runRemote((m) => resign.execute(m), remote(channel, ann()));
  const [post, notice] = channel.sent;
  assert.strictEqual(
    post.content,
    `**Ann** resigned. GG <@222>! Game Ended 0-1\nHere's a link to the completed game:\nID: [${game.gameId}](${util.getLink(game.gameId)})`,
  );
  assert.deepStrictEqual(post.allowedMentions, { users: [] });
  assert.match(notice.content, /^This channel will self-destruct /);
  assert.deepStrictEqual(notice.allowedMentions, { users: [] });
  assert.strictEqual(channel.sent.length, 2);
});

test("a resignation through Discord is posted as before", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900", "Ann-🆚-Bob");
  const game = h.seedGame(channel);
  const ix = h.interaction(channel, ann());
  await resign.execute(ix);
  assert.deepStrictEqual(ix.replies, [
    {
      content: `GG <@222>! Game Ended 0-1\nHere's a link to the completed game:\nID: [${game.gameId}](${util.getLink(game.gameId)})`,
      ephemeral: false,
    },
  ]);
  assert.strictEqual(channel.sent[0].allowedMentions, undefined);
});
