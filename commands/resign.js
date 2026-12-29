const { SlashCommandBuilder } = require("discord.js");
const { emitGameChanged } = require("../events");
const {
  addPlyToPtnFile,
  addToHistoryFile,
  cleanupFiles,
  clearInactiveTimer,
  getGameData,
  getLink,
  isGameOngoing,
  pinMessage,
  remotePost,
  renameChannel,
  sendMessage,
  setDeleteTimer,
} = require("../util");

module.exports = {
  data: new SlashCommandBuilder()
    .setName("resign")
    .setDescription("Forfeit the current game."),
  async execute(interaction) {
    let gameData = getGameData(interaction);

    if (!gameData || !isGameOngoing(interaction)) {
      return sendMessage(
        interaction,
        "There is no ongoing game in this channel.",
        true,
      );
    }

    let result;
    if (interaction.member.id === gameData.player1Id) {
      result = "0-1";
    } else if (interaction.member.id === gameData.player2Id) {
      result = "1-0";
    } else {
      return sendMessage(interaction, "You are not an active player.", true);
    }

    let nextPlayer = gameData.player1Id;
    if (gameData.turnMarker === "1") nextPlayer = gameData.player2Id;
    cleanupFiles(interaction.channel.id);
    if (gameData.gameId) {
      addToHistoryFile({
        gameId: gameData.gameId,
        player1: gameData.player1,
        player2: gameData.player2,
        komi: gameData.komi,
        opening: gameData.opening,
        result: result,
      });
    }
    emitGameChanged(interaction.channel.id, "end", gameData.gameId);
    const { content, ...options } = remotePost(
      interaction,
      `GG <@${nextPlayer}>! Game Ended ${result}\nHere's a link to the completed game:\nID: [${
        gameData.gameId
      }](${getLink(gameData.gameId)})`,
      null,
      "resigned.",
    );
    const finalMessage = await sendMessage(
      interaction,
      content,
      false,
      options,
    );
    clearInactiveTimer(interaction);
    const timed = setDeleteTimer(interaction);
    // Its timer is written only once its notice is sent, which for a remote
    // caller must come before the channel's next action
    if (interaction.isRemote) await timed.catch(console.error);
    await pinMessage(finalMessage);
    // A rename can be held back for minutes, which a remote caller's next
    // action in the channel mustn't wait out
    const renamed = renameChannel(interaction, false);
    return interaction.isRemote ? undefined : renamed;
  },
};
