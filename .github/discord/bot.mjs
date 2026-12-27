// The Fendra bot for Discord. It runs on GitHub Actions, only when there is something to do:
//   node bot.mjs setup      creates the missing roles and channels of server.json, and the welcome message
//   node bot.mjs announce   announces the version in version.json, once
//   node bot.mjs setup announce   does both
// All of it can be repeated safely: nothing is ever deleted, and what already exists keeps its settings.
import { appendFileSync, readFileSync } from 'node:fs';

const API = process.env.DISCORD_API || 'https://discord.com/api/v10';
const TOKEN = process.env.DISCORD_BOT_TOKEN?.trim();
const GAME = 'https://github.com/MrTrapatv/fendra';
const PURPLE = 0xb03a8c;
const TEXT = 0, VOICE = 2, CATEGORY = 4, MEMBER = 1, ROLE = 0;

const BITS = {
  CREATE_INSTANT_INVITE: 0, KICK_MEMBERS: 1, BAN_MEMBERS: 2, MANAGE_CHANNELS: 4, MANAGE_GUILD: 5, VIEW_AUDIT_LOG: 7,
  VIEW_CHANNEL: 10, SEND_MESSAGES: 11, MANAGE_MESSAGES: 13, EMBED_LINKS: 14, READ_MESSAGE_HISTORY: 16, MENTION_EVERYONE: 17,
  CONNECT: 20, MANAGE_NICKNAMES: 27, MANAGE_ROLES: 28, MANAGE_THREADS: 34, CREATE_PUBLIC_THREADS: 35, CREATE_PRIVATE_THREADS: 36,
  SEND_MESSAGES_IN_THREADS: 38, MODERATE_MEMBERS: 40, PIN_MESSAGES: 51,
};
const bits = names => names.reduce((sum, name) => sum | (1n << BigInt(BITS[name])), 0n);

const here = name => new URL(name, import.meta.url);
const plan = JSON.parse(readFileSync(here('server.json'), 'utf8'));

class Refused extends Error {}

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
    const Kind = answer.status === 403 ? Refused : Error;
    throw new Kind(`${method} ${path}: ${answer.status} ${why.message ?? ''} ${why.errors ? JSON.stringify(why.errors) : ''}`);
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

const same = (channel, type, names) => channel.type === type && names.some(name => name.toLowerCase() === channel.name.toLowerCase());

function access(kind, { guild, me, moderator }) {
  const quiet = bits(['SEND_MESSAGES', 'CREATE_PUBLIC_THREADS', 'CREATE_PRIVATE_THREADS', 'SEND_MESSAGES_IN_THREADS']);
  const view = bits(['VIEW_CHANNEL']);
  const bot = { id: me.id, type: MEMBER, allow: String(view | bits(['SEND_MESSAGES'])) };
  if (kind === 'read') return [bot, { id: guild.id, type: ROLE, deny: String(quiet) }];
  if (kind === 'staff') return [bot, { id: moderator.id, type: ROLE, allow: String(view) }, { id: guild.id, type: ROLE, deny: String(view) }];
}

// Sends the bot's message, or corrects the one it already sent. `find` recognises it.
async function post(channel, me, find, message) {
  const recent = await discord('GET', `/channels/${channel.id}/messages?limit=100`);
  const old = recent.find(m => m.author.id === me.id && m.embeds[0] && find(m.embeds[0]));
  const full = { ...message, allowed_mentions: { parse: [] } };
  if (!old) return await discord('POST', `/channels/${channel.id}/messages`, full), 'sent';
  if (old.embeds[0].description === message.embeds[0].description) return 'already there';
  await discord('PATCH', `/channels/${channel.id}/messages/${old.id}`, full);
  return 'corrected';
}

const buttons = links => [{ type: 1, components: Object.entries(links).map(([label, url]) => ({ type: 2, style: 5, label, url })) }];

