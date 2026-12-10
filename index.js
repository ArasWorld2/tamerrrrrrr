// TK Private Concierge
// A separate Discord bot for Turkish Airlines Executive private jet charters.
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
  SlashCommandBuilder, InteractionContextType, ApplicationIntegrationType,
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
  // Staff roles (comma-separated). Only members with one of these roles can use the staff buttons, their forms and
  // /charterstaff lookup. Defaults to the two Flight Manager roles; it is never open to everyone.
  STAFF_ROLE_ID = '1076560078146125974,1458594210084032554',
} = process.env;
const STAFF_CONTROLS = Boolean(ROBLOX_API_KEY);
const list = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);
const CHANNELS = list(BOOKINGS_CHANNEL_ID);
const GUILDS = list(GUILD_ID);
const BLOX_KEYS = list(BLOXLINK_API_KEY);
const LOG_CHANNELS = list(LOG_CHANNEL_ID);
const STAFF_ROLES = list(STAFF_ROLE_ID).length ? list(STAFF_ROLE_ID) : ['1076560078146125974', '1458594210084032554'];
// true only for a member of one of our servers who has a staff role (never in DMs, never for everyone)
function isStaff(i) {
  if (!i.inGuild() || !GUILDS.includes(i.guildId)) return false;
  const roles = i.member?.roles;
  const has = (r) => (roles?.cache ? roles.cache.has(r) : Array.isArray(roles) && roles.includes(r));
  return STAFF_ROLES.some(has);
}
const bloxKey = (n) => BLOX_KEYS[n] ?? BLOX_KEYS[0];

