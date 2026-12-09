// TK Private Concierge
// A separate Discord bot for Turkish Virtual private jet charters.
// The Roblox Hub posts every booking change to a channel through a webhook. This bot watches that
// channel, finds the guest's Discord account through Bloxlink, and sends them an elegant direct message.
//
// Webhook embed footer format (written by PrivateJetsService in Roblox):  buyer:<robloxUserId> · <flight> · <event>

import 'dotenv/config';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  Client, GatewayIntentBits, Partials, EmbedBuilder, ActivityType,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags,
} from 'discord.js';

const {
  DISCORD_TOKEN,
  BOOKINGS_CHANNEL_ID,      // bookings channel(s), comma-separated: one per Discord server
  GUILD_ID,                 // your Discord server(s), comma-separated, same order (used for the Bloxlink lookup)
  BLOXLINK_API_KEY,         // Bloxlink server API key(s), comma-separated, same order (one key works for all if you only have one)
  MIRROR = 'on',            // 'on': the Roblox webhook posts in one channel and the bot copies it to the others
  HUB_URL = 'https://www.roblox.com/games/131482441204113',
  CLUB_URL = 'https://www.roblox.com/game-pass/2071416857',
  BRAND_ICON = '',          // optional square logo (https)
  BRAND_IMAGE = '',         // optional wide image shown on confirmations (https)
  LOG_CHANNEL_ID = '',      // optional: staff channel for "couldn't DM" notices
  // Staff controls (Accept / Decline / ... buttons). Leave ROBLOX_API_KEY empty to turn them off.
  ROBLOX_API_KEY = '',      // Open Cloud key: DataStore write (TKPrivateJets_bot) + Messaging Service publish
  UNIVERSE_ID = '10774405106',
  STAFF_ROLE_ID = '',       // optional: only members with this Discord role see the buttons work
} = process.env;
const STAFF_CONTROLS = Boolean(ROBLOX_API_KEY);
const list = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);
const CHANNELS = list(BOOKINGS_CHANNEL_ID);
const GUILDS = list(GUILD_ID);
const BLOX_KEYS = list(BLOXLINK_API_KEY);
const LOG_CHANNELS = list(LOG_CHANNEL_ID);
const STAFF_ROLES = list(STAFF_ROLE_ID);
const bloxKey = (n) => BLOX_KEYS[n] ?? BLOX_KEYS[0];

