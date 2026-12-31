const Discord = require("discord.js");
const fs = require("fs");
const path = require("path");
const auth = require("./auth.json");
const { getRoot } = require("./paths");
const seeks = require("./seeks");

const {
  createClient,
  handleMove,
  removeChannelFolder,
  sendMessage,
  setTimer,
  validPly,
} = require("./util");

const { themes } = require("./TPS-Ninja/src/themes");
const themeIDs = Object.values(themes).map(({ id }) => id);

const client = createClient();

// Load slash commands

client.commands = new Discord.Collection();
const commandsPath = path.join(__dirname, "commands");
const commandFiles = fs
  .readdirSync(commandsPath)
  .filter((file) => file.endsWith(".js"));
for (const file of commandFiles) {
  const filePath = path.join(commandsPath, file);
  const command = require(filePath);
  if ("data" in command && "execute" in command) {
    client.commands.set(command.data.name, command);
  } else {
    console.log(
      `[WARNING] The command at ${filePath} is missing a required "data" or "execute" property.`,
    );
  }
}

// Main code

// Before logging in: a button or a /tak could arrive ahead of ClientReady, and a
// seek posted then would be saved over the ones on disk
seeks.load();

client.on(Discord.Events.ClientReady, () => {
  console.log(`Logged in as ${client.user.tag}!`);

  // Restore timers
  const channelsDir = path.join(getRoot(), "data");
  if (!fs.existsSync(channelsDir)) {
    fs.mkdirSync(channelsDir);
    return;
  }
  const channels = fs.readdirSync(channelsDir);
  channels.forEach((channelId) => {
    const timersDir = path.join(channelsDir, channelId, "timers");
    if (!fs.existsSync(timersDir)) {
      return;
    }
    const timerFiles = fs.readdirSync(timersDir);
    timerFiles.forEach((timerFilename) => {
      const timerPath = path.join(timersDir, timerFilename);
      const timer = require(timerPath);
      if (timer && timer.timestamp && timer.type) {
        setTimer(timer, channelId);
      } else {
        console.log("Invalid timer:", timerPath);
      }
    });
  });
});

// Once the timers are restored, mirror the games if there's a mirror.json. A
// handler of its own, as the one above returns early when there's no data yet.
client.on(Discord.Events.ClientReady, () => {
  try {
    require("./mirror/index").start(client);
  } catch (err) {
    console.error("The mirror didn't start:", err);
  }
});

client.on(Discord.Events.ClientReady, () => {
  seeks.start(client).catch((err) => console.error(err));
});

client.on(Discord.Events.InteractionCreate, async (interaction) => {
  if (interaction.isAutocomplete()) {
    // Handle autocomplete

    const focusedOption = interaction.options.getFocused(true);
    if (focusedOption.name === "theme") {
      const focusedValue = focusedOption.value.trim().toLowerCase();
      return interaction.respond(
        themeIDs
          .filter((choice) => choice.startsWith(focusedValue))
          .map((choice) => ({ name: choice, value: choice })),
      );
    }
  } else if (interaction.isChatInputCommand()) {
    // Handle commands

    const command = interaction.client.commands.get(interaction.commandName);

    if (!command) {
      console.error(
        `No command matching ${interaction.commandName} was found.`,
      );
      return;
    }

    try {
      await command.execute(interaction, client);
    } catch (error) {
      console.error(error);
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp({
          content: "There was an error while executing this command!",
          ephemeral: true,
        });
      } else {
        await interaction.reply({
          content: "There was an error while executing this command!",
          ephemeral: true,
        });
      }
    }
  } else if (interaction.isButton()) {
    try {
      await seeks.handleButton(interaction, client);
    } catch (error) {
      console.error(error);
    }
  }
});

client.on(Discord.Events.MessageCreate, (msg) => {
  let message = msg.content.trim();
  if (
    message.length >= 4 &&
    ["!tak", "!rng"].includes(message.substring(0, 4).toLowerCase())
  ) {
    sendMessage(msg, "Please use my new slash commands!");
  } else if (validPly(message)) {
    return handleMove(msg, message);
  }
});

client.on(Discord.Events.ChannelDelete, removeChannelFolder);
client.on(Discord.Events.ThreadDelete, removeChannelFolder);

// A seek goes with its message
client.on(Discord.Events.MessageDelete, ({ id }) =>
  seeks.messagesDeleted([id]),
);
client.on(Discord.Events.MessageBulkDelete, (messages) =>
  seeks.messagesDeleted([...messages.keys()]),
);
client.on(Discord.Events.ChannelDelete, ({ id }) => seeks.channelDeleted(id));
client.on(Discord.Events.ThreadDelete, ({ id }) => seeks.channelDeleted(id));

client.on(Discord.Events.Error, (error) => {
  console.log(`ERROR: ${error}`);
});

client.on(Discord.Events.Warn, (warning) => {
  console.log(`WARNING: ${warning}`);
});

client.on(Discord.Events.RateLimit, (info) => {
  console.log(`RATE_LIMIT: ${info}`);
});

process.on("unhandledRejection", (error) => {
  console.error("Unhandled promise rejection:", error);
});

client.login(auth.token);
