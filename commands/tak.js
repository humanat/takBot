const { SlashCommandBuilder } = require("discord.js");
const { emitGameChanged } = require("../events");
const { parseTPS, parseTheme } = require("../TPS-Ninja/src");
const {
  appName,
  clearDeleteTimer,
  createPtnFile,
  defaultTheme,
  drawBoard,
  getBoardPrefs,
  getGameData,
  getTheme,
  getTurnMessage,
  isGameChannel,
  isGameOngoing,
  OPENING_NAMES,
  remotePost,
  saveGameData,
  sendMessage,
  sendPngToDiscord,
  setInactiveTimer,
  setTheme,
  withLiveLink,
} = require("../util");

const started = () => `started a game from ${appName()}.`;

// The most the first board post waits to learn the channel's guild
const GUILD_LOOKUP_CAP_MS = 2000;

const BOT_OPPONENT_MESSAGE =
  "Sorry, I don't know how to play yet. I just facilitate games. Challenge someone else!";

// What the slash command's choices and limits guarantee, for callers that
// don't pass through them. Each is accepted when not given (null/undefined).
const isInt = (n) => Number.isInteger(n);
const isBool = (b) => typeof b === "boolean";
const oneOf =
  (...values) =>
  (v) =>
    values.includes(v);
const between = (min, max) => (n) => isInt(n) && n >= min && n <= max;
// Each piece is held in memory. No standard set has over 50 flats or 2 caps.
const MAX_PIECES = 100;
// Far longer than any position needs
const MAX_TPS_LENGTH = 1000;
const PARAM_CHECKS = [
  [
    "inactive-interval",
    "inactiveInterval",
    oneOf(864e5, 1728e5, 2592e5, 6048e5, -1),
  ],
  ["caps", "caps", between(0, MAX_PIECES)],
  ["flats", "flats", between(3, MAX_PIECES)],
  ["caps1", "caps1", between(0, MAX_PIECES)],
  ["flats1", "flats1", between(3, MAX_PIECES)],
  ["caps2", "caps2", between(0, MAX_PIECES)],
  ["flats2", "flats2", between(3, MAX_PIECES)],
  ["color", "color", oneOf("white", "black")],
  ["highlight", "highlight", oneOf("squares", "pieces", "both", "none")],
  ["flat-counts", "flatCounts", isBool],
  ["stack-counts", "stackCounts", isBool],
  ["road-connections", "showRoads", isBool],
  ["scratchboard", "scratchboard", isBool],
  ["blind", "blind", isBool],
];

// The refusal of who is to be played, if any
function opponentFault(opponent, isBot) {
  if (!opponent) return "Invalid opponent";
  if (isBot) return BOT_OPPONENT_MESSAGE;
}

// The game's options as given to the slash command
function slashParams(options) {
  const color = options.getInteger("color");
  return {
    color: color === 1 ? "white" : color === 2 ? "black" : undefined,
    tps: options.getString("tps"),
    size: options.getInteger("size"),
    komi: options.getNumber("komi"),
    opening: options.getString("opening"),
    caps: options.getInteger("caps"),
    flats: options.getInteger("flats"),
    caps1: options.getInteger("caps1"),
    flats1: options.getInteger("flats1"),
    caps2: options.getInteger("caps2"),
    flats2: options.getInteger("flats2"),
    inactiveInterval: options.getInteger("inactive-interval"),
    theme: options.getString("theme"),
    flatCounts: options.getBoolean("flat-counts"),
    stackCounts: options.getBoolean("stack-counts"),
    showRoads: options.getBoolean("road-connections"),
    highlight: options.getString("highlight"),
    scratchboard: options.getBoolean("scratchboard"),
    blind: options.getBoolean("blind"),
  };
}

// /tak without an opponent: a game anyone can join
async function postOpenGame(interaction) {
  // Required here, as seeks.js requires this file
  const seeks = require("../seeks");
  // Acknowledged first, as posting can outlast Discord's 3 seconds. The answer
  // edits this reply: sendMessage would post it publicly.
  await interaction.deferReply({ ephemeral: true });
  const { error, seek } = await seeks.post({
    channel: interaction.channel,
    member: interaction.member,
    params: slashParams(interaction.options),
  });
  return interaction.editReply(
    error || `Posted. Anyone can join it. ${seeks.messageUrl(seek)}`,
  );
}

