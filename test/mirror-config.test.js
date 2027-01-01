const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { inspect } = require("util");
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
  const file = configFile(
    t,
    '{ "projectId": "demo-takbot", "collectionPrefix": "" }',
  );
  assert.deepStrictEqual(loadConfig(file), {
    projectId: "demo-takbot",
    collectionPrefix: "",
    guilds: {},
    appUrl: null,
    requests: true,
    chat: true,
    seeks: true,
    seekPingRole: null,
    storageBucket: null,
  });
});

test("storageBucket is a bucket's name or nothing", (t) => {
  const load = (storageBucket) =>
    loadConfig(
      configFile(
        t,
        JSON.stringify({
          projectId: "demo-takbot",
          collectionPrefix: "",
          storageBucket,
        }),
      ),
    ).storageBucket;
  assert.strictEqual(load(undefined), null);
  assert.strictEqual(load(null), null);
  assert.strictEqual(load("b.appspot.com"), "b.appspot.com");
  for (const refused of [5, "", false, {}]) {
    assert.throws(
      () => load(refused),
      { message: "mirror.json: storageBucket must be a bucket's name or null" },
      JSON.stringify(refused),
    );
  }
});

test("seekPingRole keeps a role ID", (t) => {
  const file = configFile(
    t,
    '{ "projectId": "demo-takbot", "collectionPrefix": "", "seekPingRole": "123456789012345678" }',
  );
  assert.strictEqual(loadConfig(file).seekPingRole, "123456789012345678");
});

test("a config without a project is refused", (t) => {
  const file = configFile(t, '{ "collectionPrefix": "t_" }');
  assert.throws(() => loadConfig(file), /mirror\.json: .*projectId/);
});

test("a config without a prefix is refused, as that would mean production", (t) => {
  for (const contents of [
    '{ "projectId": "demo-takbot" }',
    '{ "projectId": "demo-takbot", "colectionPrefix": "staging_" }',
  ]) {
    const file = configFile(t, contents);
    assert.throws(() => loadConfig(file), {
      message: 'mirror.json: collectionPrefix is required ("" for production)',
    });
  }
});

test("appUrl is an http(s) URL or nothing, without its trailing slashes", (t) => {
  const load = (appUrl) =>
    loadConfig(
      configFile(
        t,
        JSON.stringify({
          projectId: "demo-takbot",
          collectionPrefix: "",
          appUrl,
        }),
      ),
    ).appUrl;
  for (const [given, loaded] of [
    [undefined, null],
    [null, null],
    ["https://ptn.ninja", "https://ptn.ninja"],
    ["https://ptn.ninja/", "https://ptn.ninja"],
    ["http://localhost:8080//", "http://localhost:8080"],
  ]) {
    assert.strictEqual(load(given), loaded);
  }
  for (const refused of [
    "",
    "ptn.ninja",
    "ftp://x",
    "https://",
    5,
    false,
    {},
    ["https://x"],
  ]) {
    assert.throws(
      () => load(refused),
      { message: "mirror.json: appUrl must be an http(s) URL" },
      JSON.stringify(refused),
    );
  }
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
    ["requests", [null, "false", 0, {}]],
    ["chat", [null, "no", 0, {}]],
    ["seeks", [null, "no", 0, {}]],
    ["seekPingRole", ["abc", "", 5, false, {}, ["1"], "12a"]],
  ];
  for (const [key, values] of refused) {
    for (const value of values) {
      const contents = JSON.stringify({
        projectId: "demo-takbot",
        collectionPrefix: "",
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

function guildFile(t, guild) {
  return configFile(
    t,
    JSON.stringify({
      projectId: "demo-takbot",
      collectionPrefix: "",
      guilds: { 123: guild },
    }),
  );
}

test("a guild's home channel is a string of digits, or absent", (t) => {
  for (const guild of [{}, { homeChannelId: "456" }]) {
    assert.deepStrictEqual(loadConfig(guildFile(t, guild)).guilds, {
      123: guild,
    });
  }
  for (const homeChannelId of ["", "abc", "12a", " 12", 456, null, ["1"]]) {
    assert.throws(
      () => loadConfig(guildFile(t, { homeChannelId })),
      {
        message:
          "mirror.json: homeChannelId of guild 123 must be a string of digits",
      },
      JSON.stringify(homeChannelId),
    );
  }
});

test("requests can be turned off", (t) => {
  const file = configFile(
    t,
    '{ "projectId": "demo-takbot", "collectionPrefix": "", "requests": false }',
  );
  assert.strictEqual(loadConfig(file).requests, false);
});

test("chat can be turned off", (t) => {
  const file = configFile(
    t,
    '{ "projectId": "demo-takbot", "collectionPrefix": "", "chat": false }',
  );
  assert.strictEqual(loadConfig(file).chat, false);
});

test("chat that isn't true or false is refused", (t) => {
  const file = configFile(
    t,
    '{ "projectId": "demo-takbot", "collectionPrefix": "", "chat": "no" }',
  );
  assert.throws(() => loadConfig(file), {
    message: "mirror.json: chat must be true or false",
  });
});

test("seeks can be turned off, and only with true or false", (t) => {
  const load = (seeks) =>
    loadConfig(
      configFile(
        t,
        `{ "projectId": "demo-takbot", "collectionPrefix": "", "seeks": ${seeks} }`,
      ),
    );
  assert.strictEqual(load("false").seeks, false);
  assert.throws(() => load('"no"'), {
    message: "mirror.json: seeks must be true or false",
  });
});

function withoutEmulator(t) {
  const { FIRESTORE_EMULATOR_HOST } = process.env;
  delete process.env.FIRESTORE_EMULATOR_HOST;
  t.after(() => {
    if (FIRESTORE_EMULATOR_HOST) {
      process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_EMULATOR_HOST;
    }
  });
}

test("a key that can't be read is refused without naming its file", (t) => {
  withoutEmulator(t);
  const invalid = configFile(t, "{ not a key");
  const dir = path.dirname(invalid);
  for (const [credentials, code] of [
    [path.join(dir, "missing.json"), "ENOENT"],
    [invalid, "invalid JSON"],
  ]) {
    assert.throws(
      () => openStore({ projectId: "demo-takbot", credentials }),
      (err) => {
        assert.strictEqual(
          err.message,
          `mirror.json: the credentials file can't be read (${code})`,
        );
        // As console.error would show it
        assert.ok(!inspect(err).includes(dir));
        assert.ok(!("cause" in err));
        return true;
      },
    );
  }
});

test("a store without credentials is refused before Firebase loads", (t) => {
  withoutEmulator(t);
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

// Node resolves the bare name ./mirror to mirror.json before the mirror folder,
// so with a config in place the bare name loads the config, not the code
test("nothing requires the mirror folder by its bare name", () => {
  const root = path.join(__dirname, "..");
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", "TPS-Ninja", "data", ".git"].includes(entry.name)) {
        continue;
      }
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith(".js")) files.push(file);
    }
  };
  walk(root);
  const bare = /require\((["'])(?:\.\.?\/)+mirror\1\)/;
  const offenders = files.filter((file) =>
    bare.test(fs.readFileSync(file, "utf8")),
  );
  assert.deepEqual(offenders, []);
});
