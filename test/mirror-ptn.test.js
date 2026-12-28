const test = require("node:test");
const assert = require("node:assert");
const { parsePtn } = require("../mirror/ptn");

// Copied from real files, names changed
const ONE_LINE_2021 =
  '[Player1 "ann"][Player2 "bob"][Size "6"][Komi "3"][Opening "no-swap"] c3 d4 Cc2 c2+ 4e4+22';
const ONE_LINE_2022 =
  '[Date "2022.01.25"][Time "08:30:06"][Site "https://github.com/humanat/takBot"][Player1 "ann"][Player2 "bob"][Size "6"][Komi "0"][Opening "swap"][Date "2022.01.25"][Time "12:33:16"][Result "0-R"] a6 A1 d4 B2> 1e2> Sc5 3e3<12 0-R';
const MULTI_LINE_2026 =
  '[Date "2026.12.21"]\n[Time "16:45:35"]\n[Result "0-R"]\n[Date "2026.12.19"]\n[Time "23:26:22"]\n[Site "https://github.com/humanat/takBot"]\n[Player1 "ann"]\n[Player2 "bob"]\n[Size "5"]\n[Opening "double black stack"]\n c3 a1 {nice} c2 3c3<12\n0-R';
const ONGOING =
  '[Date "2026.12.21"]\n[Time "10:29:42"]\n[Player1 "ann"]\n[Player2 "bob"]\n[Size "5"]\n[TPS "x5/x5/x5/x5/x5 1 1"]\n[caps "0"]\n a1 a5';

const moves = (game) => game.plies.map((p) => p.ply);

test("reads a finished one-line file without a result", () => {
  const game = parsePtn(ONE_LINE_2021);
  assert.deepStrictEqual(game.tags, {
    player1: "ann",
    player2: "bob",
    size: "6",
    komi: "3",
    opening: "no-swap",
  });
  assert.deepStrictEqual(moves(game), ["c3", "d4", "Cc2", "c2+", "4e4+22"]);
  assert.ok(game.plies.every((p) => p.comments.length === 0));
  assert.strictEqual(game.result, "");
});

test("writes plies as takBot does today and takes the result", () => {
  const game = parsePtn(ONE_LINE_2022);
  assert.deepStrictEqual(moves(game), [
    "a6",
    "a1",
    "d4",
    "b2>",
    "e2>",
    "Sc5",
    "3e3<12",
  ]);
  assert.strictEqual(game.result, "0-R");
  for (const key of ["date", "time", "site", "result"]) {
    assert.ok(!(key in game.tags), key);
  }
});

test("reads a multi-line file with a comment", () => {
  const game = parsePtn(MULTI_LINE_2026);
  assert.deepStrictEqual(game.plies, [
    { ply: "c3", comments: [] },
    { ply: "a1", comments: ["nice"] },
    { ply: "c2", comments: [] },
    { ply: "3c3<12", comments: [] },
  ]);
  assert.strictEqual(game.result, "0-R");
  assert.strictEqual(game.tags.opening, "double black stack");
});

test("reads an ongoing game with its starting tags", () => {
  const game = parsePtn(ONGOING);
  assert.strictEqual(game.tags.tps, "x5/x5/x5/x5/x5 1 1");
  assert.strictEqual(game.tags.caps, "0");
  assert.deepStrictEqual(moves(game), ["a1", "a5"]);
  assert.strictEqual(game.result, "");
});

test("keeps every comment of a ply, in order", () => {
  const { plies } = parsePtn('[Size "5"] a1 {one} {two} b2');
  assert.deepStrictEqual(plies[0].comments, ["one", "two"]);
  assert.deepStrictEqual(plies[1].comments, []);
});

test("trims comments, keeps their spaces and drops one before any ply", () => {
  const { plies } = parsePtn('[Size "5"] {early} a1{ good  move }');
  assert.deepStrictEqual(plies, [{ ply: "a1", comments: ["good  move"] }]);
});

test("takes a result from the end of the moves when no tag has it", () => {
  for (const result of ["R-0", "0-R", "F-0", "0-F", "1-0", "0-1", "1/2-1/2"]) {
    const game = parsePtn(`[Size "5"] a1 ${result}`);
    assert.strictEqual(game.result, result);
    assert.deepStrictEqual(moves(game), ["a1"]);
  }
});

test("keeps a repeated tag's first value, but the last result", () => {
  const game = parsePtn(
    '[Player1 "ann"][Result "R-0"][Player1 "cy"][Result "0-F"] a1',
  );
  assert.strictEqual(game.tags.player1, "ann");
  assert.strictEqual(game.result, "0-F");
});

test("rejects what it cannot read", () => {
  assert.throws(() => parsePtn('[Size "5"] a1 zz9'), /Unreadable PTN: zz9/);
  assert.throws(() => parsePtn('[Size "5"] a1 b2x'), /Unreadable PTN: b2x/);
  assert.throws(() => parsePtn('[Size "5"] a1 {open'), /Unreadable PTN: \{/);
});

test("a header with no moves has no plies", () => {
  assert.deepStrictEqual(parsePtn('[Size "5"]\n').plies, []);
});

test("skips empty comments", () => {
  const { plies } = parsePtn('[Size "5"] a1 {} { } b2');
  assert.deepStrictEqual(plies[0].comments, []);
});
