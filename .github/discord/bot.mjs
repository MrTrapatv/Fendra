// The Fendra bot for Discord. It runs on GitHub Actions, only when there is something to do:
//   node bot.mjs setup      brings roles, channels and messages to what server.json says
//   node bot.mjs announce   announces the version in version.json, once
//   node bot.mjs setup announce   does both
// All of it can be repeated safely: nothing is ever deleted, and what server.json does not name is left alone.
import { appendFileSync, readFileSync } from 'node:fs';

const API = process.env.DISCORD_API || 'https://discord.com/api/v10';
const TOKEN = process.env.DISCORD_BOT_TOKEN?.trim();
const GAME = 'https://github.com/MrTrapatv/fendra';
const NEWS = 'https://fendra.it/news.html';
const CYAN = 0x6fecff;
const TEXT = 0, VOICE = 2, CATEGORY = 4, MEMBER = 1, ROLE = 0;

const BITS = {
  KICK_MEMBERS: 1, BAN_MEMBERS: 2, MANAGE_CHANNELS: 4, MANAGE_GUILD: 5, VIEW_AUDIT_LOG: 7,
  VIEW_CHANNEL: 10, SEND_MESSAGES: 11, MANAGE_MESSAGES: 13, EMBED_LINKS: 14, READ_MESSAGE_HISTORY: 16, MENTION_EVERYONE: 17,
  CONNECT: 20, MANAGE_NICKNAMES: 27, MANAGE_ROLES: 28, MANAGE_THREADS: 34, CREATE_PUBLIC_THREADS: 35, CREATE_PRIVATE_THREADS: 36,
  SEND_MESSAGES_IN_THREADS: 38, MODERATE_MEMBERS: 40, PIN_MESSAGES: 51,
};
const bits = names => names.reduce((sum, name) => sum | (1n << BigInt(BITS[name])), 0n);

const here = name => new URL(name, import.meta.url);
const plan = JSON.parse(readFileSync(here('server.json'), 'utf8'));

function say(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
}

