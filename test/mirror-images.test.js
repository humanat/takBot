const test = require("node:test");
const assert = require("node:assert");
const { inspect } = require("util");
const {
  createImages,
  imagePath,
  imagesOf,
  MAX_IMAGE_BYTES,
} = require("../mirror/images");

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

const PNG = {
  id: "5",
  name: "board.png",
  contentType: "image/png",
  width: 640,
  height: 480,
  size: 1000,
  spoiler: false,
  url: "https://cdn/board.png?hm=1",
};
const withAttachments = (...all) => ({
  attachments: new Map(all.map((attachment) => [attachment.id, attachment])),
});
const idsOf = (...all) => imagesOf(withAttachments(...all)).map(({ id }) => id);

// An image of a stored message, still to be copied
const image = (id, fields) => ({
  id,
  name: `${id}.png`,
  contentType: "image/png",
  width: 1,
  height: 1,
  spoiler: false,
  link: `https://cdn/${id}`,
  url: null,
  ...fields,
});

// A bucket that keeps its files in memory
function fakeBucket() {
  const files = new Map();
  const removed = [];
  return {
    files,
    removed,
    async put(path, stream, { contentType }) {
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      files.set(path, { bytes: Buffer.concat(chunks), contentType });
    },
    async remove(path) {
      removed.push(path);
      files.delete(path);
    },
    async removeAll(folder) {
      removed.push(folder);
      for (const path of files.keys()) {
        if (path.startsWith(folder)) files.delete(path);
      }
    },
    addressOf: (path) =>
      `https://firebasestorage.googleapis.com/v0/b/b/o/${encodeURIComponent(path)}?alt=media`,
  };
}

function setup({
  answer = async () => new Response(Buffer.from("bytes")),
  prefix = "staging_",
  ...overrides
} = {}) {
  const fetched = [];
  const stored = [];
  const errors = [];
  const delays = [];
  const timers = [];
  const bucket = fakeBucket();
  const store = {
    isStored: true,
    async setImageUrl(...args) {
      stored.push(args);
      return store.isStored;
    },
    async readChat(id) {
      const images = stored
        .filter(([storedId]) => storedId === id)
        .map(([, imageId, url]) => ({ id: imageId, url }));
      return store.isStored ? { images } : null;
    },
  };
  const images = createImages({
    store,
    bucket,
    prefix,
    onError: (err) => errors.push(err),
    async fetch(link, options) {
      fetched.push(link);
      return answer(link, options);
    },
    setTimeout(callback, ms) {
      delays.push(ms);
      timers.push(callback);
    },
    ...overrides,
  });
  const messages = () => errors.map(({ message }) => message);
  async function fire() {
    timers.splice(0).forEach((callback) => callback());
    await settle();
  }
  return {
    fetched,
    stored,
    errors,
    messages,
    delays,
    timers,
    fire,
    bucket,
    store,
    images,
  };
}

test("an image is told by its type, size and dimensions", () => {
  for (const contentType of [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "image/PNG; x=y",
  ]) {
    assert.deepStrictEqual(idsOf({ ...PNG, contentType }), ["5"], contentType);
  }
  for (const fields of [
    { contentType: "image/svg+xml" },
    { contentType: "image/heic" },
    { contentType: "video/mp4" },
    { contentType: null },
    { contentType: undefined },
    { width: null },
    { height: null },
    { size: 8388609 },
    { size: undefined },
  ]) {
    assert.deepStrictEqual(idsOf({ ...PNG, ...fields }), [], inspect(fields));
  }
  assert.deepStrictEqual(idsOf({ ...PNG, size: 8388608 }), ["5"]);
  assert.deepStrictEqual(imagesOf({}), []);
});

test("an image keeps what's needed to draw it", () => {
  const given = { ...PNG, contentType: "image/PNG; x=y", spoiler: true };
  assert.deepStrictEqual(
    imagesOf(withAttachments({ ...given, name: "n".repeat(300) })),
    [
      {
        id: "5",
        name: "n".repeat(200),
        contentType: "image/png",
        width: 640,
        height: 480,
        spoiler: true,
        link: PNG.url,
        url: null,
      },
    ],
  );
});