// The name of the first invalid option in params, if any
function invalidOption(params) {
  const komi = params.komi;
  if (komi != null && !(typeof komi === "number" && isInt(komi * 2))) {
    return "komi";
  }
  for (const [name, key, isValid] of PARAM_CHECKS) {
    if (params[key] != null && !isValid(params[key])) return name;
  }
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName("tak")
    .setDescription("Begin a game of Tak, or post one that anyone can join.")
    .addUserOption((option) =>
      option
        .setName("opponent")
        .setDescription("Your opponent (leave out to post an open game)"),
    )
    .addIntegerOption((option) =>
      option
        .setName("size")
        .setDescription("Board size (6x6)")
        .addChoices(
          { name: "3x3", value: 3 },
          { name: "4x4", value: 4 },
          { name: "5x5", value: 5 },
          { name: "6x6", value: 6 },
          { name: "7x7", value: 7 },
          { name: "8x8", value: 8 },
        ),
    )
    .addNumberOption((option) =>
      option
        .setName("komi")
        .setDescription("Komi (0)")
        .addChoices(
          { name: "4.5", value: 4.5 },
          { name: "4", value: 4 },
          { name: "3.5", value: 3.5 },
          { name: "3", value: 3 },
          { name: "2.5", value: 2.5 },
          { name: "2", value: 2 },
          { name: "1.5", value: 1.5 },
          { name: "1", value: 1 },
          { name: "0.5", value: 0.5 },
          { name: "0", value: 0 },
          { name: "-0.5", value: -0.5 },
          { name: "-1", value: -1 },
          { name: "-1.5", value: -1.5 },
          { name: "-2", value: -2 },
          { name: "-2.5", value: -2.5 },
          { name: "-3", value: -3 },
          { name: "-3.5", value: -3.5 },
          { name: "-4", value: -4 },
          { name: "-4.5", value: -4.5 },
        ),
    )
    .addIntegerOption((option) =>
      option
        .setName("color")
        .setDescription("Choose your color (random)")
        .addChoices(
          { name: "White (Player 1)", value: 1 },
          { name: "Black (Player 2)", value: 2 },
        ),
    )
    .addStringOption((option) =>
      option.setName("tps").setDescription("Initial TPS (empty board)"),
    )
    .addStringOption((option) =>
      option
        .setName("opening")
        .setDescription("Opening variation (Swap)")
        .addChoices(
          ...Object.entries(OPENING_NAMES).map(([value, name]) => ({
            name,
            value,
          })),
        ),
    )
    .addIntegerOption((option) =>
      option
        .setName("caps")
        .setDescription("Cap stones per player (set by board size)")
        .setMinValue(0)
        .setMaxValue(MAX_PIECES),
    )
    .addIntegerOption((option) =>
      option
        .setName("flats")
        .setDescription("Flat stones per player (set by board size)")
        .setMinValue(3)
        .setMaxValue(MAX_PIECES),
    )
    .addIntegerOption((option) =>
      option
        .setName("caps1")
        .setDescription("Cap stones for Player 1 (same as the caps option)")
        .setMinValue(0)
        .setMaxValue(MAX_PIECES),
    )
    .addIntegerOption((option) =>
      option
        .setName("flats1")
        .setDescription("Flat stones for Player 1 (same as the flats option)")
        .setMinValue(3)
        .setMaxValue(MAX_PIECES),
    )
    .addIntegerOption((option) =>
      option
        .setName("caps2")
        .setDescription("Cap stones for Player 2 (same as the caps option)")
        .setMinValue(0)
        .setMaxValue(MAX_PIECES),
    )
    .addIntegerOption((option) =>
      option
        .setName("flats2")
        .setDescription("Flat stones for Player 2 (same as the flats option)")
        .setMinValue(3)
        .setMaxValue(MAX_PIECES),
    )
    .addIntegerOption((option) =>
      option
        .setName("inactive-interval")
        .setDescription("Remind an inactive player after (1 Day)")
        .addChoices(
          { name: "1 Day", value: 864e5 },
          { name: "2 Days", value: 1728e5 },
          { name: "3 Days", value: 2592e5 },
          { name: "1 Week", value: 6048e5 },
          { name: "Disabled", value: -1 },
        ),
    )
    .addStringOption((option) =>
      option
        .setName("theme")
        .setDescription("Theme name or JSON (discord)")
        .setAutocomplete(true),
    )
    .addStringOption((option) =>
      option
        .setName("highlight")
        .setDescription(
          "Mark the last move by its squares, pieces or both (Squares)",
        )
        .addChoices(
          { name: "Squares", value: "squares" },
          { name: "Pieces", value: "pieces" },
          { name: "Squares and Pieces", value: "both" },
          { name: "None", value: "none" },
        ),
    )
    .addBooleanOption((option) =>
      option.setName("flat-counts").setDescription("Show flat counts (True)"),
    )
    .addBooleanOption((option) =>
      option.setName("stack-counts").setDescription("Show stack counts (True)"),
    )
    .addBooleanOption((option) =>
      option
        .setName("road-connections")
        .setDescription("Show road connections (True)"),
    )
    .addBooleanOption((option) =>
      option
        .setName("scratchboard")
        .setDescription("Allow the scratch board and analysis (True)"),
    )
    .addBooleanOption((option) =>
      option
        .setName("blind")
        .setDescription("Play blind, with no board shown (False)"),
    ),
  async execute(interaction, client) {
    const options = interaction.options;
    const opponent = options.getUser("opponent");
    if (!opponent) {
      return postOpenGame(interaction);
    } else if (isGameOngoing(interaction)) {
      return sendMessage(interaction, "There's a game in progress!", true);
    } else if (client.user.id === opponent.id) {
      return sendMessage(interaction, BOT_OPPONENT_MESSAGE, true);
    }
    return startGame(interaction, opponent, slashParams(options));
  },
  prepareGame,
  startGame,
  BOT_OPPONENT_MESSAGE,
};

