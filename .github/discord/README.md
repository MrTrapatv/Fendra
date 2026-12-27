# Fendra on Discord

When a new version of Fendra reaches `main`, `announce.mjs` posts it on Discord in English and Italian. GitHub Actions runs it (`.github/workflows/discord.yml`), so there is no server to maintain.

To turn it on, create a webhook in the settings of the Discord channel (**Integrations > Webhooks**) and save its address as the Actions secret `DISCORD_WEBHOOK`. Anyone with that address can write in the channel: never put it anywhere else.

To announce the current version again, run the **Discord** workflow by hand from the Actions tab.
