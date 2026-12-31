const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

// Run a copy of deploy-commands.js beside a made-up token and a discord.js
// whose registration does as given
function deploy(t, put) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "takbot-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  fs.copyFileSync(
    path.join(__dirname, "..", "deploy-commands.js"),
    path.join(root, "deploy-commands.js"),
  );
  fs.mkdirSync(path.join(root, "commands"));
  write("auth.json", JSON.stringify({ clientId: "1", token: "t" }));
  write(
    "node_modules/discord.js/index.js",
    `exports.Routes = { applicationCommands: () => "" };
     exports.REST = class {
       setToken() { return this; }
       async put() { ${put} }
     };`,
  );
  return spawnSync(process.execPath, ["deploy-commands.js"], { cwd: root });
}

test("registering the commands exits cleanly", (t) => {
  assert.strictEqual(deploy(t, "return [];").status, 0);
});

test("a registration that fails exits 1, for the deploy to stop", (t) => {
  const { status, stderr } = deploy(t, 'throw new Error("refused");');
  assert.match(String(stderr), /refused/);
  assert.strictEqual(status, 1);
});
