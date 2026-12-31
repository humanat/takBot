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

// Announce a change to an open game ("seek"), after it's saved. kind: "posted",
// "joined", "cancelled", "expired" or "gone". A joined seek also carries the
// new game's gameId and the joiner's joinedName. Its own event, as "changed" is
// about a channel's game. "joined" can follow "gone" for one seek, when its
// message is deleted while its game is starting. A failing listener is treated as above.
function emitSeekChanged(seek, kind) {
  try {
    gameEvents.emit("seek", { seek, kind });
  } catch (err) {
    console.error(err);
  }
}

module.exports = { gameEvents, emitGameChanged, emitSeekChanged };
