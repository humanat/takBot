const path = require("path");

const defaultRoot = __dirname;
let root = defaultRoot;

// Where takBot keeps its files: data/, ptn/ and results.db.
// Tests point this at a temporary folder.
function setRoot(dir) {
  root = dir;
}

function getRoot() {
  return root;
}

function channelDir(channelId) {
  return path.join(root, "data", channelId);
}

function ptnFile(gameId) {
  return path.join(root, "ptn", `${gameId}.ptn`);
}

function resultsFile() {
  return path.join(root, "results.db");
}

function seeksFile() {
  return path.join(root, "data", "seeks.json");
}

module.exports = {
  setRoot,
  getRoot,
  channelDir,
  ptnFile,
  resultsFile,
  seeksFile,
};