async function setup() {
  const guild = await findServer();
  let me = await discord('GET', '/users/@me');
  const picture = `data:image/png;base64,${readFileSync(here('avatar.png')).toString('base64')}`;
  if (!me.avatar) me = await discord('PATCH', '/users/@me', { avatar: picture });

  const roles = await discord('GET', `/guilds/${guild.id}/roles`);
  for (const { permissions, color, ...role } of plan.roles) {
    if (roles.some(r => r.name === role.name)) continue;
    roles.push(await discord('POST', `/guilds/${guild.id}/roles`, { ...role, colors: { primary_color: color }, permissions: String(bits(permissions)) }));
    say(`Role created: ${role.name}`);
  }
  const who = { guild, me, moderator: roles.find(r => r.name === 'Moderator') };

  const channels = await discord('GET', `/guilds/${guild.id}/channels`);
  const text = name => channels.find(c => same(c, TEXT, [name]));
  // The staff channel is the last one to be created: until it exists, the server is still being prepared.
  const fresh = !text('staff');
  const ensure = async (wanted, type, parent) => {
    const settings = { name: wanted.name, topic: wanted.topic, user_limit: wanted.limit, parent_id: parent?.id, permission_overwrites: access(wanted.access, who) };
    const found = channels.find(c => same(c, type, [wanted.name]));
    if (found && !fresh) return found;
    // A new server already has a few channels, made by Discord or by hand: they are arranged and used, not doubled.
    const first = found ?? channels.find(c => same(c, type, wanted.was ?? []));
    const made = first ? await discord('PATCH', `/channels/${first.id}`, settings) : await discord('POST', `/guilds/${guild.id}/channels`, { ...settings, type });
    if (first) channels.splice(channels.indexOf(first), 1);
    channels.push(made);
    say(`${type === CATEGORY ? 'Category' : 'Channel'} ${first ? 'arranged' : 'created'}: ${wanted.name}`);
    return made;
  };
  for (const category of plan.categories) {
    const parent = await ensure(category, CATEGORY);
    for (const channel of category.channels) await ensure(channel, channel.voice ? VOICE : TEXT, parent);
  }

  // Only the first time, so later choices are respected: notifications for mentions only, verified email to write, media filter for everyone.
  if (fresh) {
    await discord('PATCH', `/guilds/${guild.id}`, {
      icon: guild.icon ? undefined : picture, default_message_notifications: 1, verification_level: 1, explicit_content_filter: 2, system_channel_id: text(plan.greetIn).id,
    });
    say('Icon and safety settings applied.');
  }
  const everyone = roles.find(r => r.id === guild.id);
  const loud = bits(['MENTION_EVERYONE']);
  if (BigInt(everyone.permissions) & loud) {
    try {
      await discord('PATCH', `/guilds/${guild.id}/roles/${guild.id}`, { permissions: String(BigInt(everyone.permissions) & ~loud) });
      say('Members can no longer mention @everyone.');
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      say('To do by hand: Server Settings > Roles > @everyone, turn off "Mention @everyone, @here and All Roles".');
    }
  }

  const { title, description, links } = plan.welcome;
  const linked = description.replace(/\{([\w-]+)\}/g, (_, name) => `<#${text(name).id}>`);
  const result = await post(text(plan.welcomeIn), me, e => e.title === title, { embeds: [{ title, description: linked, color: PURPLE }], components: buttons(links) });
  say(`Welcome message: ${result}.`);

  const invite = await discord('POST', `/channels/${text(plan.welcomeIn).id}/invites`, { max_age: 0, max_uses: 0 });
  say(`The server is ready. Invite that never expires: https://discord.gg/${invite.code}`);
}

// Which version to announce: the same choice as the site. "next" is out, but the oldest games cannot download it by themselves.
function release() {
  const all = JSON.parse(readFileSync(here('../../version.json'), 'utf8'));
  const order = v => [0, 1, 2, 3].reduce((n, i) => n * 1000 + Number(String(v).split(/[._]/)[i] || 0), 0);
  const now = all.next && order(all.next.version) > order(all.version) ? all.next : all;
  const file = now.files?.Windows;
  const path = /^v?[\w.-]+\/[\w.-]+\.zip$/.test(file?.release ?? '') ? `${GAME}/releases/download/${file.release}` : `${GAME}/raw/main/download/Fendra_Windows.zip`;
  return { version: now.version, notes: now.notes ?? {}, size: file?.size, path };
}

async function announce() {
  const guild = await findServer();
  const me = await discord('GET', '/users/@me');
  const channel = (await discord('GET', `/guilds/${guild.id}/channels`)).find(c => same(c, TEXT, [plan.announceIn]));
  if (!channel) throw new Error(`There is no #${plan.announceIn} channel: run the setup first.`);

  const { version, notes, size, path } = release();
  const title = `Fendra ${version}`;
  const description = [
    notes.en,
    notes.it && `🇮🇹 ${notes.it}`,
    '-# Already have Fendra? The main menu offers the update. · Hai già Fendra? Il menu principale propone l\'aggiornamento.',
  ].filter(Boolean).join('\n\n');
  const result = await post(channel, me, e => e.title === title, {
    embeds: [{ title, url: 'https://fendra.it/news.html', description, color: PURPLE }],
    components: buttons({ [size ? `Windows · ${Math.round(size / 1048576)} MB` : 'Windows']: path, 'What\'s new · Novità': 'https://fendra.it/news.html' }),
  });
  say(`${title}: ${result}.`);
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
