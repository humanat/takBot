// A stand-in for a Discord message, so game actions can be run by a caller
// that isn't one (a request from a web app, say). It has no reply(), so
// takBot posts normal output to the channel; private (ephemeral) replies are
// recorded as a rejection instead of being sent.
function createRemoteMessage({ channel, member }) {
  return {
    isRemote: true,
    channel,
    channelId: channel.id,
    author: member,
    member,
    user: member.user,
    rejection: null,
    result: {},
    // Set by a new game, whether or not it then fails
    madeThread: false,
  };
}

async function runRemote(action, msg) {
  try {
    await action(msg);
  } catch (err) {
    console.error(err);
    return { ok: false, error: "Something went wrong." };
  }
  if (msg.rejection) return { ok: false, error: msg.rejection };
  return { ok: true, ...msg.result };
}

module.exports = { createRemoteMessage, runRemote };
