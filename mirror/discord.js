// Where in Discord a channel is, kept in its folder
const fs = require("fs");
const path = require("path");
const paths = require("../paths");

function readDiscordFile(file) {
  try {
    const { guildId, parentId } = JSON.parse(fs.readFileSync(file, "utf8"));
    return guildId ? { guildId, parentId } : null;
  } catch {
    // Absent or damaged: it's fetched again
    return null;
  }
}

const discordFile = (channelId) =>
  path.join(paths.channelDir(channelId), "meta", "discord.json");

// The channel's guild and parent, from its folder or else from Discord. null
// when the channel can't be fetched, isn't in a guild or has no folder.
async function resolveDiscord(client, channelId, onError = console.error) {
  const file = discordFile(channelId);
  const saved = readDiscordFile(file);
  if (saved) return saved;

  let channel;
  try {
    channel = await client.channels.fetch(channelId);
  } catch (err) {
    onError(err);
    return null;
  }
  if (!channel?.guildId) return null;
  const discord = {
    guildId: channel.guildId,
    parentId: channel.parentId ?? null,
  };

  try {
    // Never makes the folder: it may have been deleted during the fetch
    fs.writeFileSync(file, JSON.stringify(discord));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    onError(err);
  }
  return discord;
}

module.exports = { discordFile, readDiscordFile, resolveDiscord };