test("only the first ten images are taken", () => {
  const ids = Array.from({ length: 12 }, (_, i) => String(20 - i));
  const all = ids.map((id) => ({ ...PNG, id }));
  const pdf = { ...PNG, id: "1", contentType: "application/pdf" };
  assert.deepStrictEqual(idsOf(pdf, ...all), ids.slice(0, 10));
});

test("a copy lands at its path and its address is stored", async () => {
  const { images, bucket, stored, fetched, errors } = setup();
  assert.strictEqual(
    images.copy({
      id: "1000",
      gameId: "g1",
      images: [image("4", { url: "https://kept" }), image("5")],
    }),
    undefined,
  );
  await images.idle();
  assert.deepStrictEqual(fetched, ["https://cdn/5"]);
  assert.deepStrictEqual(
    [...bucket.files],
    [
      [
        "staging_chat/g1/1000/5",
        { bytes: Buffer.from("bytes"), contentType: "image/png" },
      ],
    ],
  );
  assert.deepStrictEqual(stored, [
    [
      "1000",
      "5",
      "https://firebasestorage.googleapis.com/v0/b/b/o/staging_chat%2Fg1%2F1000%2F5?alt=media",
    ],
  ]);
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(
    imagePath("", { gameId: "g1", messageId: "1000", imageId: "5" }),
    "chat/g1/1000/5",
  );
});

test("images are copied one at a time", async () => {
  let open = 0;
  let most = 0;
  const { images, stored } = setup({
    async answer() {
      most = Math.max(most, ++open);
      await settle();
      open--;
      return new Response("x");
    },
  });
  images.copy({ id: "1", gameId: "g1", images: [image("5"), image("6")] });
  images.copy({ id: "2", gameId: "g1", images: [image("7"), image("8")] });
  await images.idle();
  assert.strictEqual(most, 1);
  assert.deepStrictEqual(
    stored.map(([id, imageId]) => `${id}/${imageId}`),
    ["1/5", "1/6", "2/7", "2/8"],
  );
});

test("a newer copy for a message replaces what's waiting", async () => {
  const { images, fetched } = setup();
  images.copy({ id: "1", gameId: "g1", images: [image("5"), image("6")] });
  images.copy({ id: "1", gameId: "g1", images: [image("7")] });
  await images.idle();
  assert.deepStrictEqual(fetched, ["https://cdn/5", "https://cdn/7"]);
});

test("a message deleted during the copy leaves no file", async () => {
  const { images, bucket, store, errors } = setup();
  store.isStored = false;
  images.copy({ id: "1000", gameId: "g1", images: [image("5")] });
  await images.idle();
  await settle();
  assert.deepStrictEqual(bucket.removed, ["staging_chat/g1/1000/5"]);
  assert.strictEqual(bucket.files.size, 0);
  assert.deepStrictEqual(errors, []);
});

test("what's waiting for a deleted message or game isn't copied", async () => {
  const { images, fetched, bucket } = setup();
  images.copy({ id: "1", gameId: "g1", images: [image("5"), image("6")] });
  images.copy({ id: "2", gameId: "g2", images: [image("7")] });
  images.copy({ id: "3", gameId: "g3", images: [image("8")] });
  images.removeMessage({ id: "1", gameId: "g1" });
  images.removeGame("g2");
  await images.idle();
  await settle();
  assert.deepStrictEqual(fetched, ["https://cdn/5", "https://cdn/8"]);
  assert.deepStrictEqual(bucket.removed, [
    "staging_chat/g1/1/",
    "staging_chat/g2/",
  ]);
});

test("a failed copy is tried three times, then left", async () => {
  const { images, fetched, stored, delays, messages, fire } = setup({
    async answer(link) {
      if (link.endsWith("/5")) throw new TypeError("fetch failed");
      return new Response("x");
    },
  });
  images.copy({ id: "1000", gameId: "g1", images: [image("5"), image("6")] });
  await settle();
  // One image's failure doesn't stop the next
  assert.deepStrictEqual(
    stored.map(([, imageId]) => imageId),
    ["6"],
  );
  await fire();
  await fire();
  await fire();
  await images.idle();
  assert.strictEqual(fetched.filter((link) => /5$/.test(link)).length, 3);
  assert.deepStrictEqual(delays, [5000, 60000]);
  assert.strictEqual(stored.length, 1);
  assert.deepStrictEqual(
    messages(),
    Array(3).fill("Image copy failed: message 1000, image 5: TypeError"),
  );
});

