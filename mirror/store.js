// The only module that talks to Firestore. firebase-admin is loaded when a
// store is opened, so that takBot without a mirror never loads it.

const fs = require("fs");

// One Firestore per project: an app can only be initialized once, and its
// settings only applied once
const databases = new Map();

// The service account's key. Its path is kept out of the errors, which are
// logged; firebase-admin would put it in them.
function readKey(file) {
  let reason;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    reason = err instanceof SyntaxError ? "invalid JSON" : err.code;
  }
  throw new Error(
    `mirror.json: the credentials file can't be read (${reason})`,
  );
}

function openDatabase({ projectId, credentials }) {
  let db = databases.get(projectId);
  if (db) return db;

  const isEmulated = !!process.env.FIRESTORE_EMULATOR_HOST;
  const key = isEmulated ? null : readKey(credentials);
  const { initializeApp, cert } = require("firebase-admin/app");
  const { initializeFirestore } = require("firebase-admin/firestore");

  const options = { projectId };
  if (!isEmulated) options.credential = cert(key);
  const app = initializeApp(options, `mirror-${projectId}`);
  // REST uses less memory than gRPC, and the host has little to spare
  db = initializeFirestore(app, { preferRest: true });
  // A corrupt old file can leave a field undefined, which must not make its
  // game's writes fail for ever
  db.settings({ ignoreUndefinedProperties: true });
  databases.set(projectId, db);
  return db;
}

// What takBot's files say of a game only while its channel is on it
const CHANNEL_CONFIG = [
  "discordIds",
  "flatCounts",
  "stackCounts",
  "showRoads",
  "scratchboard",
];

// The game to write over the stored one, keeping what its files no longer say
function keepStored(game, stored) {
  const config = { ...game.config };
  for (const key of CHANNEL_CONFIG) {
    if (stored.config?.[key] !== undefined) config[key] = stored.config[key];
  }
  // Written without a channel, it's a game whose channel is gone
  const discord =
    game.discord || (stored.discord && { ...stored.discord, exists: false });
  return { ...game, config, discord: discord || null };
}

function openStore(config) {
  if (!process.env.FIRESTORE_EMULATOR_HOST && !config.credentials) {
    throw new Error("mirror.json: credentials is required");
  }
  const db = openDatabase(config);
  const collection = `${config.collectionPrefix || ""}gamesPublic`;
  const profiles = `${config.collectionPrefix || ""}profiles`;

  function refs(gameId) {
    const game = db.collection(collection).doc(gameId);
    return { game, root: game.collection("branches").doc("root") };
  }

  return {
    collection,

    async writeGame(gameId, { game, root }) {
      const ref = refs(gameId);
      await db.batch().set(ref.game, game).set(ref.root, root).commit();
    },

    // For a game whose channel has gone on to a rematch or been deleted. One
    // with no channel is written only over a stored game: if there's none, it
    // was never established that its guild is mirrored.
    async writeGameKeepingPlayers(gameId, { game, root }) {
      const ref = refs(gameId);
      await db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref.game);
        if (!snapshot.exists && !game.discord) return;
        const kept = snapshot.exists ? keepStored(game, snapshot.data()) : game;
        transaction.set(ref.game, kept).set(ref.root, root);
      });
    },

    // For the one-time import, which takes away nothing the mirror has stored.
    // A game it has no channel for keeps the stored one just as it is, as that
    // may well still exist.
    async importGame(gameId, { game, root }) {
      const ref = refs(gameId);
      await db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref.game);
        let kept = game;
        if (snapshot.exists) {
          const stored = snapshot.data();
          kept = keepStored(game, stored);
          if (!game.discord) kept.discord = stored.discord || null;
        }
        transaction.set(ref.game, kept).set(ref.root, root);
      });
    },

    // Marks every game played in the channel, those before a rematch included
    async markChannelGone(channelId) {
      const query = db
        .collection(collection)
        .where("discord.channelId", "==", channelId);
      await db.runTransaction(async (transaction) => {
        const { docs } = await transaction.get(query);
        docs
          .filter((game) => game.get("discord.exists") === true)
          .forEach(({ ref }) =>
            transaction.update(ref, { "discord.exists": false }),
          );
      });
    },

    // The games stored as unfinished, but for those with no channel
    async ongoingGames() {
      const { docs } = await db
        .collection(collection)
        .where("state.hasEnded", "==", false)
        .select("discord.channelId", "discord.guildId")
        .get();
      return docs
        .map((game) => ({
          gameId: game.id,
          channelId: game.get("discord.channelId"),
          guildId: game.get("discord.guildId"),
        }))
        .filter(({ channelId }) => channelId);
    },

    // Merged, as the web app keeps whether the player is connected here too
    async writeProfile(discordId, { name, avatar }) {
      await db
        .collection(profiles)
        .doc(discordId)
        .set({ name, avatar, updatedAt: new Date() }, { merge: true });
    },

    async deleteGame(gameId) {
      const ref = refs(gameId);
      await db.batch().delete(ref.root).delete(ref.game).commit();
    },
  };
}

module.exports = { openStore };