// Check a game's options and make all that starting it needs, writing and
// posting nothing, so that they can be checked long before it's started.
// starter and opponent are { id, displayName }; previous is the data of the
// channel's last game, if it had one, and channelTheme is the theme the
// channel is drawn in. An opponent with bot: true is refused. Returns { error }
// with the reply to give, or { gameData, canvas, theme }.
function prepareGame({
  starter,
  opponent,
  params,
  previous,
  channelTheme = defaultTheme,
}) {
  const fault = opponentFault(opponent, opponent?.bot);
  if (fault) return { error: fault };

  let player1;
  let displayName1;
  let player2;
  let displayName2;
  let thisPlayer =
    { white: 1, black: 2 }[params.color] || 1 + Math.round(Math.random());
  if (thisPlayer == 1) {
    player1 = starter;
    displayName1 = starter.displayName;
    player2 = opponent;
    displayName2 = opponent.displayName;
  } else {
    player1 = opponent;
    displayName1 = opponent.displayName;
    player2 = starter;
    displayName2 = starter.displayName;
  }

  let tps = params.tps;
  let tpsParsed;
  let size;
  if (tps != null && typeof tps !== "string") {
    return { error: "Invalid TPS notation" };
  }
  if (tps) {
    // TPS
    // parseTPS writes out every empty square counted, so a long count would
    // hang it. No row has ten.
    if (tps.length > MAX_TPS_LENGTH || /x\d{2,}/i.test(tps)) {
      return { error: "Invalid TPS notation" };
    }
    tpsParsed = parseTPS(tps);
    if (tpsParsed.error) {
      return { error: tpsParsed.error };
    }
    size = tpsParsed.size;
    if (size < 3 || size > 8) {
      return { error: "Invalid board size." };
    }
  } else {
    // Size
    size = params.size || 6;
    tps = size;
    if (!isInt(size) || size < 3 || size > 8) {
      return { error: "Invalid board size." };
    }
  }

  // Komi
  let komi = params.komi || 0;
  if (komi < -4.5 || komi > 4.5) {
    return { error: "Invalid komi." };
  }

  // Opening
  let opening = params.opening || "swap";
  if (
    opening != "swap" &&
    opening != "no-swap" &&
    opening != "no-edge swap" &&
    opening != "double black stack"
  ) {
    return { error: "Invalid opening." };
  }

  const invalid = invalidOption(params);
  if (invalid) {
    return { error: `Invalid ${invalid}.` };
  }

  // Piece counts
  const { caps, flats, caps1, flats1, caps2, flats2 } = params;

  // Inactivity Reminder Interval
  const inactiveInterval = params.inactiveInterval || 864e5;

  // Theme
  let theme = params.theme;
  if (theme) {
    try {
      theme = parseTheme(theme);
    } catch (err) {
      return { error: "Invalid theme" };
    }
  } else {
    theme = channelTheme;
  }

  // Board preferences, remembered from the channel's previous game
  const boardPrefs = getBoardPrefs(
    {
      flatCounts: params.flatCounts,
      stackCounts: params.stackCounts,
      showRoads: params.showRoads,
      highlight: params.highlight,
    },
    previous,
  );

  // Create game data
  const gameData = {
    player1Id: player1.id,
    player2Id: player2.id,
    player1: displayName1,
    player2: displayName2,
    size,
    komi,
    opening,
    inactiveInterval,
  };
  if (tpsParsed) {
    gameData.initialTPS = tps;
    gameData.moveNumber = Number(tpsParsed.linenum);
    gameData.turnMarker = String(tpsParsed.player);
  }

  // The piece counts go in before the file's header is written
  if (caps != null) gameData.caps = caps;
  if (flats != null) gameData.flats = flats;
  if (caps1 != null) gameData.caps1 = caps1;
  if (flats1 != null) gameData.flats1 = flats1;
  if (caps2 != null) gameData.caps2 = caps2;
  if (flats2 != null) gameData.flats2 = flats2;

  Object.assign(gameData, boardPrefs);
  if (params.scratchboard === false) gameData.scratchboard = false;
  if (params.blind) gameData.blind = true;

  // Drawn before any thread is made, so that a position that can't be drawn
  // leaves none behind
  let canvas;
  try {
    canvas = drawBoard({ ...gameData, tps }, theme);
  } catch (err) {
    console.error(err);
    return { error: "Something went wrong when I tried to draw the board." };
  }

  return { gameData, canvas, theme };
}

