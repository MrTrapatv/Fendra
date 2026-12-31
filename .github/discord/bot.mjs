// The Fendra bot for Discord. It runs on GitHub Actions, only when there is something to do:
//   node bot.mjs setup      applies what changed in server.json since the file PLAN_BEFORE, or all of it
//   node bot.mjs announce   announces the version in version.json, once
//   node bot.mjs videos     posts the new videos of the YouTube channel, once each
//   node bot.mjs maps       posts the community maps that became ranked, once each
//   node bot.mjs links      gives the role Linked to the players who linked Discord to their Fendra account, and takes it back
//   node bot.mjs notices    posts the notices for the private channels, which the game server keeps
// More than one can be given: if one does not work, the others go on.
// What server.json does not name is left alone, and so are the changes made by hand on Discord.
import { createHash, createHmac } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const API = process.env.DISCORD_API || 'https://discord.com/api/v10';
const TOKEN = process.env.DISCORD_BOT_TOKEN?.trim();
const GAME = 'https://github.com/MrTrapatv/fendra';
const NEWS = 'https://fendra.it/news.html';
const CYAN = 0x6fecff, PINK = 0xff6ab4;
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

function form(body, files) {
  const data = new FormData();
  data.set('payload_json', JSON.stringify(body));
  files.forEach(([name, blob], i) => data.set(`files[${i}]`, blob, name));
  return data;
}