test("a copy whose address can't be stored leaves no file", async () => {
  const { images, bucket, fire, messages } = setup({
    store: {
      async setImageUrl() {
        throw Object.assign(new Error("offline"), { code: 14 });
      },
      readChat: async () => ({ images: [image("5")] }),
    },
  });
  images.copy({ id: "1000", gameId: "g1", images: [image("5")] });
  await settle();
  await fire();
  assert.deepStrictEqual(bucket.removed, []);
  await fire();
  assert.deepStrictEqual(bucket.removed, ["staging_chat/g1/1000/5"]);
  assert.strictEqual(
    messages()[0],
    "Image copy failed: message 1000, image 5: 14",
  );
});

test("a repeated copy that fails leaves a file that's pointed to", async () => {
  const { images, bucket, stored, store, messages, fire } = setup();
  const copy = { id: "1000", gameId: "g1", images: [image("5")] };
  images.copy(copy);
  await images.idle();
  // As when an edit read the message just before the address was stored
  bucket.put = async () => {
    throw new Error("offline");
  };
  const { readChat } = store;
  store.readChat = async () => {
    store.readChat = readChat;
    throw Object.assign(new Error("offline"), { code: 14 });
  };
  images.copy(copy);
  await settle();
  // Giving up, it can't ask whether the file is needed until it's tried again
  for (let i = 0; i < 4; i++) await fire();
  assert.strictEqual(stored.length, 1);
  assert.deepStrictEqual(bucket.removed, []);
  assert.deepStrictEqual([...bucket.files.keys()], ["staging_chat/g1/1000/5"]);
  assert.strictEqual(
    messages().at(-1),
    "Image removal failed: staging_chat/g1/1000/5: 14",
  );
});

test("an image edited out between tries leaves no file", async () => {
  const { images, bucket, store } = setup();
  store.setImageUrl = async () => {
    throw new Error("offline");
  };
  images.copy({ id: "1000", gameId: "g1", images: [image("5")] });
  await settle();
  assert.strictEqual(bucket.files.size, 1);
  images.copy({ id: "1000", gameId: "g1", images: [] });
  await settle();
  assert.strictEqual(bucket.files.size, 0);
});

test("a file isn't written while an earlier one there is being removed", async () => {
  const { images, bucket } = setup();
  const { remove } = bucket;
  let finish;
  bucket.remove = async (path) => {
    await new Promise((resolve) => (finish = resolve));
    return remove(path);
  };
  images.remove({ id: "1000", gameId: "g1", imageIds: ["5"] });
  images.copy({ id: "1000", gameId: "g1", images: [image("5")] });
  await settle();
  assert.strictEqual(bucket.files.size, 0);
  finish();
  await images.idle();
  assert.strictEqual(bucket.files.size, 1);
});

test("a name that isn't one is refused", async () => {
  const { images, bucket, fetched, delays, messages } = setup();
  for (const bad of [undefined, null, "", 5, "a/b"]) {
    images.removeGame(bad);
    images.removeMessage({ id: bad, gameId: "g1" });
    images.removeMessage({ id: "1000", gameId: bad });
    images.remove({ id: "1000", gameId: "g1", imageIds: [bad] });
    images.copy({ id: "1000", gameId: bad, images: [image("5")] });
  }
  await images.idle();
  await settle();
  assert.deepStrictEqual(bucket.removed, []);
  assert.deepStrictEqual(fetched, []);
  assert.deepStrictEqual(delays, []);
  assert.strictEqual(messages().length, 25);
  assert.ok(messages().every((message) => message.endsWith(": REFUSED")));
});

