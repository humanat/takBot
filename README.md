# README

1. Install NodeJS and NPM
2. Clone the repo (<https://github.com/humanat/takBot>)
3. Run `npm i`
4. Run `git submodule init && git submodule sync && git submodule update`
5. Run `pushd TPS-Ninja && npm i && popd`
6. Run `cp auth.json.template auth.json; cp results.db.template results.db`
7. Make your own application through Discord (<https://discord.com/developers/applications>)
8. Copy the token from the Bot page and paste it in `auth.json` after `token`.
9. Copy the Application ID from the General Information page and paste it in `auth.json` after `clientId`.
10. Run `node deploy-commands`
11. Run `node bot` (`Ctrl+C` to end)
12. Invite your bot to your own Discord server by generating an invite link from the OAuth2 page of the Discord portal
    1. Add redirect URL `https://discordapp.com/oauth2/authorize?&client_id=<ClientID>&scope=bot` with your client ID.
    2. Select scopes `bot` and `messages.read`
    3. Select the appropriate permissions:
       - Manage Channels
       - Send Messages and Create Posts
       - Send Messages in Threads and Posts
       - Create Public Threads
       - Attach Files
       - Pin Messages
       - Manage Threads and Posts
       - Manage Webhooks (for chat sent from PTN Ninja)
    4. Press the Copy button in the Scopes section
    5. Paste into a new browser tab

## Open games

`/tak` without an opponent posts an open game that anyone can join with its button. Where open games are posted, takBot needs these permissions: View Channel, Send Messages, Read Message History (to find an open game's message again), Create Public Threads and Manage Threads and Posts (to remove the game's thread if adding a player fails). A moderator who deletes an open game's message removes the game everywhere. Run `node deploy-commands` again after updating, or Discord keeps requiring an opponent.

An open game's post can also ping a role, for those who want to hear of them: see `seekPingRole` under [Mirror](#mirror).

takBot keeps its open games in `data/seeks.json`. It writes `seeks.json.tmp` beside it first, and renames a file it can't read to `seeks.json.unreadable-<time>`, then carries on with no open games.

## Mirror

takBot can mirror its games into Firestore. It does so only when there is a `mirror.json` beside `bot.js`; without that file nothing changes. Copy `mirror.json.template` and fill it in:

- `projectId`: the Firebase project.
- `credentials`: the absolute path of a service account key file. Keep the key outside the checkout.
- `collectionPrefix`: put before the collection's name, `gamesPublic`. Required: `""` is production's, and staging uses `staging_`. Two bots sharing a collection only touch each other's games if they also list the same server in `guilds`: each then removes that server's ongoing games and open games it has no files for.
- `appUrl`: where PTN Ninja is, for the links takBot posts. An `http://` or `https://` URL, or `null` for no links.
- `guilds`: the servers whose games are mirrored, by guild ID. A server's `homeChannelId`, a channel ID as a string of digits, is optional; replace the template's zeros with it, or remove it. It's the channel where takBot makes the thread for a game started from PTN Ninja.
- `chat`: whether takBot mirrors the chat of a mirrored game's thread. `true` if left out.
- `seeks`: whether takBot mirrors open games into the `seeks` collection, under the same prefix, for PTN Ninja to list. `true` if left out.
- `seekPingRole`: a role ID, as a string of digits, which the post of an open game mentions, whether it came from `/tak` or PTN Ninja. `null`, or left out, pings nobody; nor does the server's own ID, which is its @everyone role. It works whatever `seeks` says, and in any server that has the role, listed in `guilds` or not. A poster's open games ping at most once an hour in each server; the rest are posted without the mention, and a restart forgets the hour. The role must allow anyone to mention it, or takBot needs the "Mention @everyone, @here, and All Roles" permission: otherwise the mention shows but notifies nobody.
- `storageBucket`: the name of the Firebase Storage bucket, such as `your-firebase-project.appspot.com`, where takBot keeps a copy of the images in the chat. The service account needs the Storage Object User role on that bucket. `null`, or left out, copies nothing, and images stay links that stop working after about a day; so does setting `chat` to `false`. Turning it off leaves the copies already made, to delete by hand, and the `images` of messages already stored: a later edit can show an image twice, in `images` and as a link in `content`, and an image edited out stays in `images`.
- `requests`: whether takBot acts on the requests PTN Ninja makes for players (moves, undos, draws, resignations, rematches and new games), in the `requests` collection under the same prefix. `true` if left out.

Each open game posted in a listed server is mirrored while anyone can join it, unless it's blind or the channel it's in isn't visible to everyone. A joined one is marked with the game and who joined, and deleted one to two hours later. Setting `seeks` to `false`, or removing a server from `guilds`, leaves the documents already written, to delete by hand.

Each player of a mirrored game also gets a public profile (name and avatar) in the `profiles` collection, under the same prefix, by Discord ID.

The messages people send in a mirrored game's thread or channel are mirrored into the `chat` collection, under the same prefix, with their authors' names and avatars. Edits and deletions are too.

A message's `text` is plain: mentions are names and custom emoji are `:name:`. Each one also has:

- `content`: the text as Discord holds it, with its formatting marks, mentions and custom emoji, and its attachments' addresses after it, cut at 4,000 characters. Those in `images` are left out, so it can be empty.
- `mentions`: the names `content` refers to, as `{ users, roles, channels }`, each mapping IDs to names. A user's is their name in the server, or their username. It holds at most 50, and is left out, as is each empty map, when there are none.
- `replyTo`: on a reply, the answered message's `id`, its author's `discordId` and `name`, and the first 120 characters of its `text`, or `{ id, gone: true }` if it couldn't be fetched. `discordId` is `null` for a webhook's message that isn't stored. With a `storageBucket`, its images' addresses are left out of `text`, which is the first one's file name if nothing else is left.
- `images`: with a `storageBucket`, the message's images, each with its `id`, `name`, `contentType`, `width`, `height`, `spoiler`, `link` (Discord's address, which expires) and `url` (the copy's address, or `null` until there is one). Left out when there are none.

An image is a PNG, JPEG, GIF, WebP or AVIF attachment of at most 8 MB with a width and height, among the message's first 10. Any other attachment stays a link in `content`. takBot stores the message first, then copies its images one at a time to `chat/<game>/<message>/<attachment>`, under the same prefix, in the bucket. A failed copy is tried three times in all, unless Discord refuses it or it's over 8 MB; then the image keeps its `link` and a `null` `url`. An image's copy is deleted when it's edited out or its message is deleted, and a whole game's when the game is cancelled.

A restart or stop can leave behind:

- images with a `null` `url`, if their message was stored but they weren't copied yet. They aren't tried again, unless the message is edited.
- copies nothing points to, if they weren't deleted yet, or if the message was deleted while takBot was down.

An edit or deletion can leave such copies behind without a restart too, if Firestore makes the change but its answer is lost: tried again, it finds nothing to remove.

Messages mirrored before takBot stored these have only `text`. A message sent from PTN Ninja has its `text` as its `content`.

When takBot starts, it catches up on what was said while it was down, up to 1,000 messages per channel. It doesn't catch up on:

- edits and deletions made while it was down;
- the history of a channel that isn't a thread and has had nothing mirrored yet, as the older per-game channels held many games in a row. Those are mirrored from then on only.
- a message sent from PTN Ninja whose mirror write was cut off by a restart or stop. Its request can end `Interrupted` or `Chat unavailable` though the message was posted.

Blind games are mirrored only once they end. Games started with the scratch board off are mirrored as they're played, with the scratch board and analysis off in PTN Ninja until they end.

`npm test` runs the tests. `npm run test:firestore` runs the Firestore tests against the emulator; it needs Java, and downloads `firebase-tools@13` through npx.

To import the games already recorded, run `npm run import-history -- --dry-run` to see what would be written, then `npm run import-history`. Ongoing games and games with no result are skipped, and files that can't be read are listed. It stops after 10 failed writes in a row, and exits 1 if any write failed. It can be run again.

### Requests

PTN Ninja never changes a game itself. When a player who has connected Discord moves, undoes, draws, resigns, rematches, starts a game, posts, joins or cancels an open game, or sends a chat message there, it writes a request, and takBot carries it out as that player would in the thread, then marks it `done` or `rejected` with a reason. Finished requests are deleted after three days.

Each Discord account can have at most five requests being handled at once. It can start one new game every 30 seconds (posting or joining an open game counts as one; cancelling doesn't), and send five chat messages every 15 seconds.

A `newGame` with an opponent starts in a new thread of the home channel. If its `gameId` names a finished game, it starts in that game's thread instead, as `/tak` typed there would, so long as the last game there was between the same two players; otherwise it's rejected as `Game unavailable`. It goes to the home channel if the thread is gone. With no opponent, a `gameId` makes it an `Invalid request`.

A request is held to what the member could do in Discord. The restrictions a server puts on `/tak` itself under Integrations aren't consulted, though. These are rejected as `Not allowed to post`:

- `move` and `chat`, if the sender is timed out, or can't view the game's channel or thread or send messages there;
- `undo`, `draw`, `rematch` and `newGame`, if the sender is timed out, or can't view the channel the game is or would be in or use slash commands there (for a thread, the channel it belongs to);
- any of those six in a locked thread, unless the sender has Manage Threads and Posts there;
- `joinSeek`, if the joiner is timed out.

So a timed-out member can do only two things by request: resign, which any player can always do, and cancel their own open game.

Three requests are about open games:

- `newGame` with no opponent posts one in the server's `homeChannelId` channel. Its result is `seekId`, `channelId`, `messageId` and `listed`: whether everyone can view that channel. For a game posted this way to be listed in PTN Ninja, the home channel must be a regular text channel everyone can view.
- `joinSeek` (`seekId`) starts its game. Its result is `gameId` and `channelId`.
- `cancelSeek` (`seekId`) withdraws it, for whoever posted it.

With `seeks` set to `false`, all three are rejected as `Invalid request`. Otherwise, besides the reasons other requests can be rejected for, they can be rejected as:

- `Seek unavailable`: the open game is gone or being started, its server isn't listed, the joiner can't view its channel, or a cancel comes from someone else;
- `Not allowed to post`: the sender is timed out, or is posting one and can't view `homeChannelId` or use slash commands there;
- `You already have an open game`;
- `That's your own game`;
- `Post it in a regular channel`: `homeChannelId` is a thread, holds a game, or can't have threads.

A `chat` request posts its message, of up to 2,000 characters, in the game's thread or channel under the sender's name and avatar in the server. A member of the server may send one if they could post there themselves, and it pings nobody. It goes through a webhook of takBot's named `PTN Ninja`, so takBot needs the Manage Webhooks permission in the server's `homeChannelId` channel and in the channels of older games. Besides the reasons other requests can be rejected for, it can be rejected as:

- `Not allowed to post`: as above;
- `Slow down`: the account has sent five messages in the last 15 seconds;
- `Chat unavailable`: takBot couldn't post in the channel, or `chat` is `false`.

A request can sit unanswered because:

- takBot isn't running;
- takBot isn't listening where it was written: there's no `mirror.json`, `requests` is `false`, or `projectId` or `collectionPrefix` differ from PTN Ninja's;
- takBot can't reach Firestore. A listener that fails is started again after a minute.

Once takBot sees a request more than five minutes old, it rejects it as `Expired`. One that a restart cut off is rejected as `Interrupted`, and isn't run again.

Starting a game from PTN Ninja needs takBot to have the Send Messages, Create Public Threads and Manage Threads permissions in the server's `homeChannelId` channel, and games are started in the first server listed that has one.
