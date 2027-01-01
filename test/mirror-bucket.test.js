const test = require("node:test");
const assert = require("node:assert");
const { Readable, Writable } = require("stream");
const { openBucket } = require("../mirror/bucket");

// Cloud Storage's bucket, recording what it's asked for
function setup({ deleteError, writeError } = {}) {
  const calls = [];
  const written = [];
  let opened = 0;
  const fake = {
    file: (path) => ({
      createWriteStream(options) {
        calls.push(["write", path, options]);
        return new Writable({
          write(chunk, encoding, done) {
            written.push(chunk);
            done(writeError);
          },
        });
      },
      async delete() {
        calls.push(["delete", path]);
        if (deleteError) throw deleteError;
      },
    }),
    async deleteFiles(options) {
      calls.push(["deleteFiles", options]);
    },
  };
  const bucket = openBucket(
    { storageBucket: "b.appspot.com" },
    {
      getBucket() {
        opened++;
        return fake;
      },
    },
  );
  return { bucket, calls, written, opened: () => opened };
}

const withCode = (code) => Object.assign(new Error("no"), { code });

test("a file is written with its type, for the reader's browser alone to keep", async () => {
  const { bucket, calls, written } = setup();
  await bucket.put("chat/g1/1000/5", Readable.from([Buffer.from("png")]), {
    contentType: "image/png",
  });
  assert.deepStrictEqual(calls, [
    [
      "write",
      "chat/g1/1000/5",
      {
        resumable: false,
        metadata: {
          contentType: "image/png",
          cacheControl: "private, max-age=31536000, immutable",
        },
      },
    ],
  ]);
  assert.strictEqual(Buffer.concat(written).toString(), "png");
});

test("a write fails with its source or its bucket", async () => {
  const contentType = "image/png";
  const source = Readable.from(
    (async function* () {
      yield Buffer.from("p");
      throw withCode("SOURCE");
    })(),
  );
  await assert.rejects(setup().bucket.put("a/b", source, { contentType }), {
    code: "SOURCE",
  });
  const { bucket } = setup({ writeError: withCode(503) });
  await assert.rejects(
    bucket.put("a/b", Readable.from([Buffer.from("p")]), { contentType }),
    { code: 503 },
  );
});

test("removing a file that's gone is no error", async () => {
  const gone = setup({ deleteError: withCode(404) });
  await gone.bucket.remove("chat/g1/1000/5");
  assert.deepStrictEqual(gone.calls, [["delete", "chat/g1/1000/5"]]);
  const refused = setup({ deleteError: withCode(403) });
  await assert.rejects(refused.bucket.remove("chat/g1/1000/5"), { code: 403 });
});

test("a folder is removed by its whole name", async () => {
  const { bucket, calls } = setup();
  await bucket.removeAll("chat/g1/1000/");
  await bucket.removeAll("staging_chat/g1/");
  assert.deepStrictEqual(calls, [
    ["deleteFiles", { prefix: "chat/g1/1000/", force: true }],
    ["deleteFiles", { prefix: "staging_chat/g1/", force: true }],
  ]);
});

test("a folder without a name is refused", async () => {
  const { bucket, calls, opened } = setup();
  for (const folder of [
    "",
    "/",
    "chat/",
    "chat/g1",
    "chat//",
    "chat/g1//",
    "/g1/",
    "chat//1000/",
    undefined,
    null,
  ]) {
    await assert.rejects(bucket.removeAll(folder), String(folder));
  }
  assert.deepStrictEqual(calls, []);
  assert.strictEqual(opened(), 0);
});

test("the bucket is opened once, at its first use", async () => {
  const { bucket, opened } = setup();
  assert.strictEqual(
    bucket.addressOf("staging_chat/g1/1000/5"),
    "https://firebasestorage.googleapis.com/v0/b/b.appspot.com/o/staging_chat%2Fg1%2F1000%2F5?alt=media",
  );
  assert.strictEqual(opened(), 0);
  await bucket.remove("a/b");
  await bucket.remove("a/c");
  assert.strictEqual(opened(), 1);
});

test("without a storageBucket there's no bucket", () => {
  const getBucket = () => assert.fail("asked for a bucket");
  assert.strictEqual(openBucket({ storageBucket: null }, { getBucket }), null);
  assert.strictEqual(openBucket({}, { getBucket }), null);
  assert.strictEqual(openBucket({}), null);
});
