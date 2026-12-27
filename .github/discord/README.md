# Fendra on Discord

`bot.mjs` is the Fendra bot. It has no server of its own: GitHub Actions runs it (`.github/workflows/discord.yml`).

- **setup**, the first time and whenever the workflow is started by hand from the Actions tab: creates the roles, channels and welcome message described in `server.json`. It can be repeated: it adds what is missing and deletes nothing.
- **announce**, when `version.json` changes on `main`: posts the new version in #updates, in English and Italian. Each version is announced once. If its notes change, the message is corrected.

The bot always looks offline on Discord, because it only connects when it has something to do.

## Turning it on

1. In the [Developer Portal](https://discord.com/developers/applications) create an application, and in **Bot** press **Reset Token**.
2. Save the token in this repository as the Actions secret `DISCORD_BOT_TOKEN`. Never write it anywhere else.
3. Add the bot to a server you own, with your Application ID at the end of this link:
   `https://discord.com/oauth2/authorize?scope=bot&permissions=2253294866230455&client_id=`
4. Run the **Discord** workflow. It prepares the server and announces the current version.

The server must belong to the same Discord account that created the application.
