# Set up your own ICN bot

This guide sets up your own copy of the ICN Restake Bot on your computer. It is written so your AI agent (Claude Code, Codex, Hermes, OpenClaw or similar) can follow it with you, step by step. You can also follow it by hand.

Setup takes 10 to 20 minutes the first time. You will need:

- **The computer where the browser with your wallet is** (MetaMask, or another browser wallet). The bot's signing page opens only on this computer (`http://127.0.0.1:8787`), not on a phone, so the bot must run here too.
- **Node.js 22.13 or later**, and git.
- **A Telegram account**, to create your bot with @BotFather.
- **Optional, recommended:** a Base mainnet RPC URL (Alchemy, QuickNode or similar have free plans). Without one the bot uses the public Base endpoint, which is rate-limited.

## Rules for the AI agent

Read these before you start, and keep to them for the whole setup.

1. **Never ask for a seed phrase or private key.** The bot never needs one. If anything seems to need one, stop and tell the user.
2. **The user pastes the bot token and RPC URL into `.env` themselves.** Never ask for them in the chat. Check that a value is set with the commands below, which don't print it.
3. **Never print, commit or share `.env`.** You may change `ALLOWED_CHAT_IDS` in it with the command in step 6, because a chat id isn't secret.
4. **Never send a transaction.** The bot only prepares restakes, and the user signs them in their own wallet.
5. **Auto mode is the user's own choice.** They start it with `/auto setup` in Telegram and sign in their own wallet. Never set it up for them, and never read, print, copy or move `data/helper.key`. Auto mode needs the user's account in Rabby (Brave Wallet should work too but isn't tested yet). The user imports it there themselves: never ask to see the seed phrase or private key, and never type it for them.
6. Ask before installing anything system-wide (Node.js, a background service).
7. A wallet address is public. It's fine to ask for it.
8. The bot runs until it is stopped. Start it in the background, or ask the user to run it in their own terminal, and stop it when a step says so.

## Steps

### 1. Check Node.js and git

```bash
node --version
git --version
```

Node must be v22.13 or later. If either is missing or older, ask the user how they want to install it (nodejs.org, Homebrew, nvm, winget) before doing so.

### 2. Get the code

Pick a folder that isn't synced to a cloud service: the bot keeps its Telegram token and its helper key there, and iCloud Drive, Dropbox, OneDrive or Google Drive would upload them. On a Mac with iCloud "Desktop & Documents" on, that rules out `~/Desktop` and `~/Documents`; the home folder (`~/icn-restake-bot`) is a good choice. Check with `pwd` and ask the user if you're unsure.

```bash
git clone https://github.com/LimeChain/icn-restake-bot.git
cd icn-restake-bot
npm ci
cp .env.example .env
chmod 600 .env
```

`.env` will hold the Telegram bot token, so only the user's own account may read it. The bot also keeps its own files (`data/`, the log) readable only by that account, and tightens them when it starts.

### 3. Create the Telegram bot (the user does this)

Ask the user to:

1. Open Telegram and start a chat with **@BotFather** (check for the blue verified tick).
2. Send `/newbot`, pick a name, and a username ending in `bot`.
3. Copy the token BotFather sends.
4. Open `.env` in this folder, paste it after `TELEGRAM_BOT_TOKEN=` with no spaces or quotes, and save.

Then check it, without printing it:

```bash
grep -cE '^TELEGRAM_BOT_TOKEN=[0-9]+:[A-Za-z0-9_-]{30,}$' .env
```

`1` means the token is there and looks right. `0` (the command also exits with code 1) means it isn't saved yet or has extra characters. Ask the user to check the line.

### 4. Add an RPC URL (recommended)

Ask the user to paste their Base mainnet RPC URL after `BASE_RPC_URL=` in `.env`. Check it the same way:

```bash
grep -cE '^BASE_RPC_URL=https://[^ ]+$' .env
```

`1` means it is set. `0` means it isn't, and the bot will use the public endpoint.

### 5. Check the install

```bash
npm test
npm run verify-addresses
```

`verify-addresses` reads ICN's contracts on Base (through your RPC URL, if set) and confirms the addresses the bot uses.

- Success ends with `All checks passed.`
- Any `FAIL` line, or `check(s) FAILED`, means stop and tell the user. Don't restake until it passes.
- `info` lines are normal. Some say ICN's official list still shows an older address: those modules were upgraded, and the bot uses the current ones.

Optionally, ask for the wallet address the user stakes from and show its status:

```bash
npm run status -- 0xTheirAddress
```

### 6. Start the bot and make it private

Start the bot in the background, keep its output in a log file, and save its process id so you can stop it later from any shell:

```bash
touch bot.log && chmod 600 bot.log
npm run bot > bot.log 2>&1 & echo $! > bot.pid
```

(Or ask the user to run `npm run bot` in their own terminal and tell you what it prints.)

Until the next step is done, **anyone who finds the bot can use it**, so do this part straight away. Until then the bot keeps `/restake`, `/auto` and the signing page off, and says how to lock it. Ask the user to open their new bot in Telegram and send `/start`. Then find their chat id:

```bash
grep -o 'new chat [0-9-]*' bot.log
```

It prints a line like `new chat 123456789`. If nothing shows (the line is logged only the first time a chat is seen), read the chat ids from the bot's database instead:

```bash
node --env-file-if-exists=.env --disable-warning=ExperimentalWarning -e "const {DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync(process.env.DATABASE_PATH||'data/icn-toolkit.sqlite').prepare('SELECT chat_id FROM chats').all().map(r=>r.chat_id).join(','))"
```

Stop the bot. If you started it as above, run this (it works from a new shell too):

```bash
kill "$(cat bot.pid)" && rm bot.pid
```

If the user started it in their own terminal, ask them to press Ctrl+C there. Then put the chat id into `.env` without printing the file, replacing `123456789` with the real one:

```bash
node -e "const f='.env',fs=require('fs');fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace(/^ALLOWED_CHAT_IDS=.*$/m,'ALLOWED_CHAT_IDS=123456789'))"
grep -cE '^ALLOWED_CHAT_IDS=123456789$' .env
```

Start the bot again with the same two commands as above. Now only the user's own chat can use it; anyone else gets "This bot is private for now."

A bot started this way can keep running after your session ends, but it won't restart after a crash or a reboot. For a bot that keeps running, do step 8, and stop this copy first with the `kill` command above.

### 7. First use (the user does this in Telegram)

```
/add 0xTheirAddress main wallet
/status
/restake
```

`/restake` asks which ScalerNodes to stake on and for how long, prepares the restake, tests it on Base, and sends a **Review and sign** link. Open it on this computer, in the browser where the wallet is installed; it doesn't open on a phone. The wallet may warn that the page is unlisted or has very low popularity. That is expected for a page on the user's own computer (`127.0.0.1`). To have a restake prepared on a schedule, use `/auto weekly`.

### 8. Keep it running (optional)

Alerts and scheduled restakes only work while the bot runs. Offer to set it up as a background service that starts when the user logs in, and ask before doing it. First stop any copy you started by hand (`kill "$(cat bot.pid)" && rm bot.pid`): two copies using the same token conflict (Telegram error 409).

Whatever the system, the service must:

- run in this folder (its working directory),
- run `node` directly by its full path (find it with `command -v node`), not `npm`: services don't load the user's shell PATH (nvm, Homebrew), and `npm` needs `node` on the PATH to start,
- pass these arguments, which are what `npm run bot` runs: `--env-file-if-exists=.env --disable-warning=ExperimentalWarning --import tsx packages/bot/src/main.ts`,
- write its output to a log file, such as `bot.log` in this folder,
- restart if it stops.

| System | Service | Restart after an update |
| --- | --- | --- |
| macOS | A LaunchAgent plist in `~/Library/LaunchAgents` with `WorkingDirectory`, `ProgramArguments` (the full node path, then the arguments above, one per string), `StandardOutPath`, `StandardErrorPath`, `RunAtLoad` and `KeepAlive`; load it with `launchctl bootstrap gui/$(id -u) <plist>` | `launchctl kickstart -k gui/$(id -u)/<label>` |
| Linux | A systemd user service with `WorkingDirectory`, `ExecStart` and `Restart=on-failure`; `systemctl --user enable --now <name>` | `systemctl --user restart <name>` |
| Windows | A Task Scheduler task that runs at log on, starting in this folder | End and run the task again |

If the computer sleeps, the bot catches up when it wakes: a missed scheduled restake still runs, and its link stays valid for 12 hours.

## Updating

```bash
git pull
npm ci
npm run verify-addresses
```

Then restart the bot (see the table above if it runs as a service). Run `verify-addresses` after every update: ICN sometimes upgrades its contracts.

## If something goes wrong

| Problem | What to do |
| --- | --- |
| The bot doesn't answer | Check it is running, and that the chat id is allowed: `grep -cE '^ALLOWED_CHAT_IDS=.*\b123456789\b' .env` with the real id should print `1`. |
| Telegram error 409, "Conflict" | Two copies of the bot are running. Stop one. |
| "Review and sign" arrives as text, not a button | Telegram sometimes refuses `127.0.0.1` buttons. Copy the link into the browser that has the wallet. |
| The wallet warns about the sign page, or seems to hang | The warning ("unlisted", "very low popularity") is expected for a page on this computer. If nothing happens, click the wallet's icon in the browser toolbar: the request is often waiting there. |
| The sign page won't open | It only opens on the computer running the bot, while the bot runs. It never opens on a phone. |
| Rate-limit errors | Add a `BASE_RPC_URL`. |
| `verify-addresses` shows `FAIL` | Don't restake. Update the bot, and report it if it still fails. |
| The log says "Telegram rejected the bot token" | The token in `.env` is wrong or was revoked. Get the current one from @BotFather, put it in `.env`, and start the bot again. A service set up in step 8 keeps restarting until the token is fixed, so stop it first or restart it after the fix. |
