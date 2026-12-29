// Keeps a small public profile (name and avatar) for each Discord player of a
// mirrored game, for PTN Ninja to show them by.

// Per store: what was last written for each id, and the latest sync of each
const stores = new WeakMap();

function stateOf(store) {
  let state = stores.get(store);
  if (!state) {
    state = { written: new Map(), latest: new Map() };
    stores.set(store, state);
  }
  return state;
}

async function syncPlayer(
  { store, client, onError },
  written,
  discordId,
  name,
) {
  const last = written.get(discordId);
  // A fetch that fails leaves a stored avatar as it is: this process writes the
  // one it last wrote, or none if it hasn't written one, as after a restart
  let avatar = last?.avatar;
  try {
    const user = await client.users.fetch(discordId);
    avatar = user.displayAvatarURL({ size: 128 });
  } catch (err) {
    onError(err);
  }
  if (last && last.name === name && last.avatar === avatar) return;
  try {
    await store.writeProfile(
      discordId,
      avatar === undefined ? { name } : { name, avatar },
    );
    written.set(discordId, { name, avatar });
  } catch (err) {
    // Not recorded as written, so the next sync tries again
    onError(err);
  }
}

// Write the profiles of a game's players, as its game.json names them. Never
// rejects: the game is already written, and a failure here waits for its next
// change.
async function sync({ store, client, onError = console.error }, game) {
  const { written, latest } = stateOf(store);
  const players = new Map();
  if (game?.player1Id) players.set(game.player1Id, game.player1);
  if (game?.player2Id) players.set(game.player2Id, game.player2);

  for (const [discordId, name] of players) {
    // Games are synced side by side, and one player may be in several
    const turn = Promise.resolve(latest.get(discordId)).then(() =>
      syncPlayer({ store, client, onError }, written, discordId, name),
    );
    // Only if onError throws, which mustn't stop the player's later syncs
    latest.set(
      discordId,
      turn.catch(() => {}),
    );
    await latest.get(discordId);
  }
}

module.exports = { sync };
