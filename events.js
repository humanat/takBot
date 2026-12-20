const { EventEmitter } = require("node:events");

// In-process announcements of changes to a game's saved state. Listeners read
// takBot's files to see the new state, so every emit comes after the write.
//
// captureRejections routes a rejected async listener to the "error" listener
// below, so it is logged instead of becoming an unhandled rejection.
const gameEvents = new EventEmitter({ captureRejections: true });
gameEvents.on("error", (err) => console.error(err));

// kind: "start", "move", "undo", "drawOffer", "end", "rematch", "cancel" or
// "channelDeleted". An error thrown by a listener is logged, never thrown on,
// so it can't break the game action that announced the change; but a listener
// that throws synchronously stops the listeners after it for that emit. A
// rejection from an async listener is logged and affects no other listener.
function emitGameChanged(channelId, kind, gameId) {
  try {
    gameEvents.emit("changed", { channelId, kind, gameId });
  } catch (err) {
    console.error(err);
  }
}

module.exports = { gameEvents, emitGameChanged };
