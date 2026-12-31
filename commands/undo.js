const { SlashCommandBuilder } = require("discord.js");
const { emitGameChanged } = require("../events");
const {
  clearDrawOffer,
  clearInactiveTimer,
  deleteLastTurn,
  drawBoard,
  getGameData,
  getTheme,
  getTurnMessage,
  isGameOngoing,
  isPlayer,
  remotePost,
  sendMessage,
  sendPngToDiscord,
  setInactiveTimer,
} = require("../util");

module.exports = {
  data: new SlashCommandBuilder()
    .setName("undo")
    .setDescription("Undo your previous move."),
  async execute(interaction) {
    let gameData = getGameData(interaction);
    if (!gameData) {
      return sendMessage(interaction, "This isn't a game channel.", true);
    }

    if (!gameData.hl) {
      return sendMessage(interaction, "There's nothing to undo.", true);
    }

    if (!isGameOngoing(interaction)) {
      return sendMessage(
        interaction,
        "The game is over, but you can start a new game using the `tps` option to resume from the last position!",
        true,
      );
    }

    if (!isPlayer(interaction.member.id, gameData)) {
      return sendMessage(interaction, "This isn't your game.", true);
    }

    if (
      (gameData.turnMarker === "1" &&
        interaction.member.id != gameData.player2Id) ||
      (gameData.turnMarker === "2" &&
        interaction.member.id != gameData.player1Id)
    ) {
      return sendMessage(
        interaction,
        "You cannot undo your opponent's move.",
        true,
      );
    }

    deleteLastTurn(interaction, gameData);
    clearDrawOffer(interaction);
    gameData = getGameData(interaction);
    emitGameChanged(interaction.channel.id, "undo", gameData.gameId);
    const canvas = drawBoard(gameData, getTheme(interaction));
    const message = "Undo complete!\n" + getTurnMessage(gameData, canvas);

    clearInactiveTimer(interaction);
    setInactiveTimer(interaction, gameData, canvas);

    const { content, ...options } = remotePost(
      interaction,
      message,
      gameData[`player${canvas.player}Id`],
      // Whose turn it is again says who undid
      null,
    );
    return sendPngToDiscord(interaction, canvas, content, options);
  },
};