if (!DISCORD_TOKEN || !BOOKINGS_CHANNEL_ID || !GUILD_ID || !BLOXLINK_API_KEY) {
  console.error('Missing settings. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

// ---------------------------------------------------------------- style
const GOLD = 0xD4957E;
const CHARCOAL = 0x1C1F26;
const ROSE = 0xB3261E;
const GREEN = 0x2EAA62; // paid / confirmed
const STONE = 0x8A8F98;
const AUTHOR = 'TURKISH AIRLINES EXECUTIVE  ·  PRIVATE JET CHARTER';
const SIGN_OFF = 'TK Private Concierge  ·  At your service';

// What the guest receives for each event: title, opening line, colour.
const LETTERS = {
  pending: {
    title: 'Your request has been received',
    body: (f) => `Thank you, ${f.guest}. Your private flight **${f.flight}** has been passed to our Flight Managers.\n\n`
      + '**Nothing to do for now.** We will message you as soon as it has been reviewed. '
      + 'Nothing is charged until your flight is accepted; you then pay in the Hub to confirm it.',
    color: GOLD,
  },
  accepted: {
    title: 'Accepted: please complete your payment',
    body: (f) => `Good news, ${f.guest}: we are delighted to host **${f.flight}**.\n\n`
      + `**Your flight is not booked until you pay.** Open the Hub, go to **Private Jets → My charters** and pay `
      + (f.payBy ? `before <t:${f.payBy}:f> (<t:${f.payBy}:R>)` : `within ${PAY_WITHIN_HOURS} hours`)
      + ', or the request is released.',
    color: GOLD,
    button: 'Pay in the Hub',
  },
  offered: {
    title: 'Your answer is needed: an alternative for your flight',
    body: (f) => `We were unable to host **${f.flight}** exactly as requested, so we have prepared an alternative for you.\n\n`
      + '**Please accept or decline it** with the buttons below, with `/charter accept` / `/charter decline`, '
      + 'or under **Private Jets → My charters** in the Hub.',
    color: GOLD,
    button: 'Review the alternative',
  },
  confirmed: {
    title: 'Your charter is confirmed',
    body: (f) => `Everything is in place for **${f.flight}**. Your aircraft is reserved and a crew will be assigned. `
      + 'We will remind you shortly before departure.',
    color: GREEN,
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
      + '\n\n**How was your flight?** Rate it with the stars below; it takes a second and helps our crews.'
      + (f.club ? '' : f.upsell
        ? `\n\nYou have now flown **${f.upsell.flights} charters** with us${f.upsell.spent ? ` (${f.upsell.spent.toLocaleString('en-US')} R$ in total)` : ''}. `
          + 'As a **Corporate Club** member they would all have been included, with first choice of departure times.'
        : '\n\nAs a **Corporate Club** member, your next charter would be complimentary, with first choice of departure times.'),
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
    guest: guest.replace(/\s*[✦·].*$/, '').trim() || 'valued guest',
    club: guest.includes('Corporate Club'),
    aircraft: field('Aircraft'),
    route: field('Departure airport') ?? field('Route'),
    departure: field('Departure'),
    // the game writes Discord timestamps (<t:1234567890:F>); keep the raw time for reminders
    at: Number(/<t:(\d+)/.exec(field('Departure') ?? '')?.[1]) || null,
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
const PAY_WITHIN_HOURS = Number(process.env.PAY_WITHIN_HOURS || 24); // same as C.PayWithinHours in the Hub
// Requested → Accepted → Paid → Flown, so the guest always sees where they are
const STEPS = ['Requested', 'Accepted', 'Paid', 'Flown'];
const STEP_OF = { pending: 0, offered: 0, accepted: 1, confirmed: 2, reminder: 2, completed: 3 };
function progressLine(event) {
  const at = STEP_OF[event];
  if (at === undefined) return '';
  return '`' + STEPS.map((s, n) => `${n <= at ? '●' : '○'} ${s}`).join('  ─  ') + '`';
}

function letterFor(f) {
  const L = LETTERS[f.event];
  if (!L) return null;
  const e = new EmbedBuilder()
    .setColor(L.color)
    .setAuthor({ name: AUTHOR, iconURL: BRAND_ICON || undefined })
    .setTitle(L.title)
    .setDescription(L.body(f) + (progressLine(f.event) ? `\n\n${progressLine(f.event)}` : ''))
    .setFooter({ text: SIGN_OFF, iconURL: BRAND_ICON || undefined })
    .setTimestamp();

  const details = [];
  if (f.event === 'accepted') {
    details.push({ name: 'To pay', value: f.club ? 'Nothing, included with Corporate Club' : (f.fare || 'See the Hub'), inline: true });
    details.push({ name: 'Pay before', value: f.payBy ? `<t:${f.payBy}:f>` : `${PAY_WITHIN_HOURS} hours after acceptance`, inline: true });
  }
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
  // the guest can answer an alternative straight from the DM
  if (f.event === 'offered' && f.bookingId && STAFF_CONTROLS) {
    buttons.push(new ButtonBuilder().setCustomId(`pjg:accept:${f.bookingId}`).setLabel('Accept alternative').setStyle(ButtonStyle.Success));
    buttons.push(new ButtonBuilder().setCustomId(`pjg:decline:${f.bookingId}`).setLabel('Decline').setStyle(ButtonStyle.Danger));
  }
  const label = typeof L.button === 'function' ? L.button(f) : L.button;
  if (label) buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(label).setURL(L.buttonUrl || HUB_URL));
  const components = buttons.length ? [new ActionRowBuilder().addComponents(...buttons)] : [];
  if (f.event === 'completed' && f.bookingId) {
    components.unshift(new ActionRowBuilder().addComponents([1, 2, 3, 4, 5].map((n) => new ButtonBuilder()
      .setCustomId(`pjr:${n}:${f.bookingId}`).setLabel('★'.repeat(n)).setStyle(n >= 4 ? ButtonStyle.Success : ButtonStyle.Secondary))));
  }
  const embeds = [e];
  if (f.event === 'confirmed') embeds.push(receiptFor(f));
  return { embeds, components };
}

// ---------------------------------------------------------------- charters the bot has seen (for /charter)
// Every webhook post updates this list, so /charter status works without asking the game.
const CHARTER_FILE = './charters.json';
const charters = fs.existsSync(CHARTER_FILE) ? JSON.parse(fs.readFileSync(CHARTER_FILE, 'utf8')) : {};
const STATUS_EVENTS = ['pending', 'offered', 'accepted', 'confirmed', 'declined', 'cancelled', 'completed', 'expired'];
function rememberCharter(f) {
  if (!f.bookingId) return;
  const c = charters[f.bookingId] ?? { id: f.bookingId };
  Object.assign(c, {
    flight: f.flight, robloxId: f.robloxId,
    aircraft: f.aircraft ?? c.aircraft, route: f.route ?? c.route, departure: f.departure ?? c.departure,
    at: f.at ?? c.at,
    passengers: f.passengers ?? c.passengers, fare: f.fare ?? c.fare, offered: f.offered ?? c.offered,
    guest: f.guest && f.guest !== 'valued guest' ? f.guest : c.guest,
    updated: Date.now(),
  });
  const t = f.postedAt ?? Math.floor(Date.now() / 1000);
  c.created ??= t;
  c.history = [...(c.history ?? []), { event: f.event, t, reason: f.reason || undefined }].slice(-30);
  if (f.fare) { const n = parseInt(String(f.fare).replace(/[^0-9]/g, ''), 10); if (Number.isFinite(n)) c.fareR = n; }
  if (f.event === 'pending' && c.status !== 'pending') { c.pendingSince = t; c.alert1 = false; c.alert2 = false; }
  if (f.event === 'confirmed') c.paidAt ??= t;
  if (f.event === 'completed') c.completedAt ??= t;
  if (f.event === 'cancelled' || f.event === 'declined' || f.event === 'expired') c.closedAt ??= t;
  if (STATUS_EVENTS.includes(f.event)) c.status = f.event;
  if (f.event === 'reminder') c.gameReminder = true;
  if (f.event === 'accepted' && f.payBy) { c.payBy = f.payBy; c.payNag = false; c.payLast = false; }
  if (f.club !== undefined) c.club = f.club;
  // a new departure time (an accepted alternative) needs fresh reminders
  if (f.at && f.at !== c.remindedFor) { c.remindedFor = f.at; c.r24 = false; c.r1 = false; }
  charters[f.bookingId] = c;
  // keep the file small: drop closed charters older than 75 days (long enough for the monthly report)
  const old = Date.now() - 75 * 86400 * 1000;
  for (const [id, x] of Object.entries(charters)) {
    if (['declined', 'cancelled', 'completed', 'expired'].includes(x.status) && x.updated < old) delete charters[id];
  }
  saveCharters();
  scheduleBoard();
}
function saveCharters() { fs.writeFileSync(CHARTER_FILE, JSON.stringify(charters)); }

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
  if (!put.ok) {
    const body = (await put.text()).slice(0, 300);
    const hint = put.status === 401 ? ' (ROBLOX_API_KEY is wrong, expired or deleted)'
      : put.status === 403 ? ` (the API key isn't allowed to write data stores in universe ${UNIVERSE_ID}: check UNIVERSE_ID is 10774405106 and the key has universe-datastores create + update + read for Turkish Virtual Hub)`
        : '';
    throw new Error(`Roblox DataStore write failed ${put.status}: ${body}${hint}`);
  }
  // wake the Hub servers (if none is running, the next one to start picks the request up)
  await fetch(`${base}:publishMessage`, { method: 'POST', headers, body: JSON.stringify({ topic: 'TKPrivateJetsBot', message: key }) }).catch(() => {});
  return key;
}

// waits for a Hub server to process a request and returns { ok, msg } (or null if no server picked it up in time).
// Needs the Open Cloud key to also have DataStore "Read entry" on TKPrivateJets_bot; without it this returns null.
async function waitForGame(key, seconds = 30) {
  const url = `https://apis.roblox.com/cloud/v2/universes/${UNIVERSE_ID}/data-stores/TKPrivateJets_bot/entries/${key}`;
  for (let n = 0; n < seconds / 3; n += 1) {
    await new Promise((r) => setTimeout(r, 3000));
    const res = await fetch(url, { headers: { 'x-api-key': ROBLOX_API_KEY } }).catch(() => null);
    if (!res?.ok) { if (res && (res.status === 401 || res.status === 403)) return null; continue; }
    const v = (await res.json().catch(() => ({})))?.value;
    if (v?.status === 'done') return { ok: v.ok === true, msg: v.msg || '' };
  }
  return null;
}

function parseUtc(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec((text || '').trim());
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000;
  return Number.isFinite(t) ? t : null;
}

async function handleButton(i) {
  const [, action, bookingId] = i.customId.split(':');
  if (!isStaff(i)) {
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
  if (!isStaff(i)) {
    return i.reply({ content: 'Only Flight Managers can do that.', flags: MessageFlags.Ephemeral });
  }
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



// ---------------------------------------------------------------- receipt (sent with the "confirmed" letter)
function receiptFor(f) {
  const lines = [
    `Flight  ·  **${f.flight}**`,
    f.aircraft && `Aircraft  ·  ${f.aircraft}`,
    f.route && `From  ·  ${f.route}`,
    f.departure && `Departure  ·  ${f.departure}`,
    f.passengers && `Passengers  ·  ${f.passengers}`,
  ].filter(Boolean);
  const paid = [
    f.fare && `Fare  ·  ${f.fare}`,
    f.tax && `Aircraft tax  ·  ${f.tax}`,
    f.club ? 'Corporate Club  ·  included in your membership' : null,
  ].filter(Boolean);
  const e = new EmbedBuilder().setColor(GREEN)
    .setAuthor({ name: AUTHOR, iconURL: BRAND_ICON || undefined })
    .setTitle('Receipt')
    .setDescription(lines.join('\n'))
    .setFooter({ text: `Booking #${f.bookingId ?? '-'}  ·  ${SIGN_OFF}`, iconURL: BRAND_ICON || undefined })
    .setTimestamp();
  if (paid.length) e.addFields({ name: 'Payment', value: paid.join('\n') });
  e.addFields({ name: 'Miles&Smiles', value: `${MILES.buyer.toLocaleString('en-US')} Miles after the flight`
    + (f.club ? `, plus ${MILES.clubStatus.toLocaleString('en-US')} Status Miles` : '')
    + `. Each guest earns ${MILES.guest.toLocaleString('en-US')} Miles.` });
  return e;
}

// ---------------------------------------------------------------- reminders (24 hours and 1 hour before departure)
async function dmGuest(robloxId, payload, what) {
  const discordId = await discordIdFor(robloxId).catch(() => null);
  if (!discordId) return false;
  try { await (await client.users.fetch(discordId)).send(payload); console.log(`DM sent · ${what}`); return true; } catch { return false; }
}
function reminderLetter(c, hours) {
  const e = new EmbedBuilder().setColor(GOLD)
    .setAuthor({ name: AUTHOR, iconURL: BRAND_ICON || undefined })
    .setTitle(hours >= 24 ? 'Your flight is tomorrow' : 'Your flight departs within the hour')
    .setDescription(hours >= 24
      ? `A reminder that **${c.flight}** departs <t:${c.at}:R>. Please make sure your guests know the time, and keep an eye on your messages for the server details.`
      : `**${c.flight}** departs <t:${c.at}:R>. Please join the Hub with your guests, and your Flight Manager will bring you to your aircraft.`)
    .setFooter({ text: SIGN_OFF, iconURL: BRAND_ICON || undefined })
    .setTimestamp();
  const fields = [];
  if (c.aircraft) fields.push({ name: 'Aircraft', value: c.aircraft, inline: true });
  if (c.passengers) fields.push({ name: 'Passengers', value: c.passengers, inline: true });
  if (c.route) fields.push({ name: 'From', value: c.route, inline: false });
  fields.push({ name: 'Departure', value: `<t:${c.at}:F>`, inline: false });
  e.addFields(fields);
  const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Open the Hub').setURL(HUB_URL));
  return { embeds: [e], components: [row] };
}
async function checkReminders() {
  const now = Math.floor(Date.now() / 1000);
  let changed = false;
  for (const c of Object.values(charters)) {
    if (c.status !== 'confirmed' || !c.at || c.at < now) continue;
    const left = c.at - now;
    if (!c.r24 && left <= 24 * 3600 && left > 2 * 3600) {
      c.r24 = true; changed = true;
      await dmGuest(c.robloxId, reminderLetter(c, 24), `${c.flight} · 24h reminder`);
    }
    // the game sends its own reminder shortly before departure; skip ours if that one already came
    if (!c.r1 && left <= 3600 && !c.gameReminder) {
      c.r1 = true; changed = true;
      await dmGuest(c.robloxId, reminderLetter(c, 1), `${c.flight} · 1h reminder`);
    }
  }
  if (changed) fs.writeFileSync(CHARTER_FILE, JSON.stringify(charters));
}

// ---------------------------------------------------------------- fleet, prices and booking rules
// Keep in step with ReplicatedStorage > PrivateJetsConfig in the Hub.
// base = charter price (includes `included` passengers) · tax = aircraft tax · extra = per extra passenger · cap = max passengers
const FLEET = [
  { id: 'CL60', name: 'Bombardier Challenger 650', kind: 'Private jet', base: 500, tax: 0, included: 6, extra: 10, cap: 10 },
  { id: 'G650', name: 'Gulfstream G650', kind: 'Private jet', base: 750, tax: 0, included: 6, extra: 10, cap: 15 },
  { id: 'A319', name: 'Airbus A319-100', kind: 'Turkish Government livery', base: 1000, tax: 0, included: 10, extra: 10, cap: 18 },
  { id: 'A320', name: 'Airbus A320-200', kind: 'Executive jet', base: 1000, tax: 0, included: 10, extra: 10, cap: 22 },
  { id: 'A321', name: 'Airbus A321neo', kind: 'Regular fleet', base: 1000, tax: 250, included: 20, extra: 10, cap: 40 },
  { id: 'B738', name: 'Boeing 737-800', kind: 'Regular fleet', base: 1000, tax: 250, included: 20, extra: 10, cap: 40 },
  { id: 'A333', name: 'Airbus A330-300', kind: 'Regular fleet', base: 1000, tax: 500, included: 30, extra: 25, cap: 60 },
  { id: 'B789', name: 'Boeing 787-9', kind: 'Regular fleet', base: 1000, tax: 500, included: 30, extra: 25, cap: 60 },
  { id: 'A359', name: 'Airbus A350-900', kind: 'Regular fleet', base: 1000, tax: 750, included: 30, extra: 25, cap: 60 },
  { id: 'B77W', name: 'Boeing 777-300ER', kind: 'Regular fleet', base: 1000, tax: 750, included: 40, extra: 25, cap: 80 },
];
// Departure airports (code = what the Hub uses). Keep in step with C.Airports in PrivateJetsConfig.
const AIRPORTS = list(process.env.CHARTER_AIRPORTS || 'IST:Istanbul Airport (IST),AYT:Antalya International (AYT INTL),AYTD:Antalya Domestic (AYT DOM),AMS:Amsterdam Airport Schiphol (AMS),TIA:Tirana Airport (TIA),KRK:Krakow Airport (KRK),ONQ:Zonguldak Airport (ONQ),HKG:Hong Kong International (HKG),KZN:Kazan International (KZN)')
  .map((x) => { const [code, ...name] = x.split(':'); return { code: code.trim(), name: (name.join(':') || code).trim() }; });
const RULES = {
  publicHours: 72, clubHours: 24, maxDays: 14,
  weekdayFrom: 16, weekendFrom: 11, until: 1, // Amsterdam time, departures on the hour
};
const MILES = { buyer: 250, guest: 250, clubStatus: 1000 };
const SEAT_NOTE = 'Regular fleet aircraft have a limited number of Business Class seats (around 28), subject to availability. '
  + 'Passengers above that are booked at your own risk.';
const rs = (n) => `${n.toLocaleString('en-US')} R$`;
const priceFor = (a, pax) => a.base + a.tax + Math.max(0, pax - a.included) * a.extra;

// Amsterdam time <-> UTC (CET / CEST, summer time from the last Sunday of March to the last Sunday of October, 01:00 UTC)
function lastSundayUtc(y, m) { const d = new Date(Date.UTC(y, m + 1, 0)); d.setUTCDate(d.getUTCDate() - d.getUTCDay()); return d; }
function amsOffset(t) {
  const y = new Date(t * 1000).getUTCFullYear();
  const s = lastSundayUtc(y, 2).getTime() / 1000 + 3600;
  const e = lastSundayUtc(y, 9).getTime() / 1000 + 3600;
  return t >= s && t < e ? 7200 : 3600;
}
function amsToUtc(y, mo, d, h) {
  const guess = Date.UTC(y, mo - 1, d, h, 0) / 1000 - 3600;
  return Date.UTC(y, mo - 1, d, h, 0) / 1000 - amsOffset(guess);
}
// Guests type the departure in their own time zone (picked from this list); the confirmation then shows it with a
// Discord timestamp, which every reader sees in their own local time. The opening hours themselves are kept in the
// Hub's schedule internally and are only ever shown as Discord timestamps.
const ZONES = [
  ['UTC', 'UTC / GMT'],
  ['Europe/Istanbul', 'Turkey (Istanbul, Ankara)'],
  ['Europe/London', 'UK, Ireland, Portugal (London)'],
  ['Europe/Berlin', 'Central Europe (Berlin, Paris, Rome, Madrid)'],
  ['Europe/Athens', 'Eastern Europe (Athens, Bucharest, Kyiv)'],
  ['Africa/Cairo', 'Egypt (Cairo)'],
  ['Africa/Johannesburg', 'South Africa (Johannesburg)'],
  ['Europe/Moscow', 'Moscow, Kazan'],
  ['Asia/Dubai', 'Gulf (Dubai, Abu Dhabi)'],
  ['Asia/Karachi', 'Pakistan (Karachi)'],
  ['Asia/Kolkata', 'India (Delhi, Mumbai)'],
  ['Asia/Bangkok', 'Bangkok, Jakarta, Hanoi'],
  ['Asia/Hong_Kong', 'Hong Kong, China, Singapore, Philippines'],
  ['Asia/Tokyo', 'Japan, Korea'],
  ['Australia/Perth', 'Australia West (Perth)'],
  ['Australia/Sydney', 'Australia East (Sydney, Melbourne)'],
  ['Pacific/Auckland', 'New Zealand'],
  ['America/Sao_Paulo', 'Brazil (Sao Paulo)'],
  ['America/Argentina/Buenos_Aires', 'Argentina (Buenos Aires)'],
  ['America/Halifax', 'Canada Atlantic (Halifax)'],
  ['America/New_York', 'US & Canada Eastern (New York, Toronto)'],
  ['America/Chicago', 'US & Canada Central (Chicago), Mexico City'],
  ['America/Denver', 'US & Canada Mountain (Denver)'],
  ['America/Los_Angeles', 'US & Canada Pacific (Los Angeles, Vancouver)'],
  ['Pacific/Honolulu', 'Hawaii'],
];
// seconds east of UTC for a time zone at unix time t
function zoneOffset(t, zone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(new Date(t * 1000)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second) / 1000;
  return asUtc - t;
}
// a wall-clock date and hour in a time zone -> unix time
function zoneToUtc(y, mo, d, h, zone) {
  const wall = Date.UTC(y, mo - 1, d, h, 0) / 1000;
  let t = wall - zoneOffset(wall, zone);
  t = wall - zoneOffset(t, zone); // second pass settles daylight-saving changes
  return t;
}
// that day's departure window as Discord timestamps (shown in each reader's own time)
function windowText(t) {
  const a = new Date((t + amsOffset(t)) * 1000);
  const y = a.getUTCFullYear(); const mo = a.getUTCMonth() + 1; const d = a.getUTCDate();
  const wd = a.getUTCDay(); const weekend = wd === 0 || wd === 6;
  const open = amsToUtc(y, mo, d, weekend ? RULES.weekendFrom : RULES.weekdayFrom);
  const close = amsToUtc(y, mo, d, 24 + RULES.until);
  return `<t:${open}:t> to <t:${close}:t>`;
}

function slotProblem(t) {
  const a = new Date((t + amsOffset(t)) * 1000);
  const h = a.getUTCHours(); const wd = a.getUTCDay(); // 0 Sunday, 6 Saturday
  const weekend = wd === 0 || wd === 6;
  const from = weekend ? RULES.weekendFrom : RULES.weekdayFrom;
  if (a.getUTCMinutes() !== 0) return 'Departures are on the hour.';
  if (h >= from || h <= RULES.until) return null;
  // shown with Discord timestamps, so every guest sees the opening hours in their own time
  return `That time is outside the departure hours. On that day departures run from ${windowText(t)} (your time). `
    + 'Weekends open earlier than weekdays.';
}

function fleetEmbed() {
  const e = new EmbedBuilder().setColor(GOLD).setAuthor({ name: AUTHOR, iconURL: BRAND_ICON || undefined })
    .setTitle('Our fleet')
    .setDescription('Prices in Robux, paid in the Hub after a Flight Manager accepts your request. '
      + '**Corporate Club** members fly free.')
    .setFooter({ text: SIGN_OFF, iconURL: BRAND_ICON || undefined });
  for (const a of FLEET) {
    const extra = a.extra ? `${rs(a.extra)} per extra passenger` : 'extra passengers free';
    e.addFields({ name: a.name, value: `${a.kind} · up to ${a.cap} passengers\n`
      + `From **${rs(a.base + a.tax)}**${a.tax ? ` (incl. ${rs(a.tax)} aircraft tax)` : ''} · ${a.included} passengers included · ${extra}`, inline: false });
  }
  return e;
}
function quoteEmbed(a, pax) {
  const extraN = Math.max(0, pax - a.included);
  const lines = [`Charter, ${Math.min(pax, a.included)} passenger${Math.min(pax, a.included) === 1 ? '' : 's'}  ·  ${rs(a.base)}`];
  if (a.tax) lines.push(`Aircraft tax  ·  ${rs(a.tax)}`);
  if (extraN) lines.push(`${extraN} extra passenger${extraN === 1 ? '' : 's'} × ${a.extra} R$  ·  ${a.extra ? rs(extraN * a.extra) : 'free'}`);
  lines.push(`**Total  ·  ${rs(priceFor(a, pax))}**`);
  const e = new EmbedBuilder().setColor(GOLD).setAuthor({ name: AUTHOR, iconURL: BRAND_ICON || undefined })
    .setTitle(`${a.name} · ${pax} passenger${pax === 1 ? '' : 's'}`)
    .setDescription(lines.join('\n'))
    .addFields({ name: 'Corporate Club', value: 'Included in your membership, with bonus Status Miles.' })
    .setFooter({ text: SIGN_OFF, iconURL: BRAND_ICON || undefined });
  if (a.kind === 'Regular fleet') e.addFields({ name: 'Please note', value: SEAT_NOTE });
  return e;
}

async function handleBook(i, robloxId) {
  const a = FLEET.find((x) => x.id === i.options.getString('aircraft'));
  const ap = AIRPORTS.find((x) => x.code === i.options.getString('from'));
  const pax = i.options.getInteger('passengers');
  const guests = (i.options.getString('guests') || '').slice(0, 300);
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec((i.options.getString('date') || '').trim());
  const tm = /^(\d{1,2})(?::00)?$/.exec((i.options.getString('time') || '').trim());
  if (!a || !ap) return i.editReply('Please pick the aircraft and airport from the list.');
  if (!dm) return i.editReply('Write the date as YYYY-MM-DD, for example 2026-12-20.');
  if (!tm || +tm[1] > 23) return i.editReply('Write the time as a full hour, for example 18:00.');
  const zone = ZONES.find((z) => z[0] === i.options.getString('timezone'))?.[0] || 'UTC';
  if (pax < 1 || pax > a.cap) return i.editReply(`The ${a.name} takes 1 to ${a.cap} passengers.`);
  const at = zoneToUtc(+dm[1], +dm[2], +dm[3], +tm[1], zone);
  const now = Math.floor(Date.now() / 1000);
  const slot = slotProblem(at);
  if (slot) return i.editReply(slot);
  // Corporate Club members may book 24 hours ahead; the Hub checks membership, the bot only stops the obvious
  if (at < now + RULES.clubHours * 3600) return i.editReply(`Please book at least ${RULES.publicHours} hours ahead (${RULES.clubHours} hours for Corporate Club members).`);
  if (at > now + RULES.maxDays * 86400) return i.editReply(`You can book up to ${RULES.maxDays} days ahead.`);
  if (!STAFF_CONTROLS) return i.editReply('Booking from Discord is not switched on yet. Please book under **Private Jets** in the Hub.');

  const e = new EmbedBuilder().setColor(GOLD).setAuthor({ name: AUTHOR, iconURL: BRAND_ICON || undefined })
    .setTitle('Please confirm your request')
    .addFields(
      { name: 'Aircraft', value: a.name, inline: true },
      { name: 'Passengers', value: String(pax), inline: true },
      { name: 'From', value: ap.name, inline: false },
      { name: 'Departure', value: `<t:${at}:F> (<t:${at}:R>)\nShown in your own time. If this isn't the time you meant, press *Change something*.`, inline: false },
      { name: 'Price', value: `${rs(priceFor(a, pax))}, or included with Corporate Club. Nothing is charged until a Flight Manager accepts.`, inline: false },
    )
    .setFooter({ text: SIGN_OFF, iconURL: BRAND_ICON || undefined });
  if (guests) e.addFields({ name: 'Guests', value: guests });
  if (a.kind === 'Regular fleet') e.addFields({ name: 'Please note', value: SEAT_NOTE });
  e.addFields({ name: 'By sending this request', value: 'You are responsible for your guests and accept that crew can remove players under the usual rules, '
    + 'and you comply with the Terms of Service of Roblox and the Turkish Virtual Group.' });
  const key = crypto.randomBytes(5).toString('hex');
  pendingBooks.set(key, { robloxId, aircraft: a.id, from: ap.code, at, pax, guests, user: i.user.id, t: Date.now() });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`pjb:send:${key}`).setLabel('Send request').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`pjb:stop:${key}`).setLabel('Change something').setStyle(ButtonStyle.Secondary));
  return i.editReply({ embeds: [e], components: [row] });
}
const pendingBooks = new Map();
async function handleBookButton(i) {
  const [, what, key] = i.customId.split(':');
  const b = pendingBooks.get(key);
  if (what === 'stop' || !b) { pendingBooks.delete(key); return i.update({ content: b ? 'No problem. Run `/charter book` again with the changes.' : 'This request has expired. Please run `/charter book` again.', embeds: [], components: [] }); }
  if (b.user !== i.user.id) return i.reply({ content: 'This is not your request.', flags: MessageFlags.Ephemeral });
  pendingBooks.delete(key);
  await i.update({ components: [] });
  try {
    const key = await sendToGame({ action: 'guest_book', actorId: Number(b.robloxId), aircraft: b.aircraft, from: b.from, at: b.at, pax: b.pax, guests: b.guests });
    await i.editReply({ content: 'One moment, we are sending your request to the Hub...', embeds: i.message?.embeds ?? [], components: [] });
    const res = await waitForGame(key);
    if (res?.ok) return i.editReply({ content: `${res.msg || 'Your request has been sent.'} You will receive a message with the details.` });
    if (res) return i.editReply({ content: `Your request couldn't be sent: ${res.msg || 'please try again'}. Run \`/charter book\` again with a change, or book in the Hub.` });
    return i.editReply({ content: 'Your request has been sent to the Hub. You will receive a message with your flight number as soon as it is registered.' });
  } catch (err) {
    console.error('[book] could not send to the Hub:', err.message);
    staffLog(`A guest's Discord booking couldn't be sent to the Hub: ${err.message}`.slice(0, 1900)).catch(() => {});
    return i.followUp({ content: 'We could not reach the Hub right now. Please try again in a minute, or book under **Private Jets** in the Hub.', flags: MessageFlags.Ephemeral });
  }
}
setInterval(() => { const old = Date.now() - 15 * 60 * 1000; for (const [k, v] of pendingBooks) if (v.t < old) pendingBooks.delete(k); }, 60 * 1000);

// ---------------------------------------------------------------- customer commands (/charter)
// /charter status · /charter accept · /charter decline · /charter cancel
// The customer is matched to their Roblox account through Bloxlink and only ever sees or changes their own
// charters. Answers go to the game like the staff buttons (action guest_accept / guest_decline / guest_cancel);
// the Hub checks again that the Roblox account owns the booking before it does anything.
const STATUS_TEXT = {
  pending: 'Awaiting a Flight Manager', offered: 'Alternative proposed, waiting for your answer',
  accepted: 'Accepted · awaiting payment', confirmed: 'Confirmed', completed: 'Completed',
  declined: 'Declined', cancelled: 'Cancelled', expired: 'Expired',
};
const GUEST_ACTIONS = {
  accept: { states: ['offered'], label: 'Accept the alternative', done: 'accepted the alternative for' },
  decline: { states: ['offered'], label: 'Decline the alternative', done: 'declined the alternative for' },
  cancel: { states: ['pending', 'offered', 'accepted', 'confirmed'], label: 'Cancel charter', done: 'cancelled' },
};

const charterCommand = new SlashCommandBuilder()
  .setName('charter').setDescription('Your Turkish Airlines Executive private jet charters')
  .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM)
  .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
  .addSubcommand((c) => c.setName('status').setDescription('See your charters and where each one stands'))
  .addSubcommand((c) => c.setName('fleet').setDescription('Every aircraft with seats and prices'))
  .addSubcommand((c) => c.setName('quote').setDescription('The exact price for an aircraft and number of passengers')
    .addStringOption((o) => o.setName('aircraft').setDescription('Aircraft').setRequired(true).addChoices(...FLEET.map((a) => ({ name: a.name, value: a.id }))))
    .addIntegerOption((o) => o.setName('passengers').setDescription('Passengers including you').setRequired(true).setMinValue(1).setMaxValue(80)))
  .addSubcommand((c) => c.setName('book').setDescription('Request a private flight')
    .addStringOption((o) => o.setName('aircraft').setDescription('Aircraft').setRequired(true).addChoices(...FLEET.map((a) => ({ name: a.name, value: a.id }))))
    .addStringOption((o) => o.setName('from').setDescription('Departure airport').setRequired(true).addChoices(...AIRPORTS.slice(0, 25).map((x) => ({ name: x.name.slice(0, 100), value: x.code }))))
    .addStringOption((o) => o.setName('date').setDescription('Date, YYYY-MM-DD').setRequired(true))
    .addStringOption((o) => o.setName('time').setDescription('Departure time, full hour, e.g. 18:00').setRequired(true))
    .addStringOption((o) => o.setName('timezone').setDescription('The time zone of the time you typed').setRequired(true)
      .addChoices(...ZONES.map(([value, name]) => ({ name, value }))))
    .addIntegerOption((o) => o.setName('passengers').setDescription('Passengers including you').setRequired(true).setMinValue(1).setMaxValue(80))
    .addStringOption((o) => o.setName('guests').setDescription('Guest Roblox usernames, separated by commas (optional)').setRequired(false)))
  .addSubcommand((c) => c.setName('accept').setDescription('Accept the alternative a Flight Manager proposed')
    .addStringOption((o) => o.setName('flight').setDescription('Flight number, e.g. TK8001').setRequired(true).setAutocomplete(true)))
  .addSubcommand((c) => c.setName('decline').setDescription('Decline the alternative a Flight Manager proposed')
    .addStringOption((o) => o.setName('flight').setDescription('Flight number, e.g. TK8001').setRequired(true).setAutocomplete(true)))
  .addSubcommand((c) => c.setName('cancel').setDescription('Cancel one of your charters')
    .addStringOption((o) => o.setName('flight').setDescription('Flight number, e.g. TK8001').setRequired(true).setAutocomplete(true)));

