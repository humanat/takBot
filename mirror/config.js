// The optional mirror.json, which turns the Firestore mirror on
const fs = require("fs");
const path = require("path");

function invalid(what) {
  return new Error(`mirror.json: ${what}`);
}

// The config with its defaults filled in, or null when there's no file
function loadConfig(file = path.join(__dirname, "..", "mirror.json")) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw invalid(`invalid JSON (${err.message})`);
  }

  const config = {
    guilds: {},
    appUrl: null,
    requests: true,
    chat: true,
    seeks: true,
    seekPingRole: null,
    storageBucket: null,
    ...parsed,
  };
  if (typeof config.projectId !== "string" || !config.projectId) {
    throw invalid("projectId is missing or not a string");
  }
  // Never assumed: without one, the games go to production's collection
  if (config.collectionPrefix === undefined) {
    throw invalid('collectionPrefix is required ("" for production)');
  }
  if (typeof config.collectionPrefix !== "string") {
    throw invalid("collectionPrefix must be a string");
  }
  // It becomes part of a collection's name, where a "/" would change the path
  if (!/^[A-Za-z0-9_]*$/.test(config.collectionPrefix)) {
    throw invalid("collectionPrefix may only have letters, digits and _");
  }
  if (Object.prototype.toString.call(config.guilds) !== "[object Object]") {
    throw invalid("guilds must be an object");
  }
  for (const [guildId, guild] of Object.entries(config.guilds)) {
    const channelId = guild?.homeChannelId;
    if (
      channelId !== undefined &&
      !(typeof channelId === "string" && /^\d+$/.test(channelId))
    ) {
      throw invalid(
        `homeChannelId of guild ${guildId} must be a string of digits`,
      );
    }
  }
  if (typeof config.requests !== "boolean") {
    throw invalid("requests must be true or false");
  }
  if (typeof config.chat !== "boolean") {
    throw invalid("chat must be true or false");
  }
  if (typeof config.seeks !== "boolean") {
    throw invalid("seeks must be true or false");
  }
  const role = config.seekPingRole;
  if (role !== null && !(typeof role === "string" && /^\d+$/.test(role))) {
    throw invalid("seekPingRole must be a string of digits or null");
  }
  const bucket = config.storageBucket;
  if (bucket !== null && !(typeof bucket === "string" && bucket)) {
    throw invalid("storageBucket must be a bucket's name or null");
  }
  if (config.appUrl !== null) {
    if (
      typeof config.appUrl !== "string" ||
      !/^https?:\/\/[^/]/.test(config.appUrl)
    ) {
      throw invalid("appUrl must be an http(s) URL");
    }
    config.appUrl = config.appUrl.replace(/\/+$/, "");
  }
  return config;
}

module.exports = { loadConfig };
