// The only module that talks to Cloud Storage, where the chat's images are
// kept. Its library is loaded at the first use, as there's little memory to
// spare.
const { pipeline } = require("stream/promises");

// Only the reader's own browser may keep a file, so that a deleted one isn't
// served from a shared cache
const CACHE_CONTROL = "private, max-age=31536000, immutable";

function getFirebaseBucket({ projectId, storageBucket }) {
  const { getApp } = require("firebase-admin/app");
  const { getStorage } = require("firebase-admin/storage");
  const { appName } = require("./store");
  return getStorage(getApp(appName(projectId))).bucket(storageBucket);
}

// Whether the folder names at least a collection and a game, as in "chat/g1/".
// A shorter or broken name could take in other games' files.
function isWholeFolder(folder) {
  if (typeof folder !== "string" || !folder.endsWith("/")) return false;
  const names = folder.slice(0, -1).split("/");
  return names.length >= 2 && names.every(Boolean);
}

// The bucket named in the config, or null when there's none. getBucket is for
// tests.
function openBucket(config, { getBucket = getFirebaseBucket } = {}) {
  if (!config.storageBucket) return null;
  let opened = null;
  const open = () => (opened ??= getBucket(config));

  return {
    async put(path, stream, { contentType }) {
      const file = open().file(path);
      await pipeline(
        stream,
        file.createWriteStream({
          resumable: false,
          metadata: { contentType, cacheControl: CACHE_CONTROL },
        }),
      );
    },

    // A file that isn't there is as good as removed
    async remove(path) {
      try {
        await open().file(path).delete();
      } catch (err) {
        if (err?.code !== 404) throw err;
      }
    },

    async removeAll(folder) {
      if (!isWholeFolder(folder)) {
        throw Object.assign(new Error("Not a whole folder's name"), {
          code: "REFUSED",
        });
      }
      await open().deleteFiles({ prefix: folder, force: true });
    },

    addressOf: (path) =>
      `https://firebasestorage.googleapis.com/v0/b/${config.storageBucket}/o/${encodeURIComponent(path)}?alt=media`,
  };
}

module.exports = { openBucket };