// staff-only command, separate from /charter so guests never see it: Discord hides it from everyone except
// admins (default permissions 0). In each server: Server Settings > Integrations > TK Private Concierge >
// /charterstaff > add the Flight Manager roles. The bot also checks the staff roles itself (isStaff).
const staffCommand = new SlashCommandBuilder()
  .setName('charterstaff').setDescription('Staff tools for private jet charters')
  .setContexts(InteractionContextType.Guild)
  .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
  .setDefaultMemberPermissions(0n)
  .addSubcommand((c) => c.setName('lookup').setDescription('Look up a charter and its history')
    .addStringOption((o) => o.setName('search').setDescription('Flight number, guest name or Roblox user ID').setRequired(true)));

const mine = (robloxId) => Object.values(charters)
  .filter((c) => String(c.robloxId) === String(robloxId))
  .sort((a, b) => b.updated - a.updated);
const findMine = (robloxId, flight) => mine(robloxId)
  .find((c) => c.flight?.toUpperCase() === String(flight || '').trim().toUpperCase() || c.id === flight);

// Bloxlink lookups are cached for a few minutes so autocomplete stays quick
const linkCache = new Map();
async function linkedRoblox(i) {
  const hit = linkCache.get(i.user.id);
  if (hit && hit.t > Date.now() - 5 * 60 * 1000) return hit.id;
  const id = await robloxIdFor(i.user.id, i.guildId).catch(() => null);
  if (id) linkCache.set(i.user.id, { id, t: Date.now() });
  return id;
}

