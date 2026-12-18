# Dr Joker Live Blackjack

**Dr Joker** — multiplayer live-style blackjack for you and your friends, using **play money only**.

- Red-felt studio table with 7 boxes, an animated dealer, a shoe and a discard tray
- Everyone who opens the link types a name, gets **$1,000**, takes a box, and sees every other player's bets, cards and results live
- Main bet + **Insurance** (2:1) + **Perfect Pairs** (25:1 / 12:1 / 6:1) + **21+3** (100 / 40 / 30 / 10 / 5 to 1)
- Live-casino controls: chip tray with Undo / Rebet / Double, round Double · Hit · Stand · Split buttons, 15-second betting and decision timers
- 8-deck shoe shuffled on the server with a cut card; blackjack pays 3:2; dealer stands on all 17s and peeks with A or 10
- Synthesised sound effects, room ambience, dealer voice (browser speech), table chat, optional basic-strategy hint
- Balances are saved to `data.json`, so a refresh or reconnect keeps your chips
- Private tables: add `?t=yourname` to the link (for example `https://your-app.replit.app/?t=friday`)

## Run it on your computer

```bash
npm install
npm start
# open http://localhost:3000
```

`npm test` runs a two-player game simulation and checks the side-bet tables and the money.

## Put it on GitHub

1. Create a new empty repository on github.com (no README).
2. In this folder:

```bash
git init
git add .
git commit -m "Dr Joker Live Blackjack"
git branch -M main
git remote add origin https://github.com/YOUR-USERNAME/dr-joker-live-blackjack.git
git push -u origin main
```

Or on github.com: **Add file → Upload files**, then drag in everything in this folder except `node_modules`.

## Publish on Replit

1. On replit.com choose **Create App → Import from GitHub** and pick the repository.
2. Press **Run**. Replit installs the packages and starts the server; the preview opens the table.
3. To get a permanent public link press **Deploy** and choose **Reserved VM** (not Autoscale).
   The game keeps the table in memory and uses WebSockets, so it needs one always-on server.
4. Send the `.replit.app` link to your friends. Same link + same `?t=` name = same table.

`.replit` is already set up (`npm start`, port 3000 → 80).

## Files

| File | What it does |
| --- | --- |
| `server.js` | Game engine and Socket.io server: seats, bets, shoe, dealing, side bets, payouts |
| `public/index.html` | Join screen, studio, dealer, felt, HUD, chat and rules |
| `public/style.css` | All visuals |
| `public/client.js` | Draws the table from the server state, animations, controls |
| `public/sound.js` | Sound effects, ambience and dealer voice (no audio files needed) |
| `test/smoke.js` | Automated check |

Settings such as starting balance, limits and timers are at the top of `server.js` in `CFG`.

This is a free game for fun with play money. Chips have no cash value.
