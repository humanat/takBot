// Posts in a channel under a member's name and avatar, through a webhook of
// takBot's own, for a message sent from PTN Ninja
const WEBHOOK_NAME = "PTN Ninja";
const UNKNOWN_WEBHOOK = 10015;
const MAX_USERNAME_LENGTH = 80;

// Each client's webhooks, by the id of the channel they belong to
const remembered = new WeakMap();

// Discord refuses a webhook's name with either of these in it
const webhookUsername = (name) =>
  name.replace(/d(?=iscord)|c(?=lyde)/gi, "$&-").slice(0, MAX_USERNAME_LENGTH);

async function findWebhook(client, channel) {
  const webhooks = await channel.fetchWebhooks();
  const own = [...webhooks.values()].find(
    ({ owner, token }) => owner?.id === client.user.id && token,
  );
  return own ?? channel.createWebhook({ name: WEBHOOK_NAME });
}

// The channel's webhook, asked for once however many are waiting for it
function webhookOf(client, channel) {
  if (!remembered.has(client)) remembered.set(client, new Map());
  const webhooks = remembered.get(client);
  let webhook = webhooks.get(channel.id);
  if (!webhook) {
    webhook = findWebhook(client, channel);
    webhooks.set(channel.id, webhook);
    webhook.catch(() => webhooks.delete(channel.id));
  }
  return webhook;
}

// Forget the channel's webhook, unless another has taken its place
function forget(client, channel, webhook) {
  const webhooks = remembered.get(client);
  if (webhooks.get(channel.id) === webhook) webhooks.delete(channel.id);
}

// The text channel behind a channel or thread: a thread's parent, or itself.
// Fetching a parent caches it, for the thread to find.
async function textChannelOf(client, channel) {
  if (!channel.isThread()) return channel;
  return channel.parent ?? (await client.channels.fetch(channel.parentId));
}

// Post the text in the channel or thread, resolving with the message made
async function postAs({ client, channel, member, text }) {
  const isThread = channel.isThread();
  // A webhook belongs to a text channel, and posts into its threads
  const home = await textChannelOf(client, channel);
  const options = {
    content: text,
    username: webhookUsername(member.displayName),
    avatarURL: member.displayAvatarURL({ size: 128 }),
    threadId: isThread ? channel.id : undefined,
    allowedMentions: { parse: [] },
  };

  const webhook = webhookOf(client, home);
  try {
    return await (await webhook).send(options);
  } catch (err) {
    if (err.code !== UNKNOWN_WEBHOOK) throw err;
    // It has been deleted
    forget(client, home, webhook);
    return (await webhookOf(client, home)).send(options);
  }
}

module.exports = { postAs, textChannelOf };
