const { SlashCommandBuilder } = require("discord.js");
const { parseTPS } = require("../TPS-Ninja/src");
const { emitGameChanged } = require("../events");
const {
  clearDeleteTimer,
  createPtnFile,
  drawBoard,
  getGameData,
  getTheme,
  getTurnMessage,
  isGameOngoing,
  isPlayer,
  remotePost,
  saveGameData,
  sendMessage,
  sendPngToDiscord,
  setInactiveTimer,
  withLiveLink,
} = require("../util");

module.exports = {
  data: new SlashCommandBuilder()
    .setName("rematch")
    .setDescription("Swap seats and play again using the same game settings."),
  async execute(interaction) {
    const gameData = getGameData(interaction);
    if (!gameData) {
      return sendMessage(
        interaction,
        "I couldn't find a previous game in this channel.",
        true,
      );
    } else if (isGameOngoing(interaction)) {
      return sendMessage(
        interaction,
        "There's still a game in progress!",
        true,
      );
    } else if (!isPlayer(interaction.member.id, gameData)) {
      return sendMessage(
        interaction,
        "Only the previous players can rematch.",
        true,
      );
    }

    // Swap players
    [
      gameData.player1,
      gameData.player1Id,
      gameData.player2,
      gameData.player2Id,
    ] = [
      gameData.player2,
      gameData.player2Id,
      gameData.player1,
      gameData.player1Id,
    ];

    // Generate new game ID
    const gameId = createPtnFile(gameData);
    gameData.gameId = gameId;

    // Not waited for, as Discord can hold a rename back for minutes
    interaction.channel
      .setName(`${gameData.player1}-🆚-${gameData.player2}`)
      .catch(console.error);
    // The move number is not stored with the game: a game started from a TPS
    // begins at that position's number, as /tak computes it.
    if (gameData.initialTPS) {
      const parsed = parseTPS(gameData.initialTPS);
      gameData.moveNumber = Number(parsed.linenum);
      gameData.turnMarker = String(parsed.player);
    }

    let canvas;
    try {
      canvas = drawBoard(
        { ...gameData, tps: gameData.initialTPS || gameData.size },
        getTheme(interaction),
      );
    } catch (err) {
      console.error(err);
      return sendMessage(
        interaction,
        "Something went wrong when I tried to draw the board.",
        true,
      );
    }

    saveGameData(interaction, { tps: canvas.id, gameData });
    emitGameChanged(interaction.channel.id, "rematch", gameData.gameId);
    const message = withLiveLink(
      getTurnMessage(gameData, canvas),
      interaction.channel.id,
      gameData.gameId,
    );
    const { content, ...options } = remotePost(
      interaction,
      message,
      gameData[`player${canvas.player}Id`],
      "started a rematch.",
    );
    sendPngToDiscord(interaction, canvas, content, options);

    clearDeleteTimer(interaction);
    setInactiveTimer(interaction, gameData, canvas);

    if (interaction.isRemote) {
      interaction.result = {
        gameId: gameData.gameId,
        channelId: interaction.channel.id,
      };
    }
  },
};
