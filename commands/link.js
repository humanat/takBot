const { SlashCommandBuilder } = require("discord.js");
const {
  getGameData,
  getLink,
  isLinkDisallowed,
  liveLink,
  sendMessage,
} = require("../util");

module.exports = {
  data: new SlashCommandBuilder()
    .setName("link")
    .setDescription(
      "Get a ptn.ninja link for the current game, or the game specified by ID.",
    )
    .addStringOption((option) =>
      option.setName("game").setDescription("ID of completed game"),
    ),
  async execute(interaction) {
    let gameId = interaction.options
      ? interaction.options.getString("game")
      : null;
    let message = "";
    if (gameId) {
      // Asking by ID is no way around a game's own setting
      if (isLinkDisallowed(gameId)) {
        return sendMessage(
          interaction,
          "Requests for links have been disallowed for this game.",
          true,
        );
      }
      message = `Game ID: ${gameId}\n`;
    } else {
      let gameData = getGameData(interaction);
      if (!gameData) {
        return sendMessage(
          interaction,
          "You must use the game ID to get a link for a completed game. See `/history` to get the game ID.",
          true,
        );
      }
      gameId = gameData.gameId;
      // A mirrored game's page follows the game, so it's the link to give
      const url = liveLink(
        interaction.channelId || interaction.channel.id,
        gameId,
      );
      if (url) return sendMessage(interaction, `<${url}>`);
      if (gameData.allowLinks === false) {
        return sendMessage(
          interaction,
          "Requests for links have been disallowed for this game.",
          true,
        );
      }
    }

    try {
      const link = getLink(gameId);
      return sendMessage(interaction, message + link);
    } catch (error) {
      return sendMessage(
        interaction,
        "I couldn't find a game with that ID.",
        true,
      );
    }
  },
};