test("settled doesn't wait for a retry, as idle does", async () => {
  const { images, fire } = setup({
    answer: async () => {
      throw new Error("offline");
    },
  });
  images.copy({ id: "1", gameId: "g1", images: [image("5"), image("6")] });
  let isIdle = false;
  images.idle().then(() => (isIdle = true));
  await images.settled();
  await images.settled();
  await settle();
  assert.strictEqual(isIdle, false);
  await fire();
  await fire();
  assert.strictEqual(isIdle, true);
});

test("a refusal isn't retried", async () => {
  const { images, fetched, delays, messages } = setup({
    answer: async () => new Response("gone", { status: 404 }),
  });
  images.copy({ id: "1000", gameId: "g1", images: [image("5")] });
  await images.idle();
  assert.strictEqual(fetched.length, 1);
  assert.deepStrictEqual(delays, []);
  assert.deepStrictEqual(messages(), [
    "Image copy failed: message 1000, image 5: HTTP 404",
  ]);
});

test("a server's error is retried", async () => {
  const { images, delays } = setup({
    answer: async () => new Response("", { status: 503 }),
  });
  images.copy({ id: "1000", gameId: "g1", images: [image("5")] });
  await settle();
  assert.deepStrictEqual(delays, [5000]);
});

test("an image larger than it said is given up", async () => {
  const sizes = { 5: MAX_IMAGE_BYTES + 1, 6: MAX_IMAGE_BYTES };
  const { images, bucket, fetched, messages } = setup({
    answer: async (link) => new Response(Buffer.alloc(sizes[link.at(-1)])),
  });
  images.copy({ id: "1000", gameId: "g1", images: [image("5"), image("6")] });
  await images.idle();
  await settle();
  assert.deepStrictEqual([...bucket.files.keys()], ["staging_chat/g1/1000/6"]);
  assert.strictEqual(fetched.length, 2);
  assert.deepStrictEqual(messages(), [
    "Image copy failed: message 1000, image 5: too large",
  ]);
});

test("a copy that hangs is given up after 30 seconds", async (t) => {
  const limits = [];
  const { setTimeout: realSetTimeout } = global;
  t.mock.method(global, "setTimeout", (callback, ms) => {
    if (ms !== 30e3) return realSetTimeout(callback, ms);
    limits.push(callback);
  });
  const signals = [];
  const { images, bucket, delays, messages } = setup({
    answer: async (link, { signal }) => {
      signals.push(signal);
      return link.endsWith("5")
        ? new Promise(() => {})
        : new Response(Buffer.from("x"));
    },
  });
  // The next image's upload hangs, rather than its download
  bucket.put = () => new Promise(() => {});
  images.copy({ id: "1000", gameId: "g1", images: [image("5"), image("6")] });
  await settle();
  limits[0]();
  await settle();
  limits[1]();
  await settle();
  assert.ok(signals.every(({ aborted }) => aborted));
  assert.deepStrictEqual(delays, [5000, 5000]);
  assert.deepStrictEqual(messages(), [
    "Image copy failed: message 1000, image 5: timed out",
    "Image copy failed: message 1000, image 6: timed out",
  ]);
});

test("no report holds Discord's address", async () => {
  const link = "https://cdn.discordapp.com/x.png?hm=SECRET";
  const leaky = (fields) =>
    Object.assign(new Error(`GET ${link}`, { cause: new Error(link) }), {
      url: link,
      ...fields,
    });
  const thrown = [
    leaky(),
    leaky({ code: link }),
    leaky({ name: link }),
    leaky({ code: "ECONNRESET" }),
    [leaky({ code: 403 })],
    link,
    null,
  ];
  for (const error of thrown) {
    const failing = {
      answer: async () => {
        throw error;
      },
    };
    const fetching = setup(failing);
    const putting = setup();
    putting.bucket.put = failing.answer;
    const storing = setup({ store: { setImageUrl: failing.answer } });
    const removing = setup();
    removing.bucket.remove = failing.answer;
    removing.bucket.removeAll = failing.answer;
    for (const { images } of [fetching, putting, storing]) {
      images.copy({ id: "1", gameId: "g", images: [image("5", { link })] });
    }
    removing.images.remove({ id: "1", gameId: "g", imageIds: ["5"] });
    removing.images.removeMessage({ id: "1", gameId: "g" });
    await settle();
    for (const { errors } of [fetching, putting, storing, removing]) {
      assert.ok(errors.length);
      for (const err of errors) {
        const shown =
          inspect(err, { depth: null, showHidden: true }) + err.stack;
        assert.doesNotMatch(shown, /SECRET|cdn\.discordapp\.com/);
        assert.strictEqual("cause" in err, false);
      }
    }
  }
});