async function discord(method, path, body) {
  for (let attempt = 1; ; attempt++) {
    const answer = await fetch(API + path, {
      method,
      headers: { Authorization: `Bot ${TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': `DiscordBot (${GAME}, 1.0)` },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (answer.ok) return answer.status === 204 ? null : answer.json();
    const why = await answer.json().catch(() => ({}));
    if (answer.status === 429 && attempt < 6) {
      await new Promise(done => setTimeout(done, (why.retry_after ?? 5) * 1000 + 250));
      continue;
    }
    if (answer.status === 401) throw new Error('Discord does not accept the token: reset it in the Developer Portal and update the secret DISCORD_BOT_TOKEN.');
    throw new Error(`${method} ${path}: ${answer.status} ${why.message ?? ''} ${why.errors ? JSON.stringify(why.errors) : ''}`);
  }
}

// The server that belongs to whoever owns the bot. A stranger may add a public bot to another server: that one is ignored.
async function findServer() {
  const app = await discord('GET', '/applications/@me');
  const mine = [];
  for (const { id } of await discord('GET', '/users/@me/guilds')) {
    const guild = await discord('GET', `/guilds/${id}`);
    if (guild.owner_id === app.owner?.id) mine.push(guild);
  }
  if (mine.length === 1) return mine[0];
  throw new Error(mine.length ? 'The bot is in more than one server of yours: remove it from the ones that are not Fendra.' : 'The bot is not in your server yet: open its invite link first.');
}

const plain = name => name.replaceAll('\uFE0F', '').toLowerCase();
const same = (channel, type, names) => channel.type === type && names.some(name => plain(name) === plain(channel.name));
const typeOf = wanted => (wanted.channels ? CATEGORY : wanted.voice ? VOICE : TEXT);
// By its name of today first, then by the names it had before.
const locate = (channels, wanted) => channels.find(c => same(c, typeOf(wanted), [wanted.name])) ?? channels.find(c => same(c, typeOf(wanted), wanted.was ?? []));
const listed = plan.categories.flatMap(category => category.channels);
const picture = name => `https://raw.githubusercontent.com/MrTrapatv/fendra/main/.github/discord/${name}`;

// Who can see a channel and write in it. The owner of the server always can.
function access({ access: kind, visibleTo, pinners }, { guild, me, roles }) {
  const quiet = String(bits(['SEND_MESSAGES', 'CREATE_PUBLIC_THREADS', 'CREATE_PRIVATE_THREADS', 'SEND_MESSAGES_IN_THREADS']));
  const view = String(bits(['VIEW_CHANNEL']));
  const role = (id, change) => ({ id: roles[id].id, type: ROLE, ...change });
  const bot = { id: me.id, type: MEMBER, allow: String(bits(['VIEW_CHANNEL', 'SEND_MESSAGES'])) };
  if (visibleTo) return [bot, { id: guild.id, type: ROLE, deny: view }, ...visibleTo.map(id => role(id, { allow: view }))];
  if (kind === 'read') return [bot, { id: guild.id, type: ROLE, deny: quiet }, role('admin', { allow: String(bits(['SEND_MESSAGES'])) })];
  return (pinners ?? []).map(id => role(id, { allow: String(bits(['PIN_MESSAGES'])) }));
}

// What a reader sees of a message, to tell whether it has to be corrected.
const face = embeds => JSON.stringify(embeds.map(e => [e.title, e.description, e.image?.url, e.color, (e.fields ?? []).map(f => [f.name, f.value])]));

// Sends the bot's message, or corrects the one it already sent, which has the same title.
async function post(channel, me, message) {
  const title = message.embeds.find(e => e.title).title;
  const recent = await discord('GET', `/channels/${channel.id}/messages?limit=100`);
  const old = recent.find(m => m.author.id === me.id && m.embeds.some(e => e.title === title));
  const full = { ...message, allowed_mentions: { parse: [] } };
  if (!old) return await discord('POST', `/channels/${channel.id}/messages`, full), 'sent';
  if (face(old.embeds) === face(message.embeds)) return 'already there';
  await discord('PATCH', `/channels/${channel.id}/messages/${old.id}`, full);
  return 'corrected';
}

const buttons = links => (links ? [{ type: 1, components: Object.entries(links).map(([label, url]) => ({ type: 2, style: 5, label, url })) }] : []);

// For what the server can do without: a refusal must not stop the rest.
async function attempt(otherwise, change) {
  try {
    await change();
  } catch (error) {
    say(`${otherwise} (${error.message.trim()})`);
  }
}

// Brings the server to what server.json says. What server.json does not name is left alone.
async function setup() {
  const guild = await findServer();
  let me = await discord('GET', '/users/@me');
  const file = (name, type) => `data:image/${type};base64,${readFileSync(here(name)).toString('base64')}`;
  if (!me.avatar) me = await discord('PATCH', '/users/@me', { avatar: file('avatar.png', 'png') });

  const all = await discord('GET', `/guilds/${guild.id}/roles`);
  const roles = {};
  for (const { id, permissions, color, name, hoist } of plan.roles) {
    const settings = { name, hoist, colors: { primary_color: color }, permissions: String(bits(permissions)) };
    const found = all.find(r => r.name === name);
    roles[id] = found ? await discord('PATCH', `/guilds/${guild.id}/roles/${found.id}`, settings) : await discord('POST', `/guilds/${guild.id}/roles`, settings);
    say(`Role ${found ? 'updated' : 'created'}: ${name}`);
  }
  // Discord lets the bot arrange only what is below its own role, and only the owner can move that one up.
  await attempt('Drag the Fendra role to the top in Server Settings > Roles, then run this again: the roles could not be put in order.',
    () => discord('PATCH', `/guilds/${guild.id}/roles`, plan.roles.map(({ id }, i) => ({ id: roles[id].id, position: plan.roles.length - i }))));
  await attempt(`Give the role ${roles[plan.ownerRole].name} to the owner by hand: the bot could not.`,
    () => discord('PUT', `/guilds/${guild.id}/members/${guild.owner_id}/roles/${roles[plan.ownerRole].id}`));

  const channels = await discord('GET', `/guilds/${guild.id}/channels`);
  const fresh = !locate(channels, listed.find(c => c.id === 'staff'));
  const who = { guild, me, roles };
  const ids = {};
  const ensure = async (wanted, parent) => {
    const settings = {
      name: wanted.name, topic: wanted.topic, user_limit: wanted.limit, rate_limit_per_user: wanted.slow,
      parent_id: parent?.id, permission_overwrites: access(wanted, who),
    };
    const found = locate(channels, wanted);
    const made = found ? await discord('PATCH', `/channels/${found.id}`, settings) : await discord('POST', `/guilds/${guild.id}/channels`, { ...settings, type: typeOf(wanted) });
    if (found) channels.splice(channels.indexOf(found), 1);
    if (wanted.id) ids[wanted.id] = made.id;
    say(`${wanted.channels ? 'Category' : 'Channel'} ${found ? 'updated' : 'created'}: ${wanted.name}`);
    return made;
  };
  const order = [];
  for (const [position, category] of plan.categories.entries()) {
    const parent = await ensure(category);
    order.push({ id: parent.id, position });
    for (const channel of category.channels) order.push({ id: (await ensure(channel, parent)).id, position: listed.indexOf(channel) });
  }
  await discord('PATCH', `/guilds/${guild.id}/channels`, order);

  // Only the first time, so later choices are respected: notifications for mentions only, verified email to write, media filter for everyone.
  if (fresh) {
    await discord('PATCH', `/guilds/${guild.id}`, {
      icon: guild.icon ? undefined : file('avatar.png', 'png'), default_message_notifications: 1, verification_level: 1, explicit_content_filter: 2, system_channel_id: ids.general,
    });
    say('Icon and safety settings applied.');
  }
  const everyone = all.find(r => r.id === guild.id);
  const loud = bits(['MENTION_EVERYONE']);
  if (BigInt(everyone.permissions) & loud) {
    await discord('PATCH', `/guilds/${guild.id}/roles/${guild.id}`, { permissions: String(BigInt(everyone.permissions) & ~loud) });
    say('Members can no longer mention @everyone.');
  }

  for (const { channel, embeds, links } of plan.messages) {
    const filled = embeds.map(({ title, description, image }) => ({
      title, color: CYAN, image: image && { url: picture(image) },
      description: description?.replace(/\{(\w+)\}/g, (_, id) => `<#${ids[id]}>`),
    }));
    say(`Message in ${channel}: ${await post({ id: ids[channel] }, me, { embeds: filled, components: buttons(links) })}.`);
  }
  // No invite here: this log is public.
  say('The server is ready.');
}

// Which version to announce: the same choice as the site. "next" is out, but the oldest games cannot download it by themselves.
function release() {
  const all = JSON.parse(readFileSync(here('../../version.json'), 'utf8'));
  const order = v => [0, 1, 2, 3].reduce((n, i) => n * 1000 + Number(String(v).split(/[._]/)[i] || 0), 0);
  const now = all.next && order(all.next.version) > order(all.version) ? all.next : all;
  const file = now.files?.Windows;
  const path = /^v?[\w.-]+\/[\w.-]+\.zip$/.test(file?.release ?? '') ? `${GAME}/releases/download/${file.release}` : `${GAME}/raw/main/download/Fendra_Windows.zip`;
  return { version: now.version, notes: now.notes ?? {}, coming: all.coming, size: file?.size, path };
}

async function announce() {
  const guild = await findServer();
  const me = await discord('GET', '/users/@me');
  const channel = locate(await discord('GET', `/guilds/${guild.id}/channels`), listed.find(c => c.id === 'updates'));
  if (!channel) throw new Error('There is no updates channel: run the setup first.');

  const { version, notes, coming, size, path } = release();
  // One line for each sentence of the notes.
  const list = text => text.split(/(?<=[.!?])\s+(?=\p{Lu})/u).map(line => `- ${line}`).join('\n');
  const at = Date.parse(coming?.at) / 1000;
  const fields = [
    notes.en && { name: 'What\'s new', value: list(notes.en) },
    notes.it && { name: 'Novità', value: list(notes.it) },
    at > Date.now() / 1000 && { name: `Fendra ${coming.version}`, value: `<t:${at}:D> · <t:${at}:R>` },
  ].filter(Boolean);
  const result = await post(channel, me, {
    embeds: [{
      title: `Fendra ${version}`, url: NEWS, color: CYAN, fields, image: { url: picture('updates.jpg') },
      description: 'A new version is out. Already have Fendra? Update it from the main menu.\nÈ uscita una nuova versione. Hai già Fendra? Aggiornala dal menu principale.',
    }],
    components: buttons({ [size ? `Download · ${Math.round(size / 1048576)} MB` : 'Download']: path, 'All the news · Tutte le novità': NEWS }),
  });
  say(`Fendra ${version}: ${result}.`);
}

const jobs = process.argv.slice(2).map(name => ({ setup, announce })[name]);
if (!jobs.length || jobs.includes(undefined)) {
  console.error('Usage: node bot.mjs [setup] [announce]');
  process.exitCode = 2;
} else if (!TOKEN) {
  say('The bot is off: the secret DISCORD_BOT_TOKEN is missing.');
  // A new version must not look broken just because the bot is not in use yet.
  if (jobs.includes(setup)) process.exitCode = 1;
} else {
  try {
    for (const job of jobs) await job();
  } catch (error) {
    say(`It did not work. ${error.message}`);
    process.exitCode = 1;
  }
}