function statusEmbed(list) {
  const e = new EmbedBuilder().setColor(GOLD).setAuthor({ name: AUTHOR, iconURL: BRAND_ICON || undefined })
    .setTitle('Your charters').setFooter({ text: SIGN_OFF, iconURL: BRAND_ICON || undefined });
  if (!list.length) {
    return e.setDescription('We have no charters on record for your Roblox account yet. '
      + 'Book one under **Private Jets** in the Hub.');
  }
  e.setDescription('Pay, and see every detail, under **Private Jets → My charters** in the Hub.');
  for (const c of list.slice(0, 10)) {
    const lines = [`**${STATUS_TEXT[c.status] ?? c.status ?? 'Unknown'}**`];
    if (c.aircraft) lines.push(`Aircraft: ${c.aircraft}`);
    if (c.route) lines.push(`From: ${c.route}`);
    if (c.departure) lines.push(`Departure: ${c.departure}`);
    if (c.status === 'offered' && c.offered) lines.push(`Our alternative: ${c.offered}`, 'Answer with `/charter accept` or `/charter decline`.');
    e.addFields({ name: `✈  ${c.flight}`, value: lines.join('\n').slice(0, 1024) });
  }
  return e;
}

async function guestAct(i, action, charter, robloxId) {
  if (!STAFF_CONTROLS) return i.editReply({ content: 'Answering from Discord is not switched on yet. Please use **Private Jets → My charters** in the Hub.', components: [] });
  try {
    const what = action === 'accept' ? 'accept the alternative for' : action === 'decline' ? 'decline the alternative for' : 'cancel';
    const key = await sendToGame({ action: `guest_${action}`, id: charter.id, actorId: Number(robloxId) });
    await i.editReply({ content: `One moment, we are passing your request to ${what} **${charter.flight}** to the Hub...`, components: [] });
    const res = await waitForGame(key);
    if (res?.ok) return i.editReply(`Done. ${res.msg || ''} You will also receive a message with the details.`.trim());
    if (res) return i.editReply(`That didn't go through: ${res.msg || 'please try again'}. You can also use **Private Jets → My charters** in the Hub.`);
    return i.editReply(`Your request to ${what} **${charter.flight}** has been sent. You will receive a message as soon as it has gone through.`);
  } catch (err) {
    console.error(err);
    return i.editReply({ content: 'We could not reach the Hub right now. Please try again in a minute, or use **Private Jets → My charters** in the Hub.', components: [] });
  }
}