if (!DISCORD_TOKEN || !BOOKINGS_CHANNEL_ID || !GUILD_ID || !BLOXLINK_API_KEY) {
  console.error('Missing settings. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

// ---------------------------------------------------------------- style
const GOLD = 0xD48E77;
const CHARCOAL = 0x1C1F26;
const ROSE = 0xB3261E;
const STONE = 0x8A8F98;
const AUTHOR = 'TURKISH VIRTUAL  ·  PRIVATE JET CHARTER';
const SIGN_OFF = 'TK Private Concierge  ·  At your service';

// What the guest receives for each event: title, opening line, colour.
const LETTERS = {
  pending: {
    title: 'Your request has been received',
    body: (f) => `Thank you, ${f.guest}. Your private flight **${f.flight}** has been passed to our Flight Managers. `
      + 'You will hear from us as soon as it has been reviewed. Nothing is charged until your flight is accepted.',
    color: GOLD,
  },
  accepted: {
    title: 'Your charter has been accepted',
    body: (f) => `We are delighted to host **${f.flight}**. To secure the aircraft, please complete your payment `
      + 'under **Private Jets → My charters** in the Turkish Virtual Hub.',
    color: GOLD,
    button: 'Complete payment in the Hub',
  },
  offered: {
    title: 'An alternative for your flight',
    body: (f) => `We were unable to host **${f.flight}** exactly as requested, so we have prepared an alternative for you. `
      + 'You can accept or decline it under **Private Jets → My charters** in the Hub.',
    color: GOLD,
    button: 'Review the alternative',
  },
  confirmed: {
    title: 'Your charter is confirmed',
    body: (f) => `Everything is in place for **${f.flight}**. Your aircraft is reserved and a crew will be assigned. `
      + 'We will remind you shortly before departure.',
    color: GOLD,
    image: true,
  },
  reminder: {
    title: 'Your flight departs shortly',
    body: (f) => `**${f.flight}** is about to depart. Please make your way to the server your Flight Manager shares, `
      + 'together with your guests. We look forward to welcoming you on board.',
    color: GOLD,
  },
  completed: {
    title: 'Thank you for flying privately with us',
    body: (f) => `We hope you enjoyed **${f.flight}**. Your Miles&Smiles Miles have been added to your account.`
      + (f.club ? '' : '\n\nAs a **Corporate Club** member, your next charter would be complimentary, '
        + 'with first choice of departure times.'),
    color: CHARCOAL,
    button: (f) => (f.club ? null : 'Discover the Corporate Club'),
    buttonUrl: CLUB_URL,
  },
  declined: {
    title: 'About your charter request',
    body: (f) => `We regret that we are unable to host **${f.flight}** on this occasion. `
      + 'You have not been charged. We would be glad to welcome you on another date.',
    color: ROSE,
    button: 'Request another date',
  },
  cancelled: {
    title: 'Your charter has been cancelled',
    body: (f) => `**${f.flight}** has been cancelled.`
      + (f.note && /credit/i.test(f.note) ? ' The amount paid is held as credit for a complimentary rebooking.' : ''),
    color: STONE,
  },
  expired: {
    title: 'Your request has expired',
    body: (f) => `The departure time for **${f.flight}** has passed. You are welcome to request a new date at any time.`,
    color: STONE,
    button: 'Request a new date',
  },
  payment: {
    title: 'Your payment is held as credit',
    body: () => 'We received a payment that no longer matched an open booking. It is safely held as credit '
      + 'and will be used automatically for your next charter.',
    color: GOLD,
  },
};

// ---------------------------------------------------------------- reading the webhook embed
const FOOTER = /^buyer:(\d+)\s*·\s*(\S+)\s*·\s*(\w+)(?:\s*·\s*#(\d+))?$/;

function parse(embed) {
  const m = FOOTER.exec(embed?.footer?.text ?? '');
  if (!m) return null;
  const field = (name) => embed.fields?.find((x) => x.name === name)?.value;
  const guest = field('Guest') ?? '';
  return {
    robloxId: m[1],
    flight: m[2],
    event: m[3],
    bookingId: m[4] ?? null,
    guest: guest.replace(/\s*✦.*$/, '').trim() || 'valued guest',
    club: guest.includes('Corporate Club'),
    aircraft: field('Aircraft'),
    route: field('Departure airport') ?? field('Route'),
    departure: field('Departure'),
    passengers: field('Passengers'),
    fare: field('Fare'),
    tax: field('Aircraft tax'),
    offered: field('Offered instead'),
    reason: field('Reason'),
    note: field('Note'),
  };
}

// ---------------------------------------------------------------- Bloxlink: Roblox user -> Discord user
// tries every server in GUILD_ID, so a guest linked in either server gets their DM
async function discordIdFor(robloxId) {
  for (const [n, guild] of GUILDS.entries()) {
    const url = `https://api.blox.link/v4/public/guilds/${guild}/roblox-to-discord/${robloxId}`;
    const res = await fetch(url, { headers: { Authorization: bloxKey(n) } }).catch(() => null);
    if (!res?.ok) continue;
    const data = await res.json().catch(() => ({}));
    if (data?.discordIDs?.[0]) return data.discordIDs[0];
  }
  return null;
}

// ---------------------------------------------------------------- the letter
function letterFor(f) {
  const L = LETTERS[f.event];
  if (!L) return null;
  const e = new EmbedBuilder()
    .setColor(L.color)
    .setAuthor({ name: AUTHOR, iconURL: BRAND_ICON || undefined })
    .setTitle(`✦  ${L.title}`)
    .setDescription(L.body(f))
    .setFooter({ text: SIGN_OFF, iconURL: BRAND_ICON || undefined })
    .setTimestamp();

  const details = [];
  if (f.aircraft) details.push({ name: 'Aircraft', value: f.aircraft, inline: true });
  if (f.passengers) details.push({ name: 'Passengers', value: f.passengers, inline: true });
  if (f.fare) details.push({ name: 'Fare', value: f.fare, inline: true });
  if (f.tax) details.push({ name: 'Aircraft tax', value: f.tax, inline: true });
  if (f.route) details.push({ name: 'From', value: f.route, inline: false });
  if (f.departure) details.push({ name: 'Departure', value: f.departure, inline: false });
  if (f.event === 'offered' && f.offered) details.push({ name: 'Our alternative', value: f.offered, inline: false });
  if (f.reason && (f.event === 'offered' || f.event === 'declined' || f.event === 'cancelled')) {
    details.push({ name: 'Note from your Flight Manager', value: f.reason, inline: false });
  }
  if (f.event !== 'payment') e.addFields(details);
  if (L.image && BRAND_IMAGE) e.setImage(BRAND_IMAGE);

  const buttons = [];
  const label = typeof L.button === 'function' ? L.button(f) : L.button;
  if (label) buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(label).setURL(L.buttonUrl || HUB_URL));
  const components = buttons.length ? [new ActionRowBuilder().addComponents(...buttons)] : [];
  return { embeds: [e], components };
}

// ---------------------------------------------------------------- don't send twice (survives restarts)
const SENT_FILE = './sent.json';
const sent = new Set(fs.existsSync(SENT_FILE) ? JSON.parse(fs.readFileSync(SENT_FILE, 'utf8')) : []);
function remember(id) {
  sent.add(id);
  const keep = [...sent].slice(-2000);
  fs.writeFileSync(SENT_FILE, JSON.stringify(keep));
}

// ---------------------------------------------------------------- staff controls (Discord -> game)
// The bot writes the staff action to DataStore TKPrivateJets_bot and pings the Hub servers on Messaging
// Service topic "TKPrivateJetsBot". A Hub server checks the staff member's group rank and runs the same
// code as the in-game Staff tab, then posts the update back to the channel through the webhook.
const AIRCRAFT = ['CL60', 'G650', 'A319', 'A320', 'A321', 'B738', 'A333', 'B789', 'A359', 'B77W'];
const BUTTONS_FOR = {
  pending: ['accept', 'offer', 'decline'],
  offered: ['offer', 'decline'],
  accepted: ['cancel'],
  confirmed: ['complete', 'cancel'],
};
const LABELS = { accept: 'Accept', offer: 'Propose alternative', decline: 'Decline', complete: 'Mark completed', cancel: 'Cancel charter' };
const STYLES = { accept: ButtonStyle.Success, offer: ButtonStyle.Secondary, decline: ButtonStyle.Danger, complete: ButtonStyle.Primary, cancel: ButtonStyle.Danger };

function controlsFor(event, bookingId) {
  const list = BUTTONS_FOR[event];
  if (!list || !bookingId) return [];
  return [new ActionRowBuilder().addComponents(list.map((a) => new ButtonBuilder()
    .setCustomId(`pj:${a}:${bookingId}`).setLabel(LABELS[a]).setStyle(STYLES[a])))];
}

async function robloxIdFor(discordId, guildId) {
  // the server the button was pressed in first, then the others
  const order = [...GUILDS.keys()].sort((a, b) => (GUILDS[b] === guildId) - (GUILDS[a] === guildId));
  for (const n of order) {
    const url = `https://api.blox.link/v4/public/guilds/${GUILDS[n]}/discord-to-roblox/${discordId}`;
    const res = await fetch(url, { headers: { Authorization: bloxKey(n) } }).catch(() => null);
    if (!res?.ok) continue;
    const data = await res.json().catch(() => ({}));
    if (data?.robloxID) return data.robloxID;
  }
  return null;
}

async function sendToGame(request) {
  const key = `b${Date.now()}${crypto.randomBytes(3).toString('hex')}`;
  const base = `https://apis.roblox.com/cloud/v2/universes/${UNIVERSE_ID}`;
  const headers = { 'x-api-key': ROBLOX_API_KEY, 'content-type': 'application/json' };
  const put = await fetch(`${base}/data-stores/TKPrivateJets_bot/entries?id=${key}`, {
    method: 'POST', headers, body: JSON.stringify({ value: { ...request, status: 'pending', t: Math.floor(Date.now() / 1000) } }),
  });
  if (!put.ok) throw new Error(`DataStore ${put.status}: ${(await put.text()).slice(0, 200)}`);
  // wake the Hub servers (if none is running, the next one to start picks the request up)
  await fetch(`${base}:publishMessage`, { method: 'POST', headers, body: JSON.stringify({ topic: 'TKPrivateJetsBot', message: key }) }).catch(() => {});
  return key;
}

function parseUtc(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec((text || '').trim());
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000;
  return Number.isFinite(t) ? t : null;
}

async function handleButton(i) {
  const [, action, bookingId] = i.customId.split(':');
  if (STAFF_ROLES.length && !STAFF_ROLES.some((r) => i.member?.roles?.cache?.has(r))) {
    return i.reply({ content: 'Only Flight Managers can do that.', flags: MessageFlags.Ephemeral });
  }
  if (action === 'offer' || action === 'decline' || action === 'cancel' || action === 'accept') {
    const modal = new ModalBuilder().setCustomId(`pjm:${action}:${bookingId}`).setTitle(LABELS[action]);
    const rows = [];
    if (action === 'offer') {
      rows.push(new TextInputBuilder().setCustomId('when').setLabel('New date and time in UTC (YYYY-MM-DD HH:MM)')
        .setPlaceholder('2026-12-20 18:00').setStyle(TextInputStyle.Short).setRequired(true));
      rows.push(new TextInputBuilder().setCustomId('aircraft').setLabel(`Aircraft (${AIRCRAFT.join(', ')})`)
        .setPlaceholder('G650').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(4));
    }
    if (action === 'offer' || action === 'accept') {
      rows.push(new TextInputBuilder().setCustomId('price').setLabel('Price in R$ (only if the aircraft has no fixed price)')
        .setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(6));
    }
    if (action !== 'accept') {
      rows.push(new TextInputBuilder().setCustomId('note').setLabel('Reason, shown to the guest')
        .setStyle(TextInputStyle.Paragraph).setRequired(action !== 'offer').setMaxLength(200));
    }
    modal.addComponents(rows.map((r) => new ActionRowBuilder().addComponents(r)));
    if (action === 'accept') {
      // accept without a form; if the game says a price is needed, staff use the button again with a price
      return submit(i, action, bookingId, {});
    }
    return i.showModal(modal);
  }
  return submit(i, action, bookingId, {});
}

async function submit(i, action, bookingId, opts) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const actorId = await robloxIdFor(i.user.id, i.guildId).catch(() => null);
  if (!actorId) return i.editReply('Your Discord account is not linked to Roblox through Bloxlink.');
  try {
    await sendToGame({ action, id: bookingId, actorId: Number(actorId), ...opts });
    return i.editReply('Sent to the game. This post updates as soon as a Hub server has processed it.');
  } catch (err) {
    console.error(err);
    return i.editReply('Could not reach Roblox right now. Please try again in a minute.');
  }
}

async function handleModal(i) {
  const [, action, bookingId] = i.customId.split(':');
  const get = (id) => { try { return i.fields.getTextInputValue(id); } catch { return ''; } };
  const opts = { note: get('note') };
  if (action === 'offer') {
    const at = parseUtc(get('when'));
    const aircraft = get('aircraft').trim().toUpperCase();
    if (!at) return i.reply({ content: 'Use the date format YYYY-MM-DD HH:MM (UTC), for example 2026-12-20 18:00.', flags: MessageFlags.Ephemeral });
    if (!AIRCRAFT.includes(aircraft)) return i.reply({ content: `Aircraft must be one of: ${AIRCRAFT.join(', ')}.`, flags: MessageFlags.Ephemeral });
    Object.assign(opts, { at, aircraft });
  }
  const price = parseInt(get('price'), 10);
  if (Number.isFinite(price) && price > 0) opts.price = price;
  return submit(i, action, bookingId, opts);
}

// one control message per booking, edited as the booking changes
const CONTROL_FILE = './controls.json';
const controls = fs.existsSync(CONTROL_FILE) ? JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf8')) : {};
async function updateControls(message, f) {
  if (!STAFF_CONTROLS || !f.bookingId) return;
  // only status changes move the buttons; reminders and notes leave them as they are
  if (!['pending', 'offered', 'accepted', 'confirmed', 'declined', 'cancelled', 'completed', 'expired'].includes(f.event)) return;
  const components = controlsFor(f.event, f.bookingId);
  const content = components.length
    ? `**${f.flight}** · Flight Manager actions`
    : `**${f.flight}** · ${f.event === 'completed' ? 'completed' : 'closed'}, no actions left`;
  const ch = message.channel;
  const slot = `${ch.id}:${f.bookingId}`;
  const prevId = controls[slot];
  const prev = prevId ? await ch.messages.fetch(prevId).catch(() => null) : null;
  if (prev && !components.length) { await prev.edit({ content, components: [] }).catch(() => {}); return; }
  if (prev) await prev.delete().catch(() => {});
  if (!components.length) return;
  const sent = await message.reply({ content, components, allowedMentions: { parse: [] } }).catch(() => null);
  if (sent) {
    controls[slot] = sent.id;
    fs.writeFileSync(CONTROL_FILE, JSON.stringify(controls));
  }
}

// ---------------------------------------------------------------- bot
const client = new Client({
  // MessageContent is needed to read the webhook's embeds (turn it on in the Developer Portal > Bot)
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  partials: [Partials.Channel],
});

async function staffLog(text) {
  for (const id of LOG_CHANNELS) {
    const ch = await client.channels.fetch(id).catch(() => null);
    if (ch?.isTextBased()) await ch.send({ content: text, allowedMentions: { parse: [] } }).catch(() => {});
  }
}

// copy the webhook post into the bookings channels of the other servers, with their own buttons
async function mirror(message) {
  if (MIRROR === 'off' || CHANNELS.length < 2) return;
  const embeds = message.embeds.map((e) => EmbedBuilder.from(e));
  if (!embeds.length) return;
  for (const id of CHANNELS) {
    if (id === message.channelId) continue;
    const ch = await client.channels.fetch(id).catch(() => null);
    if (!ch?.isTextBased()) { console.error(`Bookings channel ${id} not found (is the bot in that server?)`); continue; }
    const copy = await ch.send({ embeds, allowedMentions: { parse: [] } }).catch((err) => { console.error(err); return null; });
    if (!copy) continue;
    for (const embed of message.embeds) {
      const f = parse(embed);
      if (f) await updateControls(copy, f).catch((err) => console.error(err));
    }
  }
}

async function handle(message) {
  if (!CHANNELS.includes(message.channelId) || !message.webhookId) return;
  if (sent.has(message.id)) return;
  remember(message.id);
  await mirror(message).catch((err) => console.error(err));
  for (const embed of message.embeds) {
    const f = parse(embed);
    if (!f) continue;
    await updateControls(message, f).catch((err) => console.error(err));
    const letter = letterFor(f);
    if (!letter) continue;
    const discordId = await discordIdFor(f.robloxId).catch(() => null);
    if (!discordId) {
      await staffLog(`✦ ${f.flight}: no Discord account is linked for Roblox user ${f.robloxId}, so no DM was sent (${f.event}).`);
      continue;
    }
    try {
      const user = await client.users.fetch(discordId);
      await user.send(letter);
      console.log(`DM sent · ${f.flight} · ${f.event} · ${user.tag}`);
    } catch {
      await staffLog(`✦ ${f.flight}: <@${discordId}> has direct messages closed, so no DM was sent (${f.event}).`);
    }
  }
}

client.once('ready', async () => {
  console.log(`TK Private Concierge is online as ${client.user.tag}`);
  client.user.setPresence({ activities: [{ name: 'Private Jet Charter', type: ActivityType.Watching }], status: 'online' });
  // catch up on anything posted while the bot was offline
  for (const id of CHANNELS) {
    const ch = await client.channels.fetch(id).catch(() => null);
    if (!ch?.isTextBased()) { console.error(`Bookings channel ${id} not found (is the bot in that server?)`); continue; }
    const recent = await ch.messages.fetch({ limit: 50 }).catch(() => null);
    const cutoff = Date.now() - 6 * 3600 * 1000;
    for (const m of [...(recent?.values() ?? [])].reverse()) {
      if (m.createdTimestamp > cutoff) await handle(m);
    }
  }
});

client.on('messageCreate', (m) => { handle(m).catch((err) => console.error(err)); });
client.on('interactionCreate', (i) => {
  if (!STAFF_CONTROLS) return;
  if (i.isButton() && i.customId.startsWith('pj:')) handleButton(i).catch((err) => console.error(err));
  else if (i.isModalSubmit() && i.customId.startsWith('pjm:')) handleModal(i).catch((err) => console.error(err));
});

client.login(DISCORD_TOKEN);
