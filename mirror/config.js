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

  const config = { collectionPrefix: "", guilds: {}, appUrl: null, ...parsed };
  if (!config.projectId) {
    throw invalid("projectId is missing");
  }
  // It becomes part of a collection's name, where a "/" would change the path
  if (!/^[A-Za-z0-9_]*$/.test(config.collectionPrefix)) {
    throw invalid("collectionPrefix may only have letters, digits and _");
  }
  return config;
}

module.exports = { loadConfig };
