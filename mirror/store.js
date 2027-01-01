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

// The Firebase app made for the project
const appName = (projectId) => `mirror-${projectId}`;

function openDatabase({ projectId, credentials }) {
  let db = databases.get(projectId);
  if (db) return db;

  const isEmulated = !!process.env.FIRESTORE_EMULATOR_HOST;
  const key = isEmulated ? null : readKey(credentials);
  const { initializeApp, cert } = require("firebase-admin/app");
  const { initializeFirestore } = require("firebase-admin/firestore");

  const options = { projectId };
  if (!isEmulated) options.credential = cert(key);
  const app = initializeApp(options, appName(projectId));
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

// What a request may hold, beyond what PTN Ninja ever writes
const MAX_PAYLOAD_LENGTH = 4000;
const MAX_GAME_ID_LENGTH = 64;

// The request to hand on. Of an oversized one, only that it was.
function readRequest(doc) {
  const data = doc.data();
  const isTooLarge =
    (typeof data.gameId === "string" &&
      data.gameId.length > MAX_GAME_ID_LENGTH) ||
    JSON.stringify(data.payload)?.length > MAX_PAYLOAD_LENGTH;
  return isTooLarge ? { id: doc.id, tooLarge: true } : { ...data, id: doc.id };
}

// The game to write over the stored one, keeping what its files no longer say
function keepStored(game, stored) {
  const config = { ...game.config };
  for (const key of CHANNEL_CONFIG) {
    if (stored.config?.[key] !== undefined) config[key] = stored.config[key];
  }
  // Written without a channel, it's a game whose channel is gone
  let discord =
    game.discord || (stored.discord && { ...stored.discord, exists: false });
  // takBot's files never say which game took over the channel
  const nextGameId = stored.discord?.nextGameId;
  if (discord && nextGameId) discord = { ...discord, nextGameId };
  return { ...game, config, discord: discord || null };
}

function openStore(config) {
  if (!process.env.FIRESTORE_EMULATOR_HOST && !config.credentials) {
    throw new Error("mirror.json: credentials is required");
  }
  const db = openDatabase(config);
  const collection = `${config.collectionPrefix || ""}gamesPublic`;
  const profiles = `${config.collectionPrefix || ""}profiles`;
  const requests = () =>
    db.collection(`${config.collectionPrefix || ""}requests`);
  const chat = () => db.collection(`${config.collectionPrefix || ""}chat`);
  const seeks = () => db.collection(`${config.collectionPrefix || ""}seeks`);

  function refs(gameId) {
    const game = db.collection(collection).doc(gameId);
    return { game, root: game.collection("branches").doc("root") };
  }

  // Deletes what the query finds, and counts it. Read and deleted a batch at a
  // time, as there's little memory to spare.
  async function deleteAll(query) {
    const batched = query.select().limit(500);
    let deleted = 0;
    for (;;) {
      const { docs } = await batched.get();
      if (!docs.length) return deleted;
      const batch = db.batch();
      docs.forEach(({ ref }) => batch.delete(ref));
      await batch.commit();
      deleted += docs.length;
    }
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

    // Points the channel's other games at the one that has it now, in place of
    // any that didn't last
    async setNextGame(channelId, gameId) {
      const query = db
        .collection(collection)
        .where("discord.channelId", "==", channelId);
      await db.runTransaction(async (transaction) => {
        const { docs } = await transaction.get(query);
        docs
          .filter(
            (game) =>
              game.id !== gameId && game.get("discord.nextGameId") !== gameId,
          )
          .forEach(({ ref }) =>
            transaction.update(ref, { "discord.nextGameId": gameId }),
          );
      });
    },

    // The games played in the channel, oldest first
    async channelGames(channelId) {
      const { docs } = await db
        .collection(collection)
        .where("discord.channelId", "==", channelId)
        .select("createdAt")
        .get();
      return docs
        .map((game) => ({
          gameId: game.id,
          createdAt: game.get("createdAt").toDate(),
        }))
        .sort((a, b) => a.createdAt - b.createdAt);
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
    async writeProfile(discordId, profile) {
      await db
        .collection(profiles)
        .doc(discordId)
        .set({ ...profile, updatedAt: new Date() }, { merge: true });
    },

    // Its chat and the pointers to it go first, so that a failure leaves the
    // game to delete again
    async deleteGame(gameId) {
      await deleteAll(chat().where("gameId", "==", gameId));
      const { FieldValue } = require("firebase-admin/firestore");
      const query = db
        .collection(collection)
        .where("discord.nextGameId", "==", gameId);
      await db.runTransaction(async (transaction) => {
        const { docs } = await transaction.get(query);
        docs.forEach(({ ref }) =>
          transaction.update(ref, {
            "discord.nextGameId": FieldValue.delete(),
          }),
        );
      });
      const ref = refs(gameId);
      await db.batch().delete(ref.root).delete(ref.game).commit();
    },

    // Set whole, as each write is all there is to say of a seek
    async writeSeek(id, doc) {
      await seeks().doc(id).set(doc);
    },

    async deleteSeek(id) {
      await seeks().doc(id).delete();
    },

    // Every seek's id, or only those with the status and in the guilds given
    async seekIds({ status, guildIds } = {}) {
      const { docs } = await seeks().select("status", "guildId").get();
      return docs
        .filter((seek) => !status || seek.get("status") === status)
        .filter((seek) => !guildIds || guildIds.includes(seek.get("guildId")))
        .map(({ id }) => id);
    },

    // Only a joined seek has a joinedAt
    async deleteSeeksJoinedBefore(date) {
      await deleteAll(seeks().where("joinedAt", "<", date));
    },

    async writeChat(id, message) {
      await chat().doc(id).set(message);
    },

    // False, with nothing written, for a message that's stored already. Not
    // ref.create(), which over REST never settles when the document exists.
    async createChat(id, message) {
      const ref = chat().doc(id);
      return db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        if (snapshot.exists) return false;
        transaction.set(ref, message);
        return true;
      });
    },

    // The stored message, or null
    async readChat(id) {
      return (await chat().doc(id).get()).data() ?? null;
    },

    // False, with nothing written, for a message that isn't stored. Otherwise
    // its game, the ids of the images it lost that had been copied, and the
    // images it now has that haven't been. `images` left undefined changes none.
    async editChat(id, { text, content, mentions, images, editedAt }) {
      const ref = chat().doc(id);
      return db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists) return false;
        // Left undefined, the names from before the edit would be kept
        const { FieldValue } = require("firebase-admin/firestore");
        const fields = {
          text,
          content,
          mentions: mentions ?? FieldValue.delete(),
          editedAt,
        };
        const result = {
          gameId: snapshot.get("gameId"),
          removed: [],
          missing: [],
        };
        if (images) {
          const copied = new Map(
            (snapshot.get("images") ?? [])
              .filter(({ url }) => url)
              .map((image) => [image.id, image.url]),
          );
          const kept = images.map((image) => ({
            ...image,
            url: copied.get(image.id) ?? null,
          }));
          fields.images = kept.length ? kept : FieldValue.delete();
          kept.forEach((image) => copied.delete(image.id));
          result.removed = [...copied.keys()];
          result.missing = kept.filter(({ url }) => !url);
        }
        transaction.update(ref, fields);
        return result;
      });
    },

    // Says where the copy of a message's image is. False, with nothing written,
    // when the message or the image isn't stored any more.
    async setImageUrl(id, imageId, url) {
      const ref = chat().doc(id);
      return db.runTransaction(async (transaction) => {
        const images = (await transaction.get(ref)).get("images") ?? [];
        if (!images.some((image) => image.id === imageId)) return false;
        transaction.update(ref, {
          images: images.map((image) =>
            image.id === imageId ? { ...image, url } : image,
          ),
        });
        return true;
      });
    },

    // The id and game of each deleted message that had images
    async deleteChat(ids) {
      const pictured = [];
      for (const id of ids) {
        const ref = chat().doc(id);
        const gameId = await db.runTransaction(async (transaction) => {
          const snapshot = await transaction.get(ref);
          if (!snapshot.exists) return null;
          transaction.delete(ref);
          return snapshot.get("images")?.length ? snapshot.get("gameId") : null;
        });
        if (gameId) pictured.push({ id, gameId });
      }
      return pictured;
    },

    // Calls onRequest once for each pending request, as it appears. Returns a
    // function that stops it.
    watchRequests(onRequest, onError) {
      const delivered = new Set();
      return requests()
        .where("status", "==", "pending")
        .onSnapshot((snapshot) => {
          for (const { type, doc } of snapshot.docChanges()) {
            if (type !== "added" || delivered.has(doc.id)) continue;
            // A finished request put back to pending is added to the query too
            if (doc.get("handledAt") !== undefined) continue;
            delivered.add(doc.id);
            onRequest(readRequest(doc));
          }
        }, onError);
    },

    // False if it has been withdrawn or isn't waiting any more
    async claimRequest(id) {
      const ref = requests().doc(id);
      return db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        if (snapshot.get("status") !== "pending") return false;
        transaction.update(ref, { status: "handling" });
        return true;
      });
    },

    // Rejects if the request has been deleted, which it doesn't bring back
    async finishRequest(id, { status, reason, result }) {
      await requests()
        .doc(id)
        .update({ status, reason, result, handledAt: new Date() });
    },

    // The requests claimed but never finished
    async interruptedRequests() {
      const { docs } = await requests()
        .where("status", "==", "handling")
        .select()
        .get();
      return docs.map(({ id }) => id);
    },

    // Deletes the requests finished before the date, and counts them
    async deleteRequestsBefore(date) {
      return deleteAll(requests().where("handledAt", "<", date));
    },

    // Written by another system, under no prefix
    async linkedUid(discordId) {
      const link = await db.collection("discordLinks").doc(discordId).get();
      return link.get("uid") ?? null;
    },

    // The thread of a mirrored game, or null if the game or its thread is gone
    async gameChannel(gameId) {
      const discord = (await refs(gameId).game.get()).get("discord");
      if (!discord?.exists) return null;
      return { channelId: discord.channelId, guildId: discord.guildId };
    },
  };
}

module.exports = { appName, openStore };
