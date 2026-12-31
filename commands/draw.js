const { SlashCommandBuilder } = require("discord.js");
const { emitGameChanged } = require("../events");
const {
  actorName,
  addToHistoryFile,
  cleanupFiles,
  clearInactiveTimer,
  getGameData,
  getLink,
  isGameOngoing,
  isPlayer,
  pinMessage,
  remotePost,
  renameChannel,
  saveGameData,
  sendMessage,
  setDeleteTimer,
} = require("../util");

module.exports = {
  data: new SlashCommandBuilder()
    .setName("draw")
    .setDescription(
      "Offer a draw, accept your opponent's offer, or withdraw your own.",
    ),
  async execute(interaction) {
    let gameData = getGameData(interaction);

    if (!gameData) {
      return sendMessage(interaction, "This isn't a game channel.", true);
    }

    if (!isGameOngoing(interaction)) {
      return sendMessage(
        interaction,
        "There is no ongoing game in this channel.",
        true,
      );
    }

    if (!isPlayer(interaction.member.id, gameData)) {
      return sendMessage(interaction, "You are not an active player.", true);
    }

    const opponentId =
      interaction.member.id === gameData.player1Id
        ? gameData.player2Id
        : gameData.player1Id;

    // An offer is only valid if the board hasn't changed since it was made.
    const offer = gameData.drawOffer;
    const offerIsValid = offer && offer.tps === gameData.tps;

    // When one player controls both seats, there's no one to accept the offer,
    // so the draw takes effect immediately.
    const isSelfPlay = gameData.player1Id === gameData.player2Id;

    // Their own offer, asked for again, is withdrawn
    if (
      !isSelfPlay &&
      offerIsValid &&
      offer.playerId === interaction.member.id
    ) {
      delete gameData.drawOffer;
      saveGameData(interaction, { gameData });
      emitGameChanged(interaction.channel.id, "drawOffer", gameData.gameId);
      const { content, ...options } = remotePost(
        interaction,
        "",
        null,
        "withdrew their draw offer.",
      );
      return sendMessage(
        interaction,
        interaction.isRemote
          ? content.trim()
          : `${actorName(interaction)} withdrew their draw offer.`,
        false,
        options,
      );
    }

    if (isSelfPlay || (offerIsValid && offer.playerId === opponentId)) {
      // Offer is accepted (or self-play): end the game as a draw.
      const result = "1/2-1/2";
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
        `Draw accepted! Game Ended ${result}\nHere's a link to the completed game:\nID: [${
          gameData.gameId
        }](${getLink(gameData.gameId)})`,
        null,
        // Only the opponent can accept, and the post says it was
        null,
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
    }

    // No valid offer: record this player's draw offer.
    gameData.drawOffer = {
      playerId: interaction.member.id,
      tps: gameData.tps,
    };
    saveGameData(interaction, { gameData });
    emitGameChanged(interaction.channel.id, "drawOffer", gameData.gameId);

    // The usual wording already begins by naming who offers
    const request = `<@${opponentId}>, use \`/draw\` to accept.`;
    const { content, ...options } = remotePost(
      interaction,
      request,
      opponentId,
      "offers a draw.",
    );
    return sendMessage(
      interaction,
      interaction.isRemote
        ? content
        : `${actorName(interaction)} offers a draw. ${request}`,
      false,
      options,
    );
  },
};
