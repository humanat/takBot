// Reads the PTN files takBot writes (see createPtnFile, addPlyToPtnFile and
// addToHistoryFile in util.js).
const util = require("../util");
const { Ply } = require("../TPS-Ninja/src/Ply");

const TAG = /^\s*\[(\w+)\s+"(.*?)"\]/;
// A comment, a stray brace (unreadable) or a word
const TOKEN = /\{[^}]*\}|[{}]|[^\s{}]+/g;
const RESULTS = ["R-0", "0-R", "F-0", "0-F", "1-0", "0-1", "1/2-1/2"];
// These describe a session or an ending, not the game being set up
const SKIPPED_TAGS = ["date", "time", "site", "result"];

// The same route as handleMove, so plies come out as takBot writes them
function readPly(token) {
  const parsed = util.parsePly(token);
  if (!parsed) {
    throw new Error(`Unreadable PTN: ${token}`);
  }
  return new Ply(parsed.ply.replace("’", "'").replace("”", '"')).toString();
}

function parsePtn(text) {
  const tags = {};
  let resultTag = "";
  let body = text;
  let match;
  while ((match = body.match(TAG))) {
    const key = match[1].toLowerCase();
    if (key === "result") {
      resultTag = match[2];
    } else if (!SKIPPED_TAGS.includes(key) && !(key in tags)) {
      tags[key] = match[2];
    }
    body = body.slice(match[0].length);
  }

  const plies = [];
  let endingResult = "";
  for (const token of body.match(TOKEN) || []) {
    if (token.length > 1 && token.startsWith("{")) {
      const comment = token.slice(1, -1).trim();
      if (comment && plies.length) {
        plies[plies.length - 1].comments.push(comment);
      }
    } else if (RESULTS.includes(token)) {
      endingResult = token;
    } else {
      plies.push({ ply: readPly(token), comments: [] });
      endingResult = "";
    }
  }

  return { tags, plies, result: resultTag || endingResult };
}

module.exports = { parsePtn };
