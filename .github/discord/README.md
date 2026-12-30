# Fendra on Discord

`bot.mjs` is the Fendra bot. It has no server of its own: GitHub Actions runs it (`.github/workflows/discord.yml`).

- **setup**, when `server.json` changes on `main` or the workflow is started by hand: brings roles, permissions, channels and messages to what `server.json` says. It deletes nothing and leaves alone what the file does not name. Changes made on Discord to something in the file are undone the next time it runs, so edit the file. To rename a channel, add its old name to `was`.
- **announce**, when `version.json` changes on `main`: posts the new version in #updates, in English and Italian. Each version is announced once. If its notes change, the message is corrected.

The bot always looks offline on Discord, because it only connects when it has something to do.

## Turning it on

1. In the [Developer Portal](https://discord.com/developers/applications) create an application, and in **Bot** press **Reset Token**.
2. Save the token in this repository as the Actions secret `DISCORD_BOT_TOKEN`. Never write it anywhere else.
3. Add the bot to a server you own, with your Application ID at the end of this link:
   `https://discord.com/oauth2/authorize?scope=bot&permissions=2253294866230454&client_id=`
4. Run the **Discord** workflow. It prepares the server and announces the current version.

The server must belong to the same Discord account that created the application.
