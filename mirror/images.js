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

// Whether each is fit to name a folder or file. Without this, a missing game
// would be the folder "undefined".
const areNames = (...ids) =>
  ids.every((id) => typeof id === "string" && id && !id.includes("/"));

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
  const idleWaiters = [];
  const settledWaiters = [];
  let running = null;
  // The images to copy, each until it's copied, given up or not wanted:
  // { id, gameId, image, path, failures, isDue, hasFile, timer }
  const tasks = new Set();
  // The removals under way, by path: a promise of each one's end
  const removing = new Map();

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
  // another's place. `ids` are those the path was made of.
  function pushRemoval(path, ids, removeIt) {
    const refuse = () => report(`Image removal failed: ${path}: REFUSED`);
    if (!areNames(...ids)) return refuse();
    removals.push(path, async () => {
      const removal = removeIt();
      const ended = removal.catch(() => {});
      removing.set(path, ended);
      try {
        await removal;
      } catch (err) {
        // It would only be refused again
        if (err?.code === "REFUSED") return refuse();
        throw new Error(`Image removal failed: ${path}: ${reasonOf(err)}`);
      } finally {
        removing.delete(path);
      }
    });
  }

  function removeFile({ gameId, messageId, imageId }) {
    const path = imagePath(prefix, { gameId, messageId, imageId });
    pushRemoval(path, [gameId, messageId, imageId], async () =>
      bucket.remove(path),
    );
  }

  // Remove what a copy that's been given up may have left, unless the message
  // says it's there: an earlier copy may have stored the address, or this one
  // without hearing that it had. Until that's known, the file is left.
  function removeLeftover({ id, gameId, image, path, hasFile }) {
    if (!hasFile) return;
    pushRemoval(path, [gameId, id, image.id], async () => {
      const stored = (await store.readChat(id))?.images ?? [];
      if (stored.some(({ id, url }) => id === image.id && url)) return;
      await bucket.remove(path);
    });
  }

  // One that is being copied goes on, but isn't tried again
  function forget(isUnwanted) {
    const forgotten = [...tasks].filter(isUnwanted);
    for (const task of forgotten) {
      clearTimeout(task.timer);
      tasks.delete(task);
    }
    return forgotten;
  }

  function settle() {
    if (isWorking) return;
    settledWaiters.splice(0).forEach((resolve) => resolve());
    if (tasks.size) return;
    idleWaiters.splice(0).forEach((resolve) => resolve());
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
      // Or be under way, and take this one's
      await removing.get(path);
      if (controller.signal.aborted) return;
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
    const { id, gameId, image } = task;
    await transfer(task);
    const url = bucket.addressOf(task.path);
    // The message or the image has gone meanwhile
    if (await store.setImageUrl(id, image.id, url)) return;
    removeFile({ gameId, messageId: id, imageId: image.id });
  }

  async function attempt(task) {
    task.isDue = false;
    running = task;
    try {
      await copyImage(task);
    } catch (err) {
      const { id, image } = task;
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
      removeLeftover(task);
    } finally {
      running = null;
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
    // Takes the place of what's still to be copied for the message, but for an
    // image that's being copied now, which isn't started over
    copy({ id, gameId, images }) {
      if (isStopped) return;
      const forgotten = new Map(
        forget((task) => task.id === id).map((task) => [task.path, task]),
      );
      for (const image of images) {
        if (image.url) continue;
        const path = imagePath(prefix, {
          gameId,
          messageId: id,
          imageId: image.id,
        });
        if (!areNames(gameId, id, image.id)) {
          report(
            `Image copy failed: message ${id}, image ${image.id}: REFUSED`,
          );
          continue;
        }
        const earlier = forgotten.get(path);
        forgotten.delete(path);
        if (earlier && earlier === running) {
          // Its address may have been signed anew, for another try
          tasks.add(Object.assign(earlier, { image }));
          continue;
        }
        tasks.add({
          id,
          gameId,
          image,
          path,
          failures: 0,
          isDue: true,
          hasFile: !!earlier?.hasFile,
        });
      }
      // The one being copied sees to its own file when it ends
      [...forgotten.values()]
        .filter((task) => task !== running)
        .forEach(removeLeftover);
      void work();
    },

    remove({ id, gameId, imageIds }) {
      for (const imageId of imageIds) {
        removeFile({ gameId, messageId: id, imageId });
      }
    },

    removeMessage({ id, gameId }) {
      forget((task) => task.id === id);
      const folder = messageFolder(prefix, { gameId, messageId: id });
      pushRemoval(folder, [gameId, id], async () => bucket.removeAll(folder));
      settle();
    },

    removeGame(gameId) {
      forget((task) => task.gameId === gameId);
      const folder = gameFolder(prefix, gameId);
      pushRemoval(folder, [gameId], async () => bucket.removeAll(folder));
      settle();
    },

    // Resolves once nothing is being copied or due to be now. Unlike idle(), it
    // doesn't wait for a failed copy's next try, which can be a minute off and
    // holds little memory meanwhile.
    settled() {
      if (!isWorking) return Promise.resolve();
      return new Promise((resolve) => settledWaiters.push(resolve));
    },

    // Resolves once every copy is done or given up, its retries included.
    // Removals aren't waited for, as one can be retried for as long as takBot
    // runs.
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