test("a failed removal is retried until it's done", async () => {
  const { images, bucket, delays, messages, fire } = setup();
  const { remove } = bucket;
  let failures = 2;
  bucket.remove = async (path) => {
    if (failures-- > 0) throw Object.assign(new Error("no"), { code: 403 });
    return remove(path);
  };
  images.remove({ id: "1000", gameId: "g1", imageIds: ["5"] });
  await settle();
  await fire();
  await fire();
  assert.deepStrictEqual(bucket.removed, ["staging_chat/g1/1000/5"]);
  assert.deepStrictEqual(delays, [5000, 15000]);
  assert.deepStrictEqual(
    messages(),
    Array(2).fill("Image removal failed: staging_chat/g1/1000/5: 403"),
  );
});

test("a removal that's refused isn't retried", async () => {
  const { openBucket } = require("../mirror/bucket");
  const { images, delays, messages } = setup({
    bucket: openBucket(
      { storageBucket: "b" },
      { getBucket: () => assert.fail("asked for the bucket") },
    ),
  });
  images.removeMessage({ id: "", gameId: "g1" });
  images.removeGame("");
  await settle();
  assert.deepStrictEqual(delays, []);
  assert.strictEqual(messages().length, 2);
});

test("two removals for one message both happen", async () => {
  const { images, bucket } = setup();
  images.remove({ id: "1000", gameId: "g1", imageIds: ["5"] });
  images.remove({ id: "1000", gameId: "g1", imageIds: ["6", "7"] });
  images.removeMessage({ id: "1000", gameId: "g1" });
  await settle();
  assert.deepStrictEqual(bucket.removed, [
    "staging_chat/g1/1000/5",
    "staging_chat/g1/1000/6",
    "staging_chat/g1/1000/7",
    "staging_chat/g1/1000/",
  ]);
});

test("a copy made after a failed removal isn't taken away by it", async () => {
  const { images, bucket, fire } = setup();
  const { remove } = bucket;
  bucket.remove = async () => {
    bucket.remove = remove;
    throw new Error("offline");
  };
  images.remove({ id: "1000", gameId: "g1", imageIds: ["5"] });
  await settle();
  images.copy({ id: "1000", gameId: "g1", images: [image("5")] });
  await images.idle();
  await fire();
  assert.deepStrictEqual([...bucket.files.keys()], ["staging_chat/g1/1000/5"]);
});

test("idle waits for a copy due to be retried, until it's not wanted", async () => {
  const { images } = setup({
    answer: async () => {
      throw new Error("offline");
    },
  });
  let isIdle = false;
  images.copy({ id: "1", gameId: "g1", images: [image("5")] });
  images.idle().then(() => (isIdle = true));
  await settle();
  // Another copy for the message keeps it waiting
  images.copy({ id: "1", gameId: "g1", images: [image("6")] });
  await settle();
  assert.strictEqual(isIdle, false);
  images.removeMessage({ id: "1", gameId: "g1" });
  await settle();
  assert.strictEqual(isIdle, true);
});

test("after stop, nothing more is fetched", async () => {
  const { images, fetched, timers, fire } = setup({
    answer: async () => {
      throw new Error("offline");
    },
  });
  images.copy({ id: "1", gameId: "g1", images: [image("5")] });
  await settle();
  images.copy({ id: "2", gameId: "g1", images: [image("6"), image("7")] });
  assert.strictEqual(timers.length, 1);
  images.stop();
  images.copy({ id: "3", gameId: "g1", images: [image("8")] });
  await settle();
  await fire();
  await images.idle();
  assert.deepStrictEqual(fetched, ["https://cdn/5", "https://cdn/6"]);
});