// With `files`, a list of [name, blob], the message carries them as attachments.
async function discord(method, path, body, files) {
  for (let attempt = 1; ; attempt++) {
    const answer = await fetch(API + path, {
      method,
      headers: { Authorization: `Bot ${TOKEN}`, ...(!files && { 'Content-Type': 'application/json' }), 'User-Agent': `DiscordBot (${GAME}, 1.0)` },
      body: files ? form(body, files) : body && JSON.stringify(body),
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
// By its name of today first, then by the names it had before. One renamed by hand still has its topic.
const locate = (channels, wanted) => channels.find(c => same(c, typeOf(wanted), [wanted.name])) ?? channels.find(c => same(c, typeOf(wanted), wanted.was ?? []))
  ?? channels.find(c => wanted.topic && c.type === typeOf(wanted) && c.topic === wanted.topic);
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

// Gives an emoji to the channels whose name starts without one, also those made by hand. Only the name changes.
async function decorate(guild) {
  const view = bits(['VIEW_CHANNEL']);
  for (const channel of await discord('GET', `/guilds/${guild.id}/channels`)) {
    if (channel.type === CATEGORY || /^(\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3)/u.test(channel.name)) continue;
    const planned = listed.find(wanted => locate([channel], wanted));
    const guess = Object.entries(plan.emoji).find(([, words]) => new RegExp(words, 'i').test(channel.name));
    const emoji = planned?.name.split('・')[0] ?? guess?.[0] ?? (channel.type === VOICE ? '🎧' : '💬');
    const name = `${emoji}・${channel.name.replace(/^[\s・|│┃·-]+/u, '')}`;
    // This log is public: the name of a hidden channel stays out of it.
    const hidden = channel.permission_overwrites?.some(o => o.id === guild.id && BigInt(o.deny ?? 0) & view);
    const label = hidden ? 'a private channel' : name;
    await attempt(`No emoji for ${label}: the bot cannot rename it.`, async () => {
      await discord('PATCH', `/channels/${channel.id}`, { name });
      say(`Emoji added: ${label}`);
    });
  }
}

// The settings that are not the same in the plan of before. Without one, all of them.
const changed = (now, old) => Object.fromEntries(Object.entries(now).filter(([key, value]) => !old || JSON.stringify(value) !== JSON.stringify(old[key])));
// Whether the things that both plans have are in a different order.
const reordered = (now, old) => old && now.filter(x => old.includes(x)).join() !== old.filter(x => now.includes(x)).join();

// Brings to the server what changed in server.json since `before`, the same file as it was the last time.
// What did not change is not touched: a channel deleted or renamed by hand stays that way. Without `before`, everything is applied.
async function setup() {
  const file = process.env.PLAN_BEFORE;
  const before = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  if (JSON.stringify(before) === JSON.stringify(plan)) return;
  const guild = await findServer();
  let me = await discord('GET', '/users/@me');
  const image = `data:image/png;base64,${readFileSync(here('avatar.png')).toString('base64')}`;
  if (!before && !me.avatar) me = await discord('PATCH', '/users/@me', { avatar: image });

  const all = await discord('GET', `/guilds/${guild.id}/roles`);
  const roles = {};
  const roleSettings = r => ({ name: r.name, hoist: r.hoist, colors: { primary_color: r.color }, permissions: String(bits(r.permissions)) });
  for (const wanted of plan.roles) {
    const old = before?.roles.find(r => r.id === wanted.id);
    const found = all.find(r => r.name === wanted.name) ?? (old && all.find(r => r.name === old.name));
    if (found) roles[wanted.id] = found;
    const news = changed(roleSettings(wanted), old && roleSettings(old));
    if (!Object.keys(news).length || (old && !found)) continue;
    roles[wanted.id] = found ? await discord('PATCH', `/guilds/${guild.id}/roles/${found.id}`, news) : await discord('POST', `/guilds/${guild.id}/roles`, news);
    say(`Role ${found ? 'updated' : 'created'}: ${wanted.name}`);
  }
  if (!before || reordered(plan.roles.map(r => r.id), before.roles.map(r => r.id))) {
    const present = plan.roles.filter(r => roles[r.id]);
    // Discord lets the bot arrange only what is below its own role, and only the owner can move that one up.
    await attempt('Put the roles in order by hand in Server Settings > Roles, with Fendra at the top: the bot could not.',
      () => discord('PATCH', `/guilds/${guild.id}/roles`, present.map(({ id }, i) => ({ id: roles[id].id, position: present.length - i }))));
  }
  if (!before) {
    await attempt(`Give the role ${roles[plan.ownerRole].name} to the owner by hand: the bot could not.`,
      () => discord('PUT', `/guilds/${guild.id}/members/${guild.owner_id}/roles/${roles[plan.ownerRole].id}`));
  }

  const channels = await discord('GET', `/guilds/${guild.id}/channels`);
  const who = { guild, me, roles };
  const ids = {};
  const channelSettings = c => ({ name: c.name, topic: c.topic, user_limit: c.limit, rate_limit_per_user: c.slow, permission_overwrites: access(c, who) });
  const ensure = async (wanted, old, parent) => {
    const found = locate(channels, wanted) ?? (old && locate(channels, old));
    if (found && wanted.id) ids[wanted.id] = found.id;
    const news = changed(channelSettings(wanted), old && channelSettings(old));
    if (!Object.keys(news).length || (old && !found)) return found;
    if (!old && parent) news.parent_id = parent.id;
    const made = found ? await discord('PATCH', `/channels/${found.id}`, news) : await discord('POST', `/guilds/${guild.id}/channels`, { ...news, type: typeOf(wanted) });
    if (wanted.id) ids[wanted.id] = made.id;
    say(`${wanted.channels ? 'Category' : 'Channel'} ${found ? 'updated' : 'created'}: ${wanted.name}`);
    return made;
  };
  const listedBefore = before?.categories.flatMap(category => category.channels);
  const order = [];
  for (const [position, category] of plan.categories.entries()) {
    const parent = await ensure(category, before?.categories.find(c => c.name === category.name));
    if (parent) order.push({ id: parent.id, position });
    for (const channel of category.channels) {
      const made = await ensure(channel, listedBefore?.find(c => c.id === channel.id), parent);
      if (made) order.push({ id: made.id, position: listed.indexOf(channel) });
    }
  }
  if (!before || reordered(listed.map(c => c.id), listedBefore.map(c => c.id))) await discord('PATCH', `/guilds/${guild.id}/channels`, order);

  if (JSON.stringify(before?.emoji) !== JSON.stringify(plan.emoji)) await decorate(guild);

  // Channels made by hand that get another name, once.
  for (const [name, better] of Object.entries(changed(plan.renamed ?? {}, before?.renamed ?? {}))) {
    const old = channels.find(c => c.type !== CATEGORY && plain(c.name) === plain(name));
    if (!old) continue;
    await discord('PATCH', `/channels/${old.id}`, { name: better });
    say(`Channel renamed: ${better}`);
  }

  // A channel that is no longer wanted is deleted only if no person has written in it and Discord does not use it.
  for (const name of (plan.retired ?? []).filter(name => before && !before.retired?.includes(name))) {
    const old = channels.find(c => same(c, TEXT, [name]));
    if (!old) continue;
    const messages = await discord('GET', `/channels/${old.id}/messages?limit=100`);
    // Type 0 is a message, 19 a reply: the others are notices of Discord, such as who joined.
    const written = messages.length === 100 || messages.some(m => !m.author.bot && [0, 19].includes(m.type));
    const needed = [guild.system_channel_id, guild.rules_channel_id, guild.public_updates_channel_id].includes(old.id);
    if (!written && !needed) await discord('DELETE', `/channels/${old.id}`);
    say(`Channel ${written ? 'kept, because someone wrote in it' : needed ? 'kept, because Discord uses it' : 'deleted'}: ${name}`);
  }

  if (!before) {
    // Notifications for mentions only, verified email to write, media filter for everyone.
    await discord('PATCH', `/guilds/${guild.id}`, {
      icon: guild.icon ? undefined : image, default_message_notifications: 1, verification_level: 1, explicit_content_filter: 2, system_channel_id: ids.general,
    });
    const everyone = all.find(r => r.id === guild.id);
    await discord('PATCH', `/guilds/${guild.id}/roles/${guild.id}`, { permissions: String(BigInt(everyone.permissions) & ~bits(['MENTION_EVERYONE'])) });
    say('Icon and safety settings applied.');
  }

  for (const message of plan.messages) {
    const { channel, embeds, links, pin } = message;
    if (!ids[channel] || before?.messages.some(m => JSON.stringify(m) === JSON.stringify(message))) continue;
    const filled = embeds.map(({ title, description, image: name }) => ({
      title, color: CYAN, image: name && { url: picture(name) },
      // A line about a channel that is not there any more is left out.
      description: description?.split('\n').filter(line => [...line.matchAll(/\{(\w+)\}/g)].every(([, id]) => ids[id])).join('\n')
        .replace(/\{(\w+)\}/g, (_, id) => `<#${ids[id]}>`),
    }));
    say(`Message in ${channel}: ${await post({ id: ids[channel] }, me, { embeds: filled, components: buttons(links) })}.`);
    if (!pin) continue;
    const { title } = embeds.find(e => e.title);
    const sent = (await discord('GET', `/channels/${ids[channel]}/messages?limit=100`)).find(m => m.author.id === me.id && m.embeds.some(e => e.title === title));
    if (!sent || sent.pinned) continue;
    await attempt(`Pin the message in ${channel} by hand: the bot could not.`, async () => {
      await discord('PUT', `/channels/${ids[channel]}/messages/pins/${sent.id}`);
      say(`Message in ${channel}: pinned.`);
    });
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
    at > Date.now() / 1000 && { name: `Fendra ${coming.version}`, value: `<t:${at}:D> · <t:${at}:R>` },
  ].filter(Boolean);
  const result = await post(channel, me, {
    embeds: [{
      title: `Fendra ${version}`, url: NEWS, color: CYAN, fields, image: { url: picture('updates.jpg') },
      description: 'A new version is out. Already have Fendra? Update it from the main menu.',
    }],
    components: buttons({ [size ? `Download · ${Math.round(size / 1048576)} MB` : 'Download']: path, 'All the news': NEWS }),
  });
  say(`Fendra ${version}: ${result}.`);
}

// Reads an address that may refuse for a moment.
async function read(url, headers) {
  for (let attempt = 1; ; attempt++) {
    try {
      const answer = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
      if (!answer.ok) throw new Error(`${new URL(url).host} answered ${answer.status}`);
      return await answer.text();
    } catch (error) {
      if (attempt === 4) throw error;
      await new Promise(done => setTimeout(done, attempt * 5000));
    }
  }
}

// Posts what is new in a list, each thing once. `list` gives [{ link, message }], oldest first.
// The file FEED_SEEN remembers what was posted between one run and the next, so a post deleted by hand does not come back.
// A post whose text would be different today, as when the game counts FP in a new way, is corrected in place.
async function feed(name, channelId, list) {
  const file = process.env.FEED_SEEN;
  const memory = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const mine = memory[name] ??= { seen: [] };
  const remember = () => file && writeFileSync(file, JSON.stringify(memory));
  let all;
  try {
    all = await list();
  } catch (error) {
    // The next run is minutes away: it is a problem only when it lasts.
    mine.failing ??= Date.now();
    const long = Date.now() - mine.failing > 6 * 3600_000;
    if (long) mine.failing = Date.now();
    remember();
    if (long) throw new Error(`No answer about the ${name} for hours. ${error.message}`);
    return say(`No answer about the ${name}, trying again at the next run. ${error.message}`);
  }
  delete mine.failing;
  const shown = mine.shown ??= {};
  const look = ({ message }) => message.embeds && createHash('sha256').update(face(message.embeds)).digest('hex').slice(0, 16);
  const changes = all.filter(item => !mine.seen.includes(item.link) || shown[item.link] !== look(item));
  if (changes.length) {
    const guild = await findServer();
    const me = await discord('GET', '/users/@me');
    const channel = locate(await discord('GET', `/guilds/${guild.id}/channels`), listed.find(c => c.id === channelId));
    if (!channel) throw new Error(`There is no channel for the ${name}.`);
    const recent = await discord('GET', `/channels/${channel.id}/messages?limit=100`);
    for (const item of changes) {
      const { link, message } = item;
      const old = recent.find(m => m.author.id === me.id && (m.content?.includes(link) || m.embeds.some(e => e.url === link)));
      const full = { ...message, allowed_mentions: { parse: [] } };
      let result = 'Already there';
      if (old && message.embeds && face(old.embeds) !== face(message.embeds)) {
        await discord('PATCH', `/channels/${channel.id}/messages/${old.id}`, full);
        result = 'Corrected';
      } else if (!old && mine.seen.includes(link)) {
        result = 'No longer there';
      } else if (!old) {
        await discord('POST', `/channels/${channel.id}/messages`, full);
        result = 'Sent';
      }
      if (!mine.seen.includes(link)) mine.seen.push(link);
      shown[link] = look(item);
      remember();
      say(`${result}: ${link}`);
    }
  } else {
    say(`No new ${name}.`);
  }
  remember();
}

const videos = () => feed('videos', 'updates', async () => {
  const text = await read(`${process.env.YOUTUBE || 'https://www.youtube.com'}/feeds/videos.xml?channel_id=${plan.videos.youtube}`);
  return [...text.matchAll(/<yt:videoId>([\w-]{11})<\/yt:videoId>[^]*?<published>([^<]+)<\/published>/g)]
    .filter(([, , date]) => Date.parse(date) >= Date.parse(plan.videos.since)).reverse()
    .map(([, id]) => {
      const link = `https://www.youtube.com/watch?v=${id}`;
      // Discord turns the link into the player, with title and picture.
      return { link, message: { content: `**New video on YouTube**\n${link}` } };
    });
});

// What players wrote must stay plain text on Discord.
const safe = (text, length) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, length).replace(/([\\*_~`|<>[\]()#@:-])/g, '\\$1');

// The most Flow Points a difficulty gives: every cut perfect, no mods. The numbers in the plan are those of the game online now.
// A double or a stream counts as two cuts, and below 60 cuts a map is worth less.
function flowPoints({ stars, normal, double, stream }, id) {
  const cuts = normal + 2 * (double + stream);
  // In 0.15 the stars of the public list are on the old scale, FP count them on the one of 1.0. With the maps of 1.0, "rescale" goes to false.
  // "scaled" has the ids of the maps whose public stars are already on the new scale.
  const star = plan.flowPoints.rescale && !plan.flowPoints.scaled?.includes(id) ? stars / (1 + stars / 10) ** 0.7 : stars;
  return Math.round(plan.flowPoints.factor * star ** plan.flowPoints.power * Math.min(1, cuts / 60));
}

// The community maps that are ranked, whoever decided it: the admin, the moderators or the map of the month.
// It is the same public list that the site reads.
const maps = () => feed('ranked maps', 'ranked', async () => {
  const query = 'select=id,title,artist,creator,bpm,duration,charts&status=eq.ranked&order=published_at.asc';
  const text = await read(`${process.env.MAPS || plan.maps.service}/rest/v1/rated_maps?${query}`, { apikey: plan.maps.publicKey });
  return JSON.parse(text).map(map => {
    const link = `https://fendra.it/community.html#map-${map.id}`;
    const seconds = Math.round(map.duration);
    const charts = [...(map.charts ?? [])].sort((a, b) => a.stars - b.stars).slice(0, 10);
    return {
      link,
      message: {
        embeds: [{
          title: safe(map.title, 100) || 'Untitled', url: link, color: PINK, image: { url: picture('ranked.jpg') },
          description: [map.artist && `by **${safe(map.artist, 100)}**`, 'This map is now ranked: your results count for the leaderboard.'].filter(Boolean).join('\n\n'),
          fields: [
            { name: 'Mapper', value: safe(map.creator, 60) || '?', inline: true },
            { name: 'BPM', value: String(Math.round(map.bpm * 100) / 100), inline: true },
            { name: 'Length', value: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`, inline: true },
            charts.length && { name: 'Difficulties and max FP', value: charts.map(c => `${safe(c.name, 40) || '?'} · ★ ${Number(c.stars).toFixed(2)} · **${flowPoints(c, map.id)} FP**`).join('\n') },
          ].filter(Boolean),
        }],
        components: buttons({ 'Open the map': link }),
      },
    };
  });
});

const KEY = TOKEN && createHmac('sha256', TOKEN).update('fendra discord links').digest('hex');

// Asks the game server something that only the bot may know.
async function ask(name, body) {
  const answer = await fetch(`${process.env.LINKS || plan.maps.service}/rest/v1/rpc/${name}`, {
    method: 'POST', headers: { apikey: plan.maps.publicKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_key: KEY, ...body }), signal: AbortSignal.timeout(20_000),
  });
  const text = await answer.text();
  return { ok: answer.ok, status: answer.status, data: text ? JSON.parse(text) : null };
}

// Who linked Discord to a Fendra account has the role `links.role`. The game server keeps the list and says who is missing it.
// The bot shows a key made from its token, and the server knows only the fingerprint of that key. No name or ID is ever written here: these logs are public.
async function links() {
  const wait = why => say(`Links not checked, trying again at the next run. ${why}`);
  let list;
  try {
    list = await ask('discord_sync', {});
  } catch (error) {
    return wait(error.message);
  }
  if (list.data?.message === 'not_admin') return wait(`The game server does not know this bot yet. Fingerprint of its key: ${createHash('sha256').update(KEY).digest('hex')}`);
  if (!list.ok) return wait(`The game server answered ${list.status}.`);
  const { give, take } = list.data;
  if (!give.length && !take.length) return say('No new links.');

  const guild = await findServer();
  const role = (await discord('GET', `/guilds/${guild.id}/roles`)).find(r => r.name === plan.roles.find(wanted => wanted.id === plan.links.role).name);
  if (!role) throw new Error('The role for linked players is not on the server.');
  const done = { p_given: [], p_absent: [], p_taken: [] };
  let failed = 0;
  const change = async (method, id, yes, no) => {
    try {
      await discord(method, `/guilds/${guild.id}/members/${id}/roles/${role.id}`);
      yes.push(id);
    } catch (error) {
      if (/: 404 /.test(error.message)) no.push(id);
      else failed++;
    }
  };
  for (const id of give) await change('PUT', id, done.p_given, done.p_absent);
  for (const id of take) await change('DELETE', id, done.p_taken, done.p_taken);
  const saved = await ask('discord_done', done);
  say(`Linked role: ${done.p_given.length} given, ${done.p_taken.length} taken back, ${done.p_absent.length} not on the server.`);
  if (failed) throw new Error(`${failed} players could not be changed: check that the role of the bot is above ${role.name}.`);
  if (!saved.ok) throw new Error(`The game server did not save the links: ${saved.status}.`);
}

// Posts the notices for the private channels, which the game server keeps: this repository and these logs are public, so their text never comes here.
// Each notice is taken before it is posted: if something breaks in between it is not posted, rather than posted twice.
// A line like ![name](https://...) in a notice is a picture: the bot downloads it and attaches it. Its address may be private, so it is never written here.
const PICTURE = /^!\[([^\]]*)\]\((https:\/\/[^)\s]+)\)$/;
async function attachments(body) {
  const files = [];
  for (const line of body.split('\n')) {
    const [, name, url] = line.trim().match(PICTURE) ?? [];
    if (!url) continue;
    const answer = await fetch(url, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    const type = answer?.headers.get('content-type')?.split(';')[0];
    const kind = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[type];
    if (!answer?.ok || !kind) return null;
    files.push([`${name.replace(/[^\w-]+/g, '-') || 'picture'}.${kind}`, await answer.blob()]);
  }
  return files;
}

async function notices() {
  const wait = why => say(`Notices not checked, trying again at the next run. ${why}`);
  let list;
  try {
    list = await ask('discord_notices', {});
  } catch (error) {
    return wait(error.message);
  }
  if (!list.ok) return wait(`The game server answered ${list.status}.`);
  if (!list.data.length) return say('No new notices.');

  const guild = await findServer();
  const channels = await discord('GET', `/guilds/${guild.id}/channels`);
  const roles = await discord('GET', `/guilds/${guild.id}/roles`);
  let failed = 0;
  for (const { id, channel: place, ping, body } of list.data) {
    const wanted = listed.find(c => c.id === place);
    const group = plan.roles.find(known => known.id === ping);
    // One renamed by hand is found by the word in `like`, but only if a single one fits and, for a channel, only if not everyone sees it.
    const only = (all, { like } = {}) => {
      const fit = like ? all.filter(x => x.name.toLowerCase().includes(like)) : [];
      return fit.length === 1 ? fit[0] : undefined;
    };
    const hidden = c => c.type === TEXT && c.permission_overwrites?.some(o => o.id === guild.id && BigInt(o.deny ?? 0) & bits(['VIEW_CHANNEL']));
    const channel = wanted && (locate(channels, wanted) ?? only(channels.filter(hidden), wanted));
    const role = group && (roles.find(r => r.name === group.name) ?? only(roles.filter(r => !r.managed), group));
    if (!channel || (ping && !role)) {
      if (!channel) {
        const close = channels.filter(c => wanted?.like && c.name.toLowerCase().includes(wanted.like)).map(c => `type ${c.type}${hidden({ ...c, type: TEXT }) ? ', private' : ''}`);
        say(`A notice waits: no channel fits ${place}. With a similar name: ${close.join('; ') || 'none'}. Channels seen: ${channels.length}.`);
      }
      if (ping && !role) say(`A notice waits: there is no role for ${ping}.`);
      // It goes out at the first run that finds them: an error every 15 minutes would only fill the owner's mailbox.
      continue;
    }
    // Only the roles that the plan lets in, and the people the owner added one by one, may see a notice.
    const may = plan.roles.filter(known => wanted.visibleTo?.includes(known.id));
    const strangers = channel.permission_overwrites.filter(o => o.type === ROLE && o.id !== guild.id && BigInt(o.allow ?? 0) & bits(['VIEW_CHANNEL']))
      .map(o => roles.find(r => r.id === o.id)).filter(r => r && !r.managed && r !== role && !may.some(known => known.name === r.name));
    if (!hidden(channel) || strangers.length) {
      say(`A notice waits: ${hidden(channel) ? `${strangers.length} other roles` : 'everyone'} can see ${place}.`);
      continue;
    }
    const files = await attachments(body);
    if (!files) {
      say('A notice waits: a picture could not be downloaded.');
      continue;
    }
    const text = body.split('\n').filter(line => !PICTURE.test(line.trim())).join('\n').trim();
    if ((await ask('discord_notice_take', { p_id: id })).data !== true) continue;
    try {
      await discord('POST', `/channels/${channel.id}/messages`, {
        // Flag 4: no preview under the links.
        content: role ? `<@&${role.id}> ${text}` : text, flags: 4, allowed_mentions: { parse: [], roles: role ? [role.id] : [] },
      }, files.length ? files : undefined);
      say(`Notice sent${files.length ? `, with ${files.length} pictures` : ''}.`);
    } catch (error) {
      failed++;
      say(`A notice was not sent. ${error.message}`);
    }
  }
  if (failed) throw new Error(`${failed} notices could not be sent.`);
}

const jobs = process.argv.slice(2).map(name => ({ setup, announce, videos, maps, links, notices })[name]);
if (!jobs.length || jobs.includes(undefined)) {
  console.error('Usage: node bot.mjs [setup] [announce] [videos] [maps] [links] [notices]');
  process.exitCode = 2;
} else if (!TOKEN) {
  say('The bot is off: the secret DISCORD_BOT_TOKEN is missing.');
  // A new version must not look broken just because the bot is not in use yet.
  if (jobs.includes(setup)) process.exitCode = 1;
} else {
  for (const job of jobs) {
    try {
      await job();
    } catch (error) {
      say(`It did not work. ${error.message}`);
      process.exitCode = 1;
    }
  }
}
