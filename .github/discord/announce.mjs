// Announces a new version of Fendra on Discord, through the webhook of a channel.
// GitHub Actions runs it when version.json changes on main:  node announce.mjs [version.json before the change]
// With the file from before, it speaks only if the version number is different: correcting the notes sends nothing.
import { existsSync, readFileSync } from 'node:fs';

const GAME = 'https://github.com/MrTrapatv/fendra';
const NEWS = 'https://fendra.it/news.html';
const hook = process.env.DISCORD_WEBHOOK?.trim();

const order = v => [0, 1, 2, 3].reduce((n, i) => n * 1000 + Number(String(v).split(/[._]/)[i] || 0), 0);

// The same choice as the site: "next" is out, but the oldest games cannot download it by themselves.
function latest(path) {
  const all = JSON.parse(readFileSync(path, 'utf8'));
  return all.next && order(all.next.version) > order(all.version) ? all.next : all;
}

function message({ version, notes = {}, files }) {
  const file = files?.Windows;
  const zip = /^v?[\w.-]+\/[\w.-]+\.zip$/.test(file?.release ?? '') ? `${GAME}/releases/download/${file.release}` : `${GAME}/raw/main/download/Fendra_Windows.zip`;
  const size = file?.size ? ` (${Math.round(file.size / 1048576)} MB)` : '';
  return {
    username: 'Fendra',
    avatar_url: 'https://raw.githubusercontent.com/MrTrapatv/fendra/main/.github/discord/avatar.png',
    allowed_mentions: { parse: [] },
    embeds: [{
      title: `Fendra ${version}`,
      url: NEWS,
      color: 0xb03a8c,
      description: [
        notes.en,
        notes.it && `🇮🇹 ${notes.it}`,
        `**[Download · Scarica](${zip})**${size}  |  **[What's new · Novità](${NEWS})**`,
        '-# Already have Fendra? The main menu offers the update. · Hai già Fendra? Il menu principale propone l\'aggiornamento.',
      ].filter(Boolean).join('\n\n'),
    }],
  };
}

async function send(body) {
  for (let attempt = 1; ; attempt++) {
    const answer = await fetch(hook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (answer.ok) return;
    const why = await answer.json().catch(() => ({}));
    if (answer.status !== 429 || attempt === 5) throw new Error(`Discord answered ${answer.status}: ${why.message ?? 'no reason given'}`);
    await new Promise(done => setTimeout(done, (why.retry_after ?? 5) * 1000 + 250));
  }
}

const now = latest(new URL('../../version.json', import.meta.url));
const before = process.argv[2];
if (!hook) {
  console.log('Announcements are off: the secret DISCORD_WEBHOOK is missing.');
} else if (before && existsSync(before) && latest(before).version === now.version) {
  console.log(`Fendra ${now.version} is not a new version: nothing to announce.`);
} else {
  await send(message(now));
  console.log(`Fendra ${now.version} announced.`);
}
