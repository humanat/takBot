const test = require("node:test");
const assert = require("node:assert");
const util = require("../util");
const h = require("./helpers");

const ann = () => h.fakeMember("111", "Ann");
const bob = () => h.fakeMember("222", "Bob");

test("the message fakes are shaped like Discord's", () => {
  const channel = h.fakeChannel("900");
  for (const [msg, type] of [
    [h.discordMessage(channel, ann(), "a1"), 0],
    [h.replyingMessage(channel, ann(), "a1"), 19],
  ]) {
    assert.strictEqual(msg.type, type);
    assert.strictEqual(typeof msg.reply, "function");
    assert.strictEqual(msg.fetchReply, undefined);
  }
  assert.strictEqual(
    typeof h.interaction(channel, ann()).fetchReply,
    "function",
  );
});

for (const [what, make] of [
  ["a typed move", h.discordMessage],
  ["a move typed as a reply", h.replyingMessage],
]) {
  test(`a private response to ${what} replies to it, returns the reply and logs nothing`, async (t) => {
    h.useTempRoot(t);
    const logged = t.mock.method(console, "error", () => {});
    const channel = h.fakeChannel("900", "Ann-🆚-Bob");
    h.seedGame(channel);
    const msg = make(channel, ann(), "z9");
    const out = await util.handleMove(msg, "z9");
    assert.deepStrictEqual(msg.replies, [
      { content: "Invalid move.", ephemeral: true },
    ]);
    assert.strictEqual(out.content, "Invalid move.");
    assert.strictEqual(logged.mock.callCount(), 0);
    assert.strictEqual(channel.sent.length, 0);
  });

  test(`${what} posts its board to the channel, not as a reply`, async (t) => {
    h.useTempRoot(t);
    const logged = t.mock.method(console, "error", () => {});
    const channel = h.fakeChannel("900", "Ann-🆚-Bob");
    h.seedGame(channel);
    const msg = make(channel, ann(), "a1");
    await util.handleMove(msg, "a1");
    assert.strictEqual(msg.replies.length, 0);
    assert.strictEqual(channel.sent.length, 1);
    assert.match(channel.sent[0].content, /^a1 \| /);
    assert.strictEqual(channel.sent[0].files[0].name, "1w.png");
    assert.strictEqual(logged.mock.callCount(), 0);
  });

  test(`a game-ending move from ${what} pins the final board`, async (t) => {
    h.useTempRoot(t);
    const logged = t.mock.method(console, "error", () => {});
    const channel = h.fakeChannel("900", "Ann-🆚-Bob");
    h.seedGame(channel, { size: 3 });
    await h.play(channel, ["a3", "a1", "b1", "b3"]);
    const msg = make(channel, ann(), "c1");
    await util.handleMove(msg, "c1");
    assert.strictEqual(msg.replies.length, 0);
    const end = channel.sent.find((m) => /Game Ended R-0/.test(m.content));
    assert.ok(end);
    assert.strictEqual(end.pinned, true);
    assert.strictEqual(logged.mock.callCount(), 0);
  });
}

test("a slash command is answered and fetched as before", async (t) => {
  h.useTempRoot(t);
  const channel = h.fakeChannel("900");
  const ix = h.interaction(channel, ann());
  const out = await util.sendMessage(ix, "hi", true);
  assert.deepStrictEqual(ix.replies, [{ content: "hi", ephemeral: true }]);
  assert.strictEqual(out.content, "hi");
  // answered already: a follow-up goes to the channel
  await util.sendMessage(ix, "again");
  assert.deepStrictEqual(
    channel.sent.map((m) => m.content),
    ["again"],
  );
});
