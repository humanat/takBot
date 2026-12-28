const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadConfig } = require("../mirror/config");
const { openStore } = require("../mirror/store");

const template = path.join(__dirname, "..", "mirror.json.template");

function configFile(t, contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "takbot-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "mirror.json");
  fs.writeFileSync(file, contents);
  return file;
}

test("a missing config file leaves the mirror off", (t) => {
  const file = configFile(t, "{}");
  fs.rmSync(file);
  assert.strictEqual(loadConfig(file), null);
});

test("the template's contents load", () => {
  assert.deepStrictEqual(
    loadConfig(template),
    JSON.parse(fs.readFileSync(template, "utf8")),
  );
});

test("the optional settings have defaults", (t) => {
  const file = configFile(t, '{ "projectId": "demo-takbot" }');
  assert.deepStrictEqual(loadConfig(file), {
    projectId: "demo-takbot",
    collectionPrefix: "",
    guilds: {},
    appUrl: null,
  });
});

test("a config without a project is refused", (t) => {
  const file = configFile(t, '{ "collectionPrefix": "t_" }');
  assert.throws(() => loadConfig(file), /mirror\.json: .*projectId/);
});

test("a prefix that would change the path is refused", (t) => {
  const file = configFile(
    t,
    '{ "projectId": "demo-takbot", "collectionPrefix": "a/b" }',
  );
  assert.throws(() => loadConfig(file), /mirror\.json: .*collectionPrefix/);
});

test("invalid JSON is refused", (t) => {
  const file = configFile(t, '{ "projectId": ');
  assert.throws(() => loadConfig(file), /mirror\.json: /);
});

test("settings of the wrong kind are refused", (t) => {
  const refused = [
    ["projectId", ["", 5, null, {}]],
    ["collectionPrefix", [null, 5, ["a"]]],
    ["guilds", [null, "g1", ["g1"], 5]],
  ];
  for (const [key, values] of refused) {
    for (const value of values) {
      const contents = JSON.stringify({
        projectId: "demo-takbot",
        [key]: value,
      });
      const file = configFile(t, contents);
      assert.throws(
        () => loadConfig(file),
        new RegExp(`^Error: mirror\\.json: ${key} `),
        contents,
      );
    }
  }
});

test("a store without credentials is refused before Firebase loads", (t) => {
  const { FIRESTORE_EMULATOR_HOST } = process.env;
  delete process.env.FIRESTORE_EMULATOR_HOST;
  t.after(() => {
    if (FIRESTORE_EMULATOR_HOST) {
      process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_EMULATOR_HOST;
    }
  });
  assert.throws(() => openStore({ projectId: "demo-takbot" }), {
    message: "mirror.json: credentials is required",
  });
  assert.deepStrictEqual(
    Object.keys(require.cache).filter((file) =>
      file.includes(`${path.sep}firebase-admin${path.sep}`),
    ),
    [],
  );
});