async function handleCharter(i) {
  const sub = i.options.getSubcommand();
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  if (sub === 'fleet') return i.editReply({ embeds: [fleetEmbed()] });
  if (sub === 'quote') {
    const a = FLEET.find((x) => x.id === i.options.getString('aircraft'));
    const pax = i.options.getInteger('passengers');
    if (pax > a.cap) return i.editReply(`The ${a.name} takes up to ${a.cap} passengers.`);
    return i.editReply({ embeds: [quoteEmbed(a, pax)] });
  }
  const robloxId = await linkedRoblox(i);
  if (!robloxId) return i.editReply('Your Discord account is not linked to Roblox through Bloxlink yet. Verify with Bloxlink first, then try again.');
  if (sub === 'status') return i.editReply({ embeds: [statusEmbed(mine(robloxId))] });
  if (sub === 'book') return handleBook(i, robloxId);

  const flight = i.options.getString('flight');
  const c = findMine(robloxId, flight);
  if (!c) return i.editReply(`We could not find **${flight}** among your charters. Use \`/charter status\` to see them.`);
  const a = GUEST_ACTIONS[sub];
  if (!a.states.includes(c.status)) {
    return i.editReply(`**${c.flight}** is ${(STATUS_TEXT[c.status] ?? c.status ?? 'unknown').toLowerCase()}, so it can't be ${sub === 'cancel' ? 'cancelled' : `${sub}d`} right now.`);
  }
  if (sub === 'cancel') {
    // ask once more: cancelling can't be undone
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`pjg:cancel:${c.id}`).setLabel(`Yes, cancel ${c.flight}`).setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`pjg:keep:${c.id}`).setLabel('Keep my charter').setStyle(ButtonStyle.Secondary));
    return i.editReply({ content: `Cancel **${c.flight}**? This can't be undone. If you cancel at least 24 hours before departure, `
      + 'the amount you paid is kept as credit for another charter.', components: [row] });
  }
  return guestAct(i, sub, c, robloxId);
}

async function handleGuestButton(i) {
  const [, action, bookingId] = i.customId.split(':');
  if (action === 'keep') return i.update({ content: 'Your charter stays as it is.', components: [] });
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const robloxId = await linkedRoblox(i);
  if (!robloxId) return i.editReply('Your Discord account is not linked to Roblox through Bloxlink yet.');
  const c = charters[bookingId];
  if (!c || String(c.robloxId) !== String(robloxId)) return i.editReply('This charter is not on your account.');
  if (!GUEST_ACTIONS[action]?.states.includes(c.status)) {
    return i.editReply(`**${c.flight}** is ${(STATUS_TEXT[c.status] ?? 'closed').toLowerCase()} now, so this button no longer applies.`);
  }
  // take the buttons off the message they came from so they can't be pressed twice
  await i.message?.edit({ components: [] }).catch(() => {});
  return guestAct(i, action, c, robloxId);
}

