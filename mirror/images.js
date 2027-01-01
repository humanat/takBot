// Keeps a copy of the images in the chat, as Discord's own links to them expire
// after about a day. Discord's addresses hold a signature, so nothing that
// failed is ever reported as it came: only in words of our own.
const { Readable } = require("stream");
const { createQueue } = require("./queue");

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGES = 10;
const MAX_NAME_LENGTH = 200;
// Those every browser draws. Not SVG, which can carry scripts.
const IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
];
const COPY_LIMIT_MS = 30e3;
// Tried again after each, so three times in all
const COPY_DELAYS = [5e3, 60e3];

const typeOf = ({ contentType }) =>
  (contentType ?? "").split(";")[0].trim().toLowerCase();

const isImage = (attachment) =>
  IMAGE_TYPES.includes(typeOf(attachment)) &&
  attachment.width > 0 &&
  attachment.height > 0 &&
  attachment.size <= MAX_IMAGE_BYTES;

// The message's images, as they're stored before they're copied
const imagesOf = (msg) =>
  [...(msg.attachments?.values() ?? [])]
    .filter(isImage)
    .slice(0, MAX_IMAGES)
    .map((attachment) => ({
      id: attachment.id,
      name: (attachment.name ?? "").slice(0, MAX_NAME_LENGTH),
      contentType: typeOf(attachment),
      width: attachment.width,
      height: attachment.height,
      spoiler: !!attachment.spoiler,
      link: attachment.url,
      url: null,
    }));

const gameFolder = (prefix, gameId) => `${prefix}chat/${gameId}/`;
const messageFolder = (prefix, { gameId, messageId }) =>
  `${gameFolder(prefix, gameId)}${messageId}/`;
const imagePath = (prefix, { gameId, messageId, imageId }) =>
  `${messageFolder(prefix, { gameId, messageId })}${imageId}`;

// A failure of our own, whose message is safe to report
class CopyError extends Error {
  constructor(reason, { isFinal = false } = {}) {
    super(reason);
    this.isFinal = isFinal;
  }
}

// What may be said of an error: never its message, cause or other properties,
// and a code or name only if it's a plain word or number, not an address
function reasonOf(err) {
  if (err instanceof CopyError) return err.message;
  // Removing a folder gives a list of them
  const { code, name } = (Array.isArray(err) ? err[0] : err) ?? {};
  const isPlain = (value) => /^\w{1,50}$/.test(String(value ?? ""));
  return String([code, name].find(isPlain) ?? "Error");
}

// The image's bytes, as they come, failing past the limit
async function* limited(body) {
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > MAX_IMAGE_BYTES) {
      throw new CopyError("too large", { isFinal: true });
    }
    yield chunk;
  }
}

