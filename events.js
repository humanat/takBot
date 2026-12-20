const { EventEmitter } = require("node:events");

// In-process announcements of changes to a game's saved state. Listeners read
// takBot's files to see the new state, so every emit comes after the write.
const gameEvents = new EventEmitter();

// kind: "start", "move", "undo", "drawOffer", "end", "rematch", "cancel" or
// "channelDeleted". A listener's error is logged, never thrown, so it can't
// break the game action that announced the change.
function emitGameChanged(channelId, kind, gameId) {
  try {
    gameEvents.emit("changed", { channelId, kind, gameId });
  } catch (err) {
    console.error(err);
  }
}

module.exports = { gameEvents, emitGameChanged };