async function handleAutocomplete(i) {
  const robloxId = await linkedRoblox(i);
  if (!robloxId) return i.respond([]);
  const sub = i.options.getSubcommand();
  const typed = String(i.options.getFocused() || '').toUpperCase();
  const fits = mine(robloxId).filter((c) => GUEST_ACTIONS[sub]?.states.includes(c.status) && c.flight?.toUpperCase().includes(typed));
  return i.respond(fits.slice(0, 25).map((c) => ({ name: `${c.flight} · ${STATUS_TEXT[c.status] ?? c.status}`.slice(0, 100), value: c.flight })));
}

// what staff see under each booking: one clear line saying who has to do what
const FM_ROLES = list(process.env.FM_ROLE_ID || '1458594210084032554'); // @Flight Manager;          // pinged on new requests and when one is left unclaimed
const ESCALATE_ROLES = list(process.env.ESCALATE_ROLE_ID); // pinged when a request is still open after a day
const STAFF_LINE = {
  pending: (f) => `🟡 **NEW REQUEST · ${f.flight}**\n**Flight Manager needed:** accept, propose an alternative or decline.`,
  offered: (f) => `🟠 **${f.flight} · alternative sent**\nWaiting for the guest to accept or decline. You can still change or decline it.`,
  accepted: (f, c) => `🔵 **${f.flight} · accepted, waiting for payment**\nThe guest has to pay in the Hub`
    + (c.payBy ? ` before <t:${c.payBy}:f> (<t:${c.payBy}:R>).` : '.'),
  confirmed: (f) => `🟢 **${f.flight} · paid and confirmed**\nCrew needed: sign up under **Personnel** in the Hub. Mark it completed after the flight.`,
  completed: (f) => `✅ **${f.flight} · completed**, Miles awarded. No actions left.`,
  declined: (f) => `⚪ **${f.flight} · declined.** No actions left.`,
  cancelled: (f) => `⚪ **${f.flight} · cancelled.** No actions left.`,
  expired: (f) => `⚪ **${f.flight} · expired** before anyone answered. No actions left.`,
};

// one control message per booking, edited as the booking changes
const CONTROL_FILE = './controls.json';
const controls = fs.existsSync(CONTROL_FILE) ? JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf8')) : {};
async function updateControls(message, f) {
  if (!STAFF_CONTROLS || !f.bookingId) return;
  // only status changes move the buttons; reminders and notes leave them as they are
  if (!['pending', 'offered', 'accepted', 'confirmed', 'declined', 'cancelled', 'completed', 'expired'].includes(f.event)) return;
  const components = controlsFor(f.event, f.bookingId);
  const c = charters[f.bookingId] ?? {};
  const content = STAFF_LINE[f.event]?.(f, c) ?? `**${f.flight}** · closed, no actions left`;
  const ping = f.event === 'pending' && FM_ROLES.length;
  const ch = message.channel;
  const slot = `${ch.id}:${f.bookingId}`;
  const prevId = controls[slot];
  const prev = prevId ? await ch.messages.fetch(prevId).catch(() => null) : null;
  if (prev && !components.length) { await prev.edit({ content, components: [] }).catch(() => {}); return; }
  if (prev) await prev.delete().catch(() => {});
  if (!components.length) return;
  const sent = await message.reply({
    content: ping ? `${FM_ROLES.map((r) => `<@&${r}>`).join(' ')} ${content}` : content,
    components, allowedMentions: ping ? { roles: FM_ROLES } : { parse: [] },
  }).catch(() => null);
  if (sent) {
    controls[slot] = sent.id;
    fs.writeFileSync(CONTROL_FILE, JSON.stringify(controls));
  }
}


// ---------------------------------------------------------------- unpaid and unclaimed reminders
const UNCLAIMED_HOURS = Number(process.env.UNCLAIMED_HOURS || 12);
function payNagLetter(c, last) {
  const e = new EmbedBuilder().setColor(last ? ROSE : GOLD)
    .setAuthor({ name: AUTHOR, iconURL: BRAND_ICON || undefined })
    .setTitle(last ? 'Last call: your charter is not paid yet' : 'Reminder: your charter is waiting for payment')
    .setDescription(`**${c.flight}** has been accepted, but it is only booked once you pay. `
      + `Please pay under **Private Jets → My charters** in the Hub before <t:${c.payBy}:f> (<t:${c.payBy}:R>), `
      + 'or the request is released.\n\n' + progressLine('accepted'))
    .setFooter({ text: SIGN_OFF, iconURL: BRAND_ICON || undefined }).setTimestamp();
  if (c.fare && !c.club) e.addFields({ name: 'To pay', value: c.fare, inline: true });
  const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Pay in the Hub').setURL(HUB_URL));
  return { embeds: [e], components: [row] };
}
async function staffPing(roles, text) {
  for (const id of CHANNELS) {
    const ch = await client.channels.fetch(id).catch(() => null);
    if (ch?.isTextBased()) {
      await ch.send({ content: `${roles.map((r) => `<@&${r}>`).join(' ')} ${text}`.trim(), allowedMentions: { roles } }).catch(() => {});
    }
  }
}
async function checkOpenWork() {
  const now = Math.floor(Date.now() / 1000);
  let changed = false;
  for (const c of Object.values(charters)) {
    // guest: accepted but not paid
    if (c.status === 'accepted' && c.payBy && !c.club) {
      const left = c.payBy - now;
      const total = PAY_WITHIN_HOURS * 3600;
      if (!c.payNag && left <= total / 2 && left > 2 * 3600) {
        c.payNag = true; changed = true;
        await dmGuest(c.robloxId, payNagLetter(c, false), `${c.flight} · payment reminder`);
      }
      if (!c.payLast && left <= 2 * 3600 && left > 0) {
        c.payLast = true; changed = true;
        await dmGuest(c.robloxId, payNagLetter(c, true), `${c.flight} · last payment reminder`);
      }
    }
    // staff: request still waiting for a Flight Manager
    if (c.status === 'pending' && c.pendingSince) {
      const waited = now - c.pendingSince;
      if (!c.alert1 && waited >= UNCLAIMED_HOURS * 3600) {
        c.alert1 = true; changed = true;
        await staffPing(FM_ROLES, `🟡 **${c.flight}** has been waiting for a Flight Manager for ${Math.floor(waited / 3600)} hours. Please accept, propose an alternative or decline.`);
      }
      if (!c.alert2 && waited >= 2 * UNCLAIMED_HOURS * 3600) {
        c.alert2 = true; changed = true;
        await staffPing(ESCALATE_ROLES.length ? ESCALATE_ROLES : FM_ROLES, `🔴 **${c.flight}** is still unanswered after ${Math.floor(waited / 3600)} hours.`);
      }
    }
  }
  if (changed) saveCharters();
}

// ---------------------------------------------------------------- ratings (stars on the "completed" DM)
const REVIEW_CHANNELS = list(process.env.REVIEW_CHANNEL_ID || LOG_CHANNEL_ID);
async function handleRating(i) {
  const [, stars, bookingId] = i.customId.split(':');
  const c = charters[bookingId];
  const modal = new ModalBuilder().setCustomId(`pjrm:${stars}:${bookingId}`).setTitle(`${'★'.repeat(+stars)}  ${c?.flight ?? 'Your flight'}`)
    .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('comment')
      .setLabel('Anything you would like to tell us? (optional)').setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(500)));
  return i.showModal(modal);
}
async function handleRatingModal(i) {
  const [, stars, bookingId] = i.customId.split(':');
  const c = charters[bookingId];
  const robloxId = await linkedRoblox(i);
  if (!c || String(c.robloxId) !== String(robloxId)) return i.reply({ content: 'This flight is not on your account.', flags: MessageFlags.Ephemeral });
  if (c.rating) return i.reply({ content: 'You have already rated this flight. Thank you!', flags: MessageFlags.Ephemeral });
  let comment = '';
  try { comment = i.fields.getTextInputValue('comment').trim(); } catch {}
  c.rating = +stars; c.comment = comment || undefined; saveCharters();
  await i.message?.edit({ components: (i.message.components ?? []).slice(1) }).catch(() => {});
  await i.reply({ content: `Thank you for rating **${c.flight}** ${'★'.repeat(c.rating)}. We look forward to welcoming you on board again.`, flags: MessageFlags.Ephemeral });
  const e = new EmbedBuilder().setColor(c.rating >= 4 ? GREEN : c.rating === 3 ? GOLD : ROSE)
    .setTitle(`${c.flight} · ${'★'.repeat(c.rating)}${'☆'.repeat(5 - c.rating)}`)
    .setDescription(comment || '*No comment*')
    .addFields({ name: 'Guest', value: c.guest ?? `Roblox ${c.robloxId}`, inline: true }, { name: 'Aircraft', value: c.aircraft ?? '-', inline: true })
    .setTimestamp();
  for (const id of REVIEW_CHANNELS) {
    const ch = await client.channels.fetch(id).catch(() => null);
    if (ch?.isTextBased()) await ch.send({ embeds: [e], allowedMentions: { parse: [] } }).catch(() => {});
  }
}