function createImages({
  store,
  bucket,
  prefix = "",
  onError = console.error,
  fetch = global.fetch,
  setTimeout = global.setTimeout,
}) {
  let isStopped = false;
  let isWorking = false;
  let idleWaiters = [];
  // The images to copy, each until it's copied, given up or not wanted:
  // { id, gameId, image, path, failures, isDue, hasFile, timer }
  const tasks = new Set();

  function report(message) {
    try {
      onError(new Error(message));
    } catch {
      // Nowhere left to report it
    }
  }

  const removals = createQueue({
    async run(job) {
      if (!isStopped) await job();
    },
    setTimeout,
    onError: ({ message }) => report(message),
  });

  // Each path or folder has its own key, so that one removal never takes
  // another's place
  function pushRemoval(path, removeIt) {
    removals.push(path, async () => {
      try {
        await removeIt(path);
      } catch (err) {
        const message = `Image removal failed: ${path}: ${reasonOf(err)}`;
        if (err?.code !== "REFUSED") throw new Error(message);
        // It would only be refused again
        report(message);
      }
    });
  }
  const removeFile = (path) => pushRemoval(path, (p) => bucket.remove(p));
  const removeFolder = (path) => pushRemoval(path, (p) => bucket.removeAll(p));

  // One that is being copied goes on, but isn't tried again
  function forget(isUnwanted) {
    for (const task of tasks) {
      if (!isUnwanted(task)) continue;
      clearTimeout(task.timer);
      tasks.delete(task);
    }
  }

  function settle() {
    if (isWorking || tasks.size) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    waiters.forEach((resolve) => resolve());
  }

  // Straight from Discord to the bucket, within the time allowed
  async function transfer(task) {
    const { image, path } = task;
    const controller = new AbortController();
    let timer;
    const expired = new Promise((_, reject) => {
      timer = global.setTimeout(() => {
        reject(new CopyError("timed out"));
        controller.abort();
      }, COPY_LIMIT_MS);
    });
    async function send() {
      const response = await fetch(image.link, { signal: controller.signal });
      const { ok, status, body } = response;
      if (!ok) {
        const isFinal = status >= 400 && status < 500;
        throw new CopyError(`HTTP ${status}`, { isFinal });
      }
      if (controller.signal.aborted) return;
      // A removal of an earlier try's file may be waiting to be retried
      removals.push(path, () => {});
      task.hasFile = true;
      const { contentType } = image;
      await bucket.put(path, Readable.from(limited(body)), { contentType });
    }
    try {
      await Promise.race([send(), expired]);
    } finally {
      clearTimeout(timer);
      // Lets go of whatever wasn't read
      controller.abort();
    }
  }

  async function copyImage(task) {
    const { id, image, path } = task;
    await transfer(task);
    const url = bucket.addressOf(path);
    // The message or the image has gone meanwhile
    if (!(await store.setImageUrl(id, image.id, url))) removeFile(path);
  }

  async function attempt(task) {
    task.isDue = false;
    try {
      await copyImage(task);
    } catch (err) {
      const { id, image, path } = task;
      report(
        `Image copy failed: message ${id}, image ${image.id}: ${reasonOf(err)}`,
      );
      const delay = COPY_DELAYS[task.failures++];
      if (tasks.has(task) && !err?.isFinal && delay !== undefined) {
        task.timer = setTimeout(() => {
          task.isDue = true;
          void work();
        }, delay);
        // Waiting to retry is no reason to keep the process alive
        task.timer?.unref?.();
        return;
      }
      tasks.delete(task);
      // It may have landed all the same, with nothing to say where it is
      const isWanted = [...tasks].some((other) => other.path === path);
      if (task.hasFile && !isWanted) removeFile(path);
    }
    tasks.delete(task);
  }

  // One at a time, as there's little memory to spare
  async function work() {
    if (isWorking) return;
    isWorking = true;
    for (;;) {
      const task = [...tasks].find(({ isDue }) => isDue);
      if (!task) break;
      await attempt(task);
    }
    isWorking = false;
    settle();
  }

  return {
    // Takes the place of what's still to be copied for the message
    copy({ id, gameId, images }) {
      if (isStopped) return;
      forget((task) => task.id === id);
      for (const image of images) {
        if (image.url) continue;
        const path = imagePath(prefix, {
          gameId,
          messageId: id,
          imageId: image.id,
        });
        tasks.add({ id, gameId, image, path, failures: 0, isDue: true });
      }
      void work();
    },

    remove({ id, gameId, imageIds }) {
      for (const imageId of imageIds) {
        removeFile(imagePath(prefix, { gameId, messageId: id, imageId }));
      }
    },

    removeMessage({ id, gameId }) {
      forget((task) => task.id === id);
      removeFolder(messageFolder(prefix, { gameId, messageId: id }));
      settle();
    },

    removeGame(gameId) {
      forget((task) => task.gameId === gameId);
      removeFolder(gameFolder(prefix, gameId));
      settle();
    },

    // Resolves once nothing is being copied or waiting to be. Removals aren't
    // waited for, as one can be retried for as long as takBot runs.
    idle() {
      if (!isWorking && !tasks.size) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },

    // A copy under way finishes; nothing else is fetched, removed or retried
    stop() {
      isStopped = true;
      forget(() => true);
      settle();
    },
  };
}

module.exports = {
  createImages,
  imagePath,
  imagesOf,
  IMAGE_TYPES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
};
