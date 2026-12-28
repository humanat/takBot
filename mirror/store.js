// The only module that talks to Firestore. firebase-admin is loaded when a
// store is opened, so that takBot without a mirror never loads it.

// One Firestore per project: an app can only be initialized once, and its
// settings only applied once
const databases = new Map();

function openDatabase({ projectId, credentials }) {
  let db = databases.get(projectId);
  if (db) return db;

  const { initializeApp, cert } = require("firebase-admin/app");
  const { initializeFirestore } = require("firebase-admin/firestore");

  const options = { projectId };
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    options.credential = cert(credentials);
  }
  const app = initializeApp(options, `mirror-${projectId}`);
  // REST uses less memory than gRPC, and the host has little to spare
  db = initializeFirestore(app, { preferRest: true });
  // A corrupt old file can leave a field undefined, which must not make its
  // game's writes fail for ever
  db.settings({ ignoreUndefinedProperties: true });
  databases.set(projectId, db);
  return db;
}

function openStore(config) {
  if (!process.env.FIRESTORE_EMULATOR_HOST && !config.credentials) {
    throw new Error("mirror.json: credentials is required");
  }
  const db = openDatabase(config);
  const collection = `${config.collectionPrefix || ""}gamesPublic`;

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

    async markChannelGone(gameId) {
      const { game } = refs(gameId);
      await db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(game);
        if (snapshot.exists && snapshot.get("discord")) {
          transaction.update(game, { "discord.exists": false });
        }
      });
    },

    async deleteGame(gameId) {
      const ref = refs(gameId);
      await db.batch().delete(ref.root).delete(ref.game).commit();
    },
  };
}

module.exports = { openStore };
