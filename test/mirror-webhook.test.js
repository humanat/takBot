const test = require("node:test");
const assert = require("node:assert");
const { postAs } = require("../mirror/webhook");

const BOT = "999";

const unknownWebhook = () =>
  Object.assign(new Error("Unknown Webhook"), { code: 10015 });

function fakeWebhook(ownerId = BOT, token = "secret") {
  const webhook = {
    owner: { id: ownerId },
    token,
    sent: [],
    async send(options) {
      webhook.sent.push(options);
      return { id: String(webhook.sent.length) };
    },
  };
  return webhook;
}

// A text channel with the webhooks given, and a thread of it
function setup(...hooks) {
  const channel = {
    id: "500",
    hooks,
    fetches: 0,
    created: [],
    isThread: () => false,
    async fetchWebhooks() {
      channel.fetches++;
      return new Map(channel.hooks.map((hook, i) => [String(i), hook]));
    },
    async createWebhook(options) {
      channel.created.push(options);
      const webhook = fakeWebhook();
      channel.hooks.push(webhook);
      return webhook;
    },
  };
  const thread = {
    id: "900",
    parentId: "500",
    parent: channel,
    isThread: () => true,
  };
  const client = {
    user: { id: BOT },
    channels: { fetch: async (id) => (id === "500" ? channel : null) },
  };
  return { channel, thread, client };
}

const member = (displayName = "Ann") => ({
  displayName,
  displayAvatarURL: ({ size }) => `https://cdn/ann.png?size=${size}`,
});

test("in a thread, the parent's webhook posts to the thread", async () => {
  const hook = fakeWebhook();
  const { thread, client } = setup(hook);
  const message = await postAs({
    client,
    channel: thread,
    member: member(),
    text: "hi",
  });
  assert.deepStrictEqual(message, { id: "1" });
  assert.deepStrictEqual(hook.sent, [
    {
      content: "hi",
      username: "Ann",
      avatarURL: "https://cdn/ann.png?size=128",
      threadId: "900",
      allowedMentions: { parse: [] },
    },
  ]);
});

test("in a channel, its own webhook posts with no thread", async () => {
  const hook = fakeWebhook();
  const { channel, client } = setup(hook);
  await postAs({ client, channel, member: member(), text: "hi" });
  assert.strictEqual(hook.sent[0].threadId, undefined);
});

test("a parent that isn't cached is fetched", async () => {
  const hook = fakeWebhook();
  const { thread, client } = setup(hook);
  thread.parent = null;
  await postAs({ client, channel: thread, member: member(), text: "hi" });
  assert.strictEqual(hook.sent[0].threadId, "900");
});

test("a webhook is created when there is none of takBot's", async () => {
  const other = fakeWebhook("111");
  const tokenless = fakeWebhook(BOT, null);
  const { channel, thread, client } = setup(other, tokenless);
  await postAs({ client, channel: thread, member: member(), text: "hi" });
  assert.deepStrictEqual(channel.created, [{ name: "PTN Ninja" }]);
  assert.strictEqual(other.sent.length, 0);
  assert.strictEqual(tokenless.sent.length, 0);
  assert.strictEqual(channel.hooks[2].sent.length, 1);
});

test("the webhook is remembered for the channel", async () => {
  const hook = fakeWebhook();
  const { channel, thread, client } = setup(hook);
  await Promise.all([
    postAs({ client, channel: thread, member: member(), text: "one" }),
    postAs({ client, channel, member: member(), text: "two" }),
  ]);
  await postAs({ client, channel: thread, member: member(), text: "three" });
  assert.strictEqual(channel.fetches, 1);
  assert.strictEqual(hook.sent.length, 3);
});

test("a webhook that's gone is found again, and sent to once more", async () => {
  const gone = fakeWebhook();
  const { channel, thread, client } = setup(gone);
  await postAs({ client, channel: thread, member: member(), text: "one" });
  gone.send = async () => {
    throw unknownWebhook();
  };
  channel.hooks = [];
  await postAs({ client, channel: thread, member: member(), text: "two" });
  assert.strictEqual(channel.fetches, 2);
  assert.strictEqual(channel.hooks[0].sent[0].content, "two");
});

test("a second Unknown Webhook is thrown", async () => {
  const hook = fakeWebhook();
  let sends = 0;
  hook.send = async () => {
    sends++;
    throw unknownWebhook();
  };
  const { thread, client } = setup(hook);
  await assert.rejects(
    postAs({ client, channel: thread, member: member(), text: "hi" }),
    { code: 10015 },
  );
  assert.strictEqual(sends, 2);
});

test("another failure to send is thrown, and not tried again", async () => {
  const hook = fakeWebhook();
  let sends = 0;
  hook.send = async () => {
    sends++;
    throw new Error("offline");
  };
  const { thread, client } = setup(hook);
  await assert.rejects(
    postAs({ client, channel: thread, member: member(), text: "hi" }),
    /offline/,
  );
  assert.strictEqual(sends, 1);
});

test("a failure to find the webhook isn't remembered", async () => {
  const hook = fakeWebhook();
  const { channel, thread, client } = setup(hook);
  const fetchWebhooks = channel.fetchWebhooks;
  channel.fetchWebhooks = async () => {
    throw new Error("Missing Permissions");
  };
  await assert.rejects(
    postAs({ client, channel: thread, member: member(), text: "one" }),
    /Missing Permissions/,
  );
  channel.fetchWebhooks = fetchWebhooks;
  await postAs({ client, channel: thread, member: member(), text: "two" });
  assert.strictEqual(hook.sent.length, 1);
});

test("@everyone is sent as text that pings nobody", async () => {
  const hook = fakeWebhook();
  const { thread, client } = setup(hook);
  await postAs({
    client,
    channel: thread,
    member: member(),
    text: "@everyone",
  });
  assert.strictEqual(hook.sent[0].content, "@everyone");
  assert.deepStrictEqual(hook.sent[0].allowedMentions, { parse: [] });
});

for (const [name, username] of [
  ["Discord Fan", "D-iscord Fan"],
  ["DISCORDclyde discord", "D-ISCORDc-lyde d-iscord"],
  ["x".repeat(100), "x".repeat(80)],
  [`${"x".repeat(74)}Discord`, `${"x".repeat(74)}D-isco`],
]) {
  test(`${name} posts under a name Discord takes`, async () => {
    const hook = fakeWebhook();
    const { thread, client } = setup(hook);
    await postAs({
      client,
      channel: thread,
      member: member(name),
      text: "hi",
    });
    assert.strictEqual(hook.sent[0].username, username);
  });
}