// Begin a game between the one who sent msg (a slash command or a remote
// message) and the opponent, from plain parameters. Absent parameters are
// the ones not given. A remote message's posts say `did`, and the first board
// may ping the ids in alsoPing besides whoever moves first. onStarted is called
// with { gameId, channelId } as soon as the game is saved.
async function startGame(
  msg,
  opponent,
  params = {},
  { did = started(), alsoPing = [], onStarted } = {},
) {
  // For remote callers: execute checks these first, to keep its reply order.
  // (Only a remote start refuses any bot: Discord users may challenge other
  // bots, and execute alone knows takBot's own id.)
  const fault = opponentFault(
    opponent,
    msg.isRemote && (opponent?.user ? opponent.user.bot : opponent?.bot),
  );
  if (fault) {
    return sendMessage(msg, fault, true);
  }
  // For remote callers: execute checks first, to keep its reply order.
  if (isGameOngoing(msg)) {
    return sendMessage(msg, "There's a game in progress!", true);
  }

  const { error, gameData, canvas, theme } = prepareGame({
    starter: { id: msg.member.id, displayName: msg.member.displayName },
    opponent: { id: opponent.id, displayName: opponent.displayName },
    params,
    previous: isGameChannel(msg) ? getGameData(msg) : null,
    channelTheme: getTheme(msg),
  });
  if (error) {
    return sendMessage(msg, error, true);
  }

  let destination = msg;
  let channelName = `${gameData.player1}-🆚-${gameData.player2}`;
  if (!isGameChannel(msg)) {
    // Make a new thread (which is a type of channel)
    let channel;
    try {
      channel = await msg.channel.threads.create({
        name: channelName,
      });
      if (msg.isRemote) msg.madeThread = true;
      destination = { channel };
      const { content, ...options } = remotePost(
        msg,
        `<#${channel.id}>`,
        null,
        did,
      );
      // A remote start's says who did what, so it waits until nothing can stop
      // the game. /tak's comes first, as it's the reply to the command.
      if (!msg.isRemote) await sendMessage(msg, content, false, options);
      await channel.members.add(gameData.player1Id);
      await channel.members.add(gameData.player2Id);
      if (msg.isRemote) await sendMessage(msg, content, false, options);
    } catch (err) {
      console.error(err);
      if (msg.isRemote && channel) await deleteThread(channel);
      return sendMessage(msg, "I wasn't able to create a new channel.", true);
    }
  } else {
    // Use existing channel
    // Not waited for, as Discord can hold a rename back for minutes
    msg.channel.setName(channelName).catch(console.error);
  }

  // Only now, so a thread that couldn't be made leaves no file behind
  gameData.gameId = createPtnFile(gameData);

  saveGameData(destination, { tps: canvas.id, gameData });
  onStarted?.({ gameId: gameData.gameId, channelId: destination.channel.id });
  if (params.theme) {
    setTheme(destination, theme);
  }
  emitGameChanged(destination.channel.id, "start", gameData.gameId);
  // Before the wait below, during which the game can already be played
  clearDeleteTimer(msg);
  setInactiveTimer(destination, gameData, canvas);

  // A running mirror needs the channel's guild to link to the game
  await prepareMirror(destination.channel.id);
  const message = withLiveLink(
    getTurnMessage(gameData, canvas),
    destination.channel.id,
    gameData.gameId,
  );
  const { content, ...options } = remotePost(
    msg,
    message,
    gameData[`player${canvas.player}Id`],
    did,
    alsoPing,
  );
  sendPngToDiscord(destination, canvas, content, options);

  if (msg.isRemote) {
    msg.result = { gameId: gameData.gameId, channelId: destination.channel.id };
  }
}

// Never fails: at worst an empty thread is left
async function deleteThread(thread) {
  try {
    await thread.delete();
  } catch (err) {
    console.error(err);
  }
}

// Never fails, and gives up after the cap: the game only misses its link
async function prepareMirror(channelId) {
  let timer;
  try {
    // Required here, as at the top it would form a cycle through util.js
    await Promise.race([
      require("../mirror/index").prepareChannel(channelId),
      new Promise((resolve) => {
        timer = setTimeout(resolve, GUILD_LOOKUP_CAP_MS);
      }),
    ]);
  } catch (err) {
    console.error(err);
  } finally {
    clearTimeout(timer);
  }
}