// ---------------------------------------------------------------- departure board (one message, kept up to date)
const BOARD_CHANNELS = list(process.env.BOARD_CHANNEL_ID);
const BOARD_FILE = './board.json';
const boardMsgs = fs.existsSync(BOARD_FILE) ? JSON.parse(fs.readFileSync(BOARD_FILE, 'utf8')) : {};
let boardTimer = null;
function scheduleBoard() { if (!BOARD_CHANNELS.length || boardTimer) return; boardTimer = setTimeout(() => { boardTimer = null; updateBoard().catch((e) => console.error(e)); }, 5000); }
function boardEmbed() {
  const now = Math.floor(Date.now() / 1000);
  const up = Object.values(charters).filter((c) => c.status === 'confirmed' && c.at && c.at > now - 3600).sort((a, b) => a.at - b.at).slice(0, 15);
  const e = new EmbedBuilder().setColor(GOLD).setAuthor({ name: AUTHOR, iconURL: BRAND_ICON || undefined })
    .setTitle('Upcoming private flights')
    .setFooter({ text: 'Updated automatically · Book with /charter book or in the Hub' }).setTimestamp();
  if (!up.length) return e.setDescription('No private flights are scheduled right now.');
  e.setDescription(up.map((c) => `**${c.flight}**  ·  ${c.aircraft ?? 'Aircraft TBA'}\n${c.route ?? ''}  ·  <t:${c.at}:f> (<t:${c.at}:R>)`).join('\n\n'));
  return e;
}
async function updateBoard() {
  for (const id of BOARD_CHANNELS) {
    const ch = await client.channels.fetch(id).catch(() => null);
    if (!ch?.isTextBased()) continue;
    const msg = boardMsgs[id] ? await ch.messages.fetch(boardMsgs[id]).catch(() => null) : null;
    if (msg) await msg.edit({ embeds: [boardEmbed()] }).catch(() => {});
    else {
      const m = await ch.send({ embeds: [boardEmbed()] }).catch(() => null);
      if (m) { boardMsgs[id] = m.id; fs.writeFileSync(BOARD_FILE, JSON.stringify(boardMsgs)); await m.pin().catch(() => {}); }
    }
  }
}

// ---------------------------------------------------------------- monthly report (1st of the month, Amsterdam time)
const REPORT_CHANNELS = list(process.env.REPORT_CHANNEL_ID || LOG_CHANNEL_ID);
const REPORT_FILE = './report.json';
function amsNow() { const t = Math.floor(Date.now() / 1000); return new Date((t + amsOffset(t)) * 1000); }
function monthRange(y, m) { // m 0-11, Amsterdam month -> unix range
  const start = amsToUtc(y, m + 1, 1, 0);
  const end = m === 11 ? amsToUtc(y + 1, 1, 1, 0) : amsToUtc(y, m + 2, 1, 0);
  return [start, end];
}
function reportEmbed(y, m) {
  const [a, b] = monthRange(y, m);
  const all = Object.values(charters);
  const inRange = (t) => t && t >= a && t < b;
  const requested = all.filter((c) => inRange(c.created));
  const paid = all.filter((c) => inRange(c.paidAt));
  const flown = all.filter((c) => inRange(c.completedAt));
  const cancelled = all.filter((c) => inRange(c.closedAt) && c.status === 'cancelled').length;
  const declined = all.filter((c) => inRange(c.closedAt) && c.status === 'declined').length;
  const expired = all.filter((c) => inRange(c.closedAt) && c.status === 'expired').length;
  const robux = paid.filter((c) => !c.club).reduce((n, c) => n + (c.fareR || 0), 0);
  const club = paid.filter((c) => c.club).length;
  const count = (arr, key) => Object.entries(arr.reduce((o, c) => { if (c[key]) o[c[key]] = (o[c[key]] || 0) + 1; return o; }, {})).sort((x, y2) => y2[1] - x[1]);
  const top = (arr, key) => count(arr, key).slice(0, 3).map(([k, n]) => `${k} (${n})`).join(', ') || '-';
  const rated = flown.filter((c) => c.rating);
  const avg = rated.length ? (rated.reduce((n, c) => n + c.rating, 0) / rated.length).toFixed(1) : null;
  const name = new Date(Date.UTC(y, m, 15)).toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  // busiest days, so the 1-per-day limit is visible at a glance
  const days = count(paid.map((c) => ({ d: c.at ? new Date((c.at + amsOffset(c.at)) * 1000).toISOString().slice(0, 10) : null })), 'd');
  return new EmbedBuilder().setColor(GOLD).setAuthor({ name: AUTHOR, iconURL: BRAND_ICON || undefined })
    .setTitle(`Monthly report · ${name}`)
    .addFields(
      { name: 'Requests', value: String(requested.length), inline: true },
      { name: 'Paid', value: String(paid.length), inline: true },
      { name: 'Flown', value: String(flown.length), inline: true },
      { name: 'Robux earned', value: `${robux.toLocaleString('en-US')} R$`, inline: true },
      { name: 'Corporate Club flights', value: String(club), inline: true },
      { name: 'Average rating', value: avg ? `${avg} / 5 (${rated.length} rated)` : 'No ratings yet', inline: true },
      { name: 'Cancelled · declined · expired', value: `${cancelled} · ${declined} · ${expired}`, inline: false },
      { name: 'Most booked aircraft', value: top(requested, 'aircraft'), inline: false },
      { name: 'Most used airports', value: top(requested, 'route'), inline: false },
      { name: 'Booked departure days', value: days.length ? days.map(([d, n]) => `${d}${n > 1 ? ` (${n})` : ''}`).join(', ').slice(0, 1024) : '-', inline: false },
    )
    .setFooter({ text: SIGN_OFF }).setTimestamp();
}
async function checkReport() {
  if (!REPORT_CHANNELS.length) return;
  const now = amsNow();
  const y = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
  const m = (now.getUTCMonth() + 11) % 12; // last month
  const key = `${y}-${m + 1}`;
  const done = fs.existsSync(REPORT_FILE) ? JSON.parse(fs.readFileSync(REPORT_FILE, 'utf8')) : {};
  if (done.last === key) return;
  if (!done.last) { fs.writeFileSync(REPORT_FILE, JSON.stringify({ last: key })); return; } // first start: wait for next month
  fs.writeFileSync(REPORT_FILE, JSON.stringify({ last: key }));
  for (const id of REPORT_CHANNELS) {
    const ch = await client.channels.fetch(id).catch(() => null);
    if (ch?.isTextBased()) await ch.send({ embeds: [reportEmbed(y, m)] }).catch((e) => console.error(e));
  }
}

// ---------------------------------------------------------------- staff lookup
async function handleLookup(i) {
  if (!isStaff(i)) {
    return i.editReply('Only Flight Managers can look up charters.');
  }
  const q = String(i.options.getString('search') || '').trim().toUpperCase();
  const hits = Object.values(charters).filter((c) => c.flight?.toUpperCase() === q || c.guest?.toUpperCase().includes(q) || String(c.robloxId) === q)
    .sort((a, b) => b.updated - a.updated).slice(0, 5);
  if (!hits.length) return i.editReply(`No charter found for **${q}**.`);
  const embeds = hits.map((c) => new EmbedBuilder().setColor(c.status === 'confirmed' || c.status === 'completed' ? GREEN : GOLD)
    .setTitle(`${c.flight} · ${STATUS_TEXT[c.status] ?? c.status}`)
    .setDescription([
      `Guest: ${c.guest ?? '-'} (Roblox ${c.robloxId})${c.club ? ' · Corporate Club' : ''}`,
      c.aircraft && `Aircraft: ${c.aircraft} · ${c.passengers ?? '?'} passengers`,
      c.route && `From: ${c.route}`, c.at && `Departure: <t:${c.at}:f>`, c.fare && `Fare: ${c.fare}`,
      c.payBy && c.status === 'accepted' && `Pay before: <t:${c.payBy}:f> (<t:${c.payBy}:R>)`,
      c.rating && `Rating: ${'★'.repeat(c.rating)}${c.comment ? ` · "${c.comment.slice(0, 200)}"` : ''}`,
    ].filter(Boolean).join('\n'))
    .addFields({ name: 'History', value: (c.history ?? []).map((h) => `<t:${h.t}:d> <t:${h.t}:t> · ${h.event}${h.reason ? ` (${h.reason.slice(0, 60)})` : ''}`).join('\n').slice(0, 1024) || '-' }));
  return i.editReply({ embeds });
}

