# Fendra on Discord

`bot.mjs` is the Fendra bot. It has no server of its own: GitHub Actions runs it (`.github/workflows/discord.yml`).

- **setup**, when `server.json` changes on `main`: applies to the server only what changed in the file: roles, permissions, channels and messages. A message with `pin` is also pinned. Whatever is deleted, renamed or changed by hand on Discord stays that way. To rename a channel, keep its `id` and add its old name to `was`. `renamed` gives a new name to a channel made by hand. A channel listed in `retired` is deleted if no person has written in it.
- When the `emoji` list in `server.json` changes, every channel without an emoji at the start of its name gets one, chosen by the words in the name.
- **announce**, when `version.json` changes on `main`: posts the new version in #updates. Each version is announced once. If its notes change, the message is corrected.
- **videos**, **maps**, **links** and **notices**, every 15 minutes (`.github/workflows/discord-feed.yml`). Each run starts the next one after the wait timer of the environment `discord-feed` (15 minutes, in the settings of the repository), because GitHub starts scheduled runs late or not at all. To stop them, disable the workflow in the Actions tab.
  - **videos** posts in #updates every new video of the YouTube channel in `videos`, published after `since`.
  - **maps** posts in #ranked-maps every community map that becomes ranked, once, from the same public list that the site reads. The max FP of each difficulty use `flowPoints`: change it when the game changes how it counts them, and the posts already there are corrected at the next run.
  - **links** gives the role in `links.role` to the players who linked Discord to their Fendra account, and takes it back when they unlink it. The game server keeps the list. The bot proves who it is with a key made from its token: when the token is reset, the run writes the new fingerprint of the key in its log, and that goes in `fendra_admin.discord_key` in the database. The logs never name a player.
  - **notices** posts the messages for private channels, which wait in `fendra_admin.discord_notices` in the database. Their text never goes in this repository or in the logs. A line like `![name](https://...)` becomes an attached picture. A notice waits while anyone outside the roles of that channel in `server.json` can see it.

The bot always looks offline on Discord, because it only connects when it has something to do.

## Turning it on

1. In the [Developer Portal](https://discord.com/developers/applications) create an application, and in **Bot** press **Reset Token**.
2. Save the token in this repository as the Actions secret `DISCORD_BOT_TOKEN`. Never write it anywhere else.
3. Add the bot to a server you own, with your Application ID at the end of this link:
   `https://discord.com/oauth2/authorize?scope=bot&permissions=2253294866230454&client_id=`
4. Run the **Discord** workflow from the Actions tab with the **rebuild** box ticked. It prepares the server and announces the current version.

The server must belong to the same Discord account that created the application.
