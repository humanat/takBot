// Builds the two documents a game is mirrored as, from takBot's own files.
// Only reads them: takBot's files are the authority.
const fs = require("fs");
const path = require("path");
const paths = require("../paths");
const util = require("../util");
const { Board } = require("../TPS-Ninja/src/Board");
const { sanitizeOptions } = require("../TPS-Ninja/src/options");
const { parsePtn } = require("./ptn");

const COUNT_TAGS = ["caps", "flats", "caps1", "flats1", "caps2", "flats2"];
const BOARD_PREFS = ["flatCounts", "stackCounts", "showRoads"];

// The position and the board's own result ("" while unfinished) after playing
// the plies from the tags' starting position. Throws on an illegal ply.
function replay(tags, plies) {
  const options = {
    tps: tags.tps || Number(tags.size),
    // As util.drawBoard does: the renderer knows a no-edge swap only as a swap
    opening: tags.opening === "no-edge swap" ? "swap" : tags.opening || "swap",
  };
  for (const key of ["komi", ...COUNT_TAGS]) {
    if (tags[key] !== undefined) options[key] = Number(tags[key]);
  }
  const board = new Board(sanitizeOptions(options));
  if (board.errors.length) {
    throw new Error(board.errors[0]);
  }
  plies.forEach(({ ply }) => board.doPly(ply));
  return { tps: board.getTPS(), result: board.result };
}

// The result results.db has for a game, or ""
function resultFromHistory(gameId) {
  let history;
  try {
    history = fs.readFileSync(paths.resultsFile(), "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return "";
  }
  const row = history
    .split("\n")
    .find((line) => line.startsWith(`${gameId}, `));
  return row ? row.slice(row.lastIndexOf(",") + 1).trim() : "";
}

function buildTags(tags, result) {
  const built = {
    player1: tags.player1,
    player2: tags.player2,
    size: Number(tags.size),
  };
  if (Number(tags.komi)) built.komi = Number(tags.komi);
  if (tags.opening && tags.opening !== "swap") built.opening = tags.opening;
  if (tags.tps) built.tps = tags.tps;
  for (const key of COUNT_TAGS) {
    if (tags[key] !== undefined) built[key] = Number(tags[key]);
  }
  if (result) built.result = result;
  return built;
}

// The latest modification time of those files that exist
function latestChange(files) {
  return new Date(
    Math.max(
      ...files.filter(fs.existsSync).map((file) => fs.statSync(file).mtime),
    ),
  );
}

// The files whose changes are this game's. The channel's belong to it only
// while its metadata names it, and the tps files only while it's ongoing.
function gameFiles(gameId, channelId, gameData, isOngoing) {
  const files = [paths.ptnFile(gameId)];
  if (gameData) {
    const channelDir = paths.channelDir(channelId);
    files.push(path.join(channelDir, "meta", "game.json"));
    if (isOngoing) {
      const tpsDir = path.join(channelDir, "tps");
      const newest = fs.readdirSync(tpsDir).sort().pop();
      if (newest) files.push(path.join(tpsDir, newest));
    }
  }
  return files;
}

// Whether a game is kept from being watched as it's played
function isHiddenWhileOngoing(gameData) {
  return !!gameData.blind;
}

function drawOfferSeat(gameData) {
  const offer = gameData.drawOffer;
  if (!offer || offer.tps !== gameData.tps) return null;
  return offer.playerId === gameData.player1Id ? 1 : 2;
}

// The game and root branch documents, or null when the game isn't mirrored: it
// has no PTN file, it's hidden while ongoing, or it ended without a result.
// channelId and discord are null for an import with no channel folder.
function buildGame({ gameId, channelId, discord }) {
  let text;
  try {
    text = fs.readFileSync(paths.ptnFile(gameId), "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return null;
  }

  // The channel's metadata, unless a rematch has given it to a newer game
  let gameData = channelId ? util.getGameData({ channelId }) : undefined;
  if (gameData && gameData.gameId !== gameId) gameData = undefined;
  const isOngoing = !!gameData && util.isGameOngoing({ channelId });
  if (isOngoing && isHiddenWhileOngoing(gameData)) return null;

  const ptn = parsePtn(text);
  const result = isOngoing ? "" : ptn.result || resultFromHistory(gameId);
  if (!isOngoing && !result) return null;

  let tps;
  if (isOngoing) {
    tps = gameData.tps;
  } else {
    try {
      tps = replay(ptn.tags, ptn.plies).tps;
    } catch (err) {
      throw new Error(`Can't replay ${gameId}: ${err.message}`);
    }
  }

  const config = {
    isPrivate: false,
    isOpen: false,
    players: [null, null],
    discordIds: gameData
      ? [gameData.player1Id, gameData.player2Id]
      : [null, null],
    playerNames: gameData
      ? [gameData.player1, gameData.player2]
      : [ptn.tags.player1, ptn.tags.player2],
  };
  // game.json has only those turned off, but PTN Ninja takes a missing one as
  // off. Left out when unknown, so that the store keeps what it has.
  if (gameData) {
    for (const key of BOARD_PREFS) config[key] = gameData[key] !== false;
    // Disallowing links is meant to keep a game from being analyzed
    config.scratchboard = gameData.scratchboard !== false;
  }

  const createdAt = new Date(Number(gameId.slice(0, 13)));
  const updatedAt = latestChange(
    gameFiles(gameId, channelId, gameData, isOngoing),
  );

  const game = {
    source: "takbot",
    name: "",
    config,
    tags: buildTags(ptn.tags, result),
    state: {
      tps,
      plyIndex: ptn.plies.length,
      hasEnded: !isOngoing,
      result,
      drawOffer: isOngoing ? drawOfferSeat(gameData) : null,
    },
    discord,
    createdBy: null,
    updatedBy: null,
    createdAt,
    updatedAt,
  };
  const root = {
    parent: null,
    name: "root",
    uid: null,
    plies: ptn.plies.map(({ ply, comments }, index) =>
      comments.length ? { index, ply, comments } : { index, ply },
    ),
    createdAt,
    updatedAt,
  };
  return { game, root };
}

module.exports = { buildGame, isHiddenWhileOngoing, replay, resultFromHistory };