// ---------------------------------------------------------------- paid: green post + ping in the bookings channel
// The Roblox webhook post can't be recoloured by the bot, so once a charter is paid (confirmed) the bot posts a
// green summary under it and pings the Flight Manager role so they can arrange the crew.
// default: the Flight Manager role(s) from FM_ROLE_ID; set PAID_PING to override (@everyone, <@&roleId>, or empty)
const PAID_PING = process.env.PAID_PING;
const PAID_FILE = './paid.json';
const paidPosted = new Set(fs.existsSync(PAID_FILE) ? JSON.parse(fs.readFileSync(PAID_FILE, 'utf8')) : []);
async function announcePaid(message, f) {
  if (f.event !== 'confirmed') return;
  const slot = `${message.channelId}:${f.bookingId ?? f.flight}`;
  if (paidPosted.has(slot)) return;
  paidPosted.add(slot);
  fs.writeFileSync(PAID_FILE, JSON.stringify([...paidPosted].slice(-2000)));
  const e = new EmbedBuilder().setColor(GREEN)
    .setAuthor({ name: AUTHOR, iconURL: BRAND_ICON || undefined })
    .setTitle(`${f.flight} is paid and confirmed`)
    .setDescription('The guest has completed payment. Flight Managers: please arrange the crew under **Personnel** in the Hub.')
    .setTimestamp();
  const fields = [];
  if (f.aircraft) fields.push({ name: 'Aircraft', value: f.aircraft, inline: true });
  if (f.passengers) fields.push({ name: 'Passengers', value: f.passengers, inline: true });
  if (f.route) fields.push({ name: 'From', value: f.route, inline: false });
  if (f.departure) fields.push({ name: 'Departure', value: f.departure, inline: false });
  e.addFields(fields);
  const ping = PAID_PING ?? FM_ROLES.map((r) => `<@&${r}>`).join(' ');
  const everyone = ping === '@everyone' || ping === '@here';
  await message.reply({
    content: ping || undefined, embeds: [e],
    allowedMentions: everyone ? { parse: ['everyone'] } : { parse: ['roles', 'users'] },
  }).catch((err) => console.error('Could not post the paid notice (does the bot have Mention Everyone?):', err.message));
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
      if (f) await announcePaid(copy, f).catch((err) => console.error(err));
    }
  }
}

// ---------------------------------------------------------------- tidy up cancelled bookings
// When a booking is cancelled, every post about it (the Roblox posts, the copies in the other servers, the staff
// line and the paid notice) is removed from the bookings channels, so only live requests stay there.
// Needs "Manage Messages" in the bookings channels (to remove the webhook's posts). /charterstaff lookup keeps the history.
const CLEANUP_ON = list(process.env.CLEANUP_ON ?? 'cancelled');
async function cleanupBooking(f) {
  if (!f.bookingId || !CLEANUP_ON.includes(f.event)) return;
  const tag = `#${f.bookingId}`;
  let removed = 0;
  for (const id of CHANNELS) {
    const ch = await client.channels.fetch(id).catch(() => null);
    if (!ch?.isTextBased()) continue;
    const recent = await ch.messages.fetch({ limit: 100 }).catch(() => null);
    for (const m of recent?.values() ?? []) {
      const aboutIt = m.embeds.some((e) => {
        const foot = e.footer?.text ?? '';
        return (FOOTER.test(foot) && foot.endsWith(` · ${tag}`)) || (e.title ?? '').startsWith(`${f.flight} is paid`);
      }) || (m.author?.id === client.user.id && (m.content ?? '').includes(`**${f.flight}`))
        || controls[`${id}:${f.bookingId}`] === m.id;
      if (aboutIt && await m.delete().then(() => true).catch(() => false)) removed += 1;
    }
    delete controls[`${id}:${f.bookingId}`];
  }
  fs.writeFileSync(CONTROL_FILE, JSON.stringify(controls));
  if (removed) await staffLog(`${f.flight} was ${f.event}; its ${removed} post${removed === 1 ? '' : 's'} were removed from the bookings channel.`);
}

async function handle(message) {
  if (!CHANNELS.includes(message.channelId) || !message.webhookId) return;
  const postedAt = Math.floor(message.createdTimestamp / 1000);
  if (sent.has(message.id)) return;
  remember(message.id);
  await mirror(message).catch((err) => console.error(err));
  for (const embed of message.embeds) {
    const f = parse(embed);
    if (!f) continue;
    f.postedAt = postedAt;
    if (f.event === 'accepted') f.payBy = postedAt + PAY_WITHIN_HOURS * 3600;
    rememberCharter(f);
    if (f.event === 'completed' && !f.club) {
      const done = Object.values(charters).filter((c) => String(c.robloxId) === String(f.robloxId) && c.status === 'completed');
      if (done.length >= 2) f.upsell = { flights: done.length, spent: done.reduce((n, c) => n + (c.fareR || 0), 0) };
    }
    await updateControls(message, f).catch((err) => console.error(err));
    await announcePaid(message, f).catch((err) => console.error(err));
    const letter = letterFor(f);
    if (!letter) continue;
    const discordId = await discordIdFor(f.robloxId).catch(() => null);
    if (!discordId) {
      await staffLog(`${f.flight}: no Discord account is linked for Roblox user ${f.robloxId}, so no DM was sent (${f.event}).`);
      continue;
    }
    try {
      const user = await client.users.fetch(discordId);
      await user.send(letter);
      console.log(`DM sent · ${f.flight} · ${f.event} · ${user.tag}`);
    } catch {
      await staffLog(`${f.flight}: <@${discordId}> has direct messages closed, so no DM was sent (${f.event}).`);
    }
  }
  // after the guest has had their message: clear cancelled bookings out of the channel
  for (const embed of message.embeds) {
    const f = parse(embed);
    if (f) await cleanupBooking(f).catch((err) => console.error(err));
  }
}

client.once('ready', async () => {
  console.log(`TK Private Concierge is online as ${client.user.tag}`);
  // register /charter (works in the servers and in DMs with the bot)
  await client.application.commands.set([charterCommand.toJSON(), staffCommand.toJSON()])
    .then(() => console.log('Slash commands /charter and /charterstaff registered'))
    .catch((err) => console.error('Could not register /charter (re-invite the bot with the applications.commands scope):', err.message));
  setInterval(() => {
    checkReminders().catch((err) => console.error(err));
    checkOpenWork().catch((err) => console.error(err));
    checkReport().catch((err) => console.error(err));
  }, 60 * 1000);
  // the board also refreshes every 5 minutes so "in 2 hours" style times stay right
  if (BOARD_CHANNELS.length) { updateBoard().catch((e) => console.error(e)); setInterval(() => updateBoard().catch(() => {}), 5 * 60 * 1000); }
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
  if (i.isChatInputCommand() && i.commandName === 'charter') return handleCharter(i).catch((err) => console.error(err));
  if (i.isChatInputCommand() && i.commandName === 'charterstaff') {
    return i.deferReply({ flags: MessageFlags.Ephemeral }).then(() => handleLookup(i)).catch((err) => console.error(err));
  }
  if (i.isAutocomplete() && i.commandName === 'charter') return handleAutocomplete(i).catch(() => {});
  if (i.isButton() && i.customId.startsWith('pjg:')) return handleGuestButton(i).catch((err) => console.error(err));
  if (i.isButton() && i.customId.startsWith('pjb:')) return handleBookButton(i).catch((err) => console.error(err));
  if (i.isButton() && i.customId.startsWith('pjr:')) return handleRating(i).catch((err) => console.error(err));
  if (i.isModalSubmit() && i.customId.startsWith('pjrm:')) return handleRatingModal(i).catch((err) => console.error(err));
  if (!STAFF_CONTROLS) return;
  if (i.isButton() && i.customId.startsWith('pj:')) handleButton(i).catch((err) => console.error(err));
  else if (i.isModalSubmit() && i.customId.startsWith('pjm:')) handleModal(i).catch((err) => console.error(err));
});

client.login(DISCORD_TOKEN);
