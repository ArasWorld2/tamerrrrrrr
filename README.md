# TK Private Concierge

A separate Discord bot for Turkish Virtual private jet charters. Guests get an elegant direct message at every step:
request received, accepted, alternative offered, confirmed, departing shortly, completed, declined, cancelled.

## How it works

1. The Turkish Virtual Hub posts every booking change to a Discord channel through a webhook
   (set the URL in Roblox Studio: `ServerStorage > PrivateJetsSecrets > Webhook`).
2. Each post ends with a footer like `buyer:123456789 · TK8001 · confirmed`.
3. This bot watches that channel, finds the guest's Discord account through **Bloxlink**, and sends the DM.
   If the guest has no linked account or closed DMs, a short notice goes to the optional staff log channel.

## Set up

1. **Create the bot**: discord.com/developers > New Application > name it `TK Private Concierge`, upload the logo.
   Under **Bot**: copy the token, and turn on **Message Content Intent**.
2. **Invite it** to your server with the scopes `bot` and permissions *View Channels*, *Read Message History*, *Send Messages*.
3. **Bloxlink**: your server must use Bloxlink for Roblox verification. Get a *Server API key* from the Bloxlink dashboard.
4. **Configure**: copy `.env.example` to `.env` and fill it in.
5. **Run** (Node 18 or newer):
   ```
   npm install
   npm start
   ```
   Keep it running on any always-on host (a small VPS, Railway, a Pterodactyl panel, etc.).

## Two servers

The bot can sit in more than one Discord server. Invite it to both, then put one value per server, comma-separated
and in the same order, in `BOOKINGS_CHANNEL_ID`, `GUILD_ID` and `BLOXLINK_API_KEY` (and optionally
`LOG_CHANNEL_ID` and `STAFF_ROLE_ID`).

- The Roblox webhook only needs to post in the first server's channel. The bot copies each booking into the other
  server's bookings channel, each with its own staff buttons.
- A guest gets one DM, whichever server they're linked in through Bloxlink.
- Staff can press the buttons in either server; Bloxlink must be set up in both.

## Staff controls (optional)

With `ROBLOX_API_KEY` set, every booking in the bookings channel gets buttons for Flight Managers:
**Accept**, **Propose alternative**, **Decline**, **Mark completed** and **Cancel charter** (only the ones that fit
the booking's state). Propose alternative and Decline open a short form.

How it works: the bot finds the staff member's Roblox account through Bloxlink and hands the action to the game
(Open Cloud: DataStore `TKPrivateJets_bot` + Messaging Service topic `TKPrivateJetsBot`). A Hub server checks
their group rank and runs exactly the same code as the in-game Staff tab, so the guest gets the in-game
notification and DM as usual. A Hub server has to be running; otherwise the action goes through as soon as one
starts. If an action can't be done (for example it was already handled), the reason is posted in the channel.

Times in the Propose alternative form are in UTC (`YYYY-MM-DD HH:MM`).

## Make it yours

- Wording of every message: the `LETTERS` table in `index.js`.
- Colours: champagne gold `#C9A45C`, charcoal `#1C1F26`.
- Logo and banner: `BRAND_ICON` and `BRAND_IMAGE` in `.env`.
- The webhook posts use the same name, set in Roblox: `ReplicatedStorage > PrivateJetsConfig > C.BotName`.
