# ICN Restake Bot

A small open-source tool for people who stake on [Impossible Cloud Network](https://www.icn.global) (ICN) on Base. It watches ICN Link and ICNT staking positions and tells you on Telegram when rewards are ready, when a lock ends or when a node you stake on changes.

It's a public good for the ICN network, built by [LimeChain](https://limechain.tech). It's an independent project, not affiliated with or endorsed by Impossible Cloud Network. It's free to use, fork and improve under the MIT licence. Everyone runs their own copy, so there is no hosted service and no one else holds your data or keys. It's provided as is; check what you approve in your wallet.

It never asks for a wallet key. Watching is read-only. There are three ways to restake:

- **Manual:** you send `/restake`. The bot prepares the transactions, tests them against current Base state, and you approve them in your wallet.
- **Scheduled:** the bot prepares the restake daily, weekly or monthly, and you approve each one.
- **Auto mode:** you sign one limited permission in Rabby, and the bot restakes on schedule by itself.

## What it tells you

- Rewards ready to claim, once they reach your threshold (default 100 ICNT)
- ICN Link rewards that have finished their 90-day wait
- ICNT staking rewards ready to collect, and unstaked ICNT ready to reclaim
- A lock that has ended
- ICN Links you own that aren't staked (and so aren't earning)
- One-time ICN Link rewards not yet claimed
- A node you stake on changing status, losing collateral (possible slashing) or changing capacity
- ICN pausing its staking contracts
- A daily or weekly summary

Each alert is sent once. It comes back only if the condition goes away and returns (for example after you claim and rewards build up again).

## Run it

Everyone runs their own copy of the bot, on the computer where the browser with their wallet is. Alerts and schedules work while that computer is on and the bot is running, and you approve restakes in the browser on that computer, not on your phone. The easiest way is to let your AI agent do it: give Claude Code, Codex, Hermes or OpenClaw this prompt.

```text
Set up my own ICN Restake Bot. Clone https://github.com/LimeChain/icn-restake-bot and follow SETUP.md with me.
```

[SETUP.md](SETUP.md) has the steps and the rules the agent keeps to (it never asks for a key or seed phrase). To do it by hand:

Needs Node.js 22.13 or later.

```bash
git clone https://github.com/LimeChain/icn-restake-bot.git
cd icn-restake-bot
npm ci
cp .env.example .env
chmod 600 .env
```

Fill in `.env`:

- `TELEGRAM_BOT_TOKEN`: create a bot with [@BotFather](https://t.me/BotFather). Keep the token in `.env` only; never commit it.
- `BASE_RPC_URL`: a Base mainnet RPC endpoint (Alchemy or similar). Without one, the public endpoint is used, which is rate-limited.
- `ALLOWED_CHAT_IDS`: your own Telegram chat id. Until it's set, anyone who finds your bot can use it, so `/restake`, `/auto`, scheduled restakes and the signing page stay off; alerts and `/status` work. You can only find the id once the bot is running, so leave it empty for the first start; [SETUP.md](SETUP.md) step 6 shows how to find it and then restart the bot.

```bash
npm run bot
```

Then in Telegram send `/add 0xYourAddress main wallet`, and `/status`.

To see the status of any address without Telegram:

```bash
npm run status -- 0xYourAddress
```

## Manual restake

Send `/restake`. The first time, the bot asks which ScalerNodes to restake on (up to 5, with equal shares, or set shares with `/restake nodes 1:50 8:30 9:20`; by default each restake goes on one node in turn, and the shares set how often each node gets its turn; the full node list is in the ICN Console), how long to lock the new stake, and how often: just once now, or daily, weekly or monthly (see Scheduled restakes below). It shows each node's status in plain words, how much you and everyone else stake on it, and any share of node rewards it passes to stakers, and for each lock today's base APY and about how much ICNT it earns in a year. Then it:

1. reads your rewards and plans the claims and restakes,
2. runs the plan against current Base state as a test, and only continues if it passes,
3. sends "You have 920.87 ICNT to restake on ScalerNode … Approve?" with a **Review and sign** link.

The link opens a page served by the bot on `http://127.0.0.1:8787` (this computer only). It doesn't open on your phone. Open it in the browser where your wallet is installed. The page tests the plan again, refuses any call that isn't an ICN claim or stake (or the ICNT approval and Auto mode cancel steps the bot prepares), lists the wallets it finds, and asks the one you pick to send it. A wallet that can send a batch in one go, such as a MetaMask smart account, gets one approval for the whole batch; other wallets approve each step.

Your wallet doesn't know this page, so it may warn that the site is unlisted or has very low popularity (Rabby does). That is expected for a page on your own computer: check that the address bar shows exactly `127.0.0.1`, then a colon and the port (`8787` unless you changed it), then a slash. An address like `127.0.0.1.example.com` is a different site. If the wallet seems to hang, click its icon in the browser toolbar; the request is often waiting there. The bot then checks the transaction on Base and confirms in Telegram with a Basescan link.

ICN Link rewards are restaked straight from their claim, so they skip the 90-day wait, but the new stake's lock must be at least 90 days. The rewards of one ICN Link can only go to one node whole, so a split uses the ICNT staking rewards to even things out. See [docs/reward-flow.md](docs/reward-flow.md).

**Several nodes: taking turns.** Every restake creates new stake positions, and every later claim pays gas for each position. So by default, with several nodes, each restake goes on **one** of them, taking turns (by share, if you set shares). That's 2 new positions per restake (one for ICN Link rewards, one for ICNT staking rewards) instead of 2 or 3 per node. Over time each node still gets its share. `/auto split` spreads every restake across all your nodes instead; `/auto rotate` goes back to taking turns.

**Small rewards wait.** A position whose ICNT staking rewards are under 0.01 ICNT is left for a later restake, since claiming it costs more in gas than it adds. Positions whose lock ends within 30 days are always claimed.

## Scheduled restakes (you approve each one)

Choose a schedule in the last step of `/restake`, or send `/auto weekly` (or `daily` or `monthly`, optionally with a UTC hour: `/auto weekly 9`). At that time the bot reads your rewards, plans the restake on the nodes and lock you chose with `/restake`, and tests it on Base. If the test passes, it sends the restake with a **Review and sign** link, valid for 12 hours. You open it on the computer that runs the bot and approve it in your wallet. The bot holds no key and never sends a transaction itself.

It skips a run, without a message, when there's nothing to restake or less than your minimum (`/auto min 20`). It also skips while an earlier link is still waiting, and while you've paused the bot with `/pause`. If the test fails, it tells you why instead of offering the restake.

## Auto mode

With Auto mode you sign one permission, and from then on the bot restakes on your schedule without asking you each time.

Every step is tested against live Base state (`npm run simulate-auto-mode`) and has run on Base mainnet with a real wallet. A short permission (`/auto setup 30`) is a good way to start.

**What you need**

- Your wallet is a **MetaMask smart account** on Base. In MetaMask, open the account selector, click the three dots next to the account, then "Account details" > "Smart account", and turn it on for Base ([MetaMask's guide](https://support.metamask.com/configure/accounts/switch-to-or-revert-from-a-smart-account)). The address stays the same.
- **Rabby** with the same account. You import it there yourself (seed phrase or private key). Type it only into the wallet, and never give it to the bot or to an AI agent: neither needs it. MetaMask itself refuses to sign this kind of permission for a site, by design. Rabby signs it without changing your smart account; this is the setup tested on Base mainnet. Brave Wallet should work the same way but hasn't been tried yet. Avoid Rainbow's "Smart Wallet" setting: it would replace MetaMask's smart account and stop Auto mode. Hardware wallet accounts (Ledger, Trezor) aren't supported for Auto mode; use one-tap restakes.
- A little ETH on Base for the bot's **helper key**, which pays the gas (about 0.0005 ETH lasts many restakes). The bot shows its address as "the bot's gas account". It isn't a second wallet of yours and never holds your tokens.

**Set it up:** choose nodes and a lock with `/restake`, then send `/auto setup` (or tap "Turn on Auto mode" under `/auto`). The bot creates its helper key (`data/helper.key`, readable only by you) and sends a link to a page on this computer. Open it in the browser with Rabby, sign the permission, then send one ordinary transaction that sets the ICNT budget; the page hands your signature to the bot only after that transaction, so the bot never holds a permission without its budget. Then send the bot's gas account about 0.0005 ETH on Base (the page has a button that prepares it on Base). A "Check if it's ready" button tells you what's left. Weekly restakes start if no schedule was on. Buttons under the setup message change how long the permission lasts (30 days to 1 year) and the lock of each new stake, and give you a fresh link.

**What the permission allows.** Base checks these rules on every transaction (MetaMask's Delegation Framework):

- only ICN's claim and stake functions, on the ICN staking contract, with no ETH
- only the nodes and lock you chose (up to 5 nodes), and only until the end date (180 days by default, `/auto setup 365` for longer)
- ICNT staked from your wallet is limited by the ICNT budget (change it with `/auto budget 500`). The budget is your wallet's ICNT allowance for ICN staking. Setup lowers a larger allowance, such as an earlier unlimited approval, to the budget, and Auto mode doesn't run while the allowance is above it (for example after an "approve max" in another app); the bot warns you in Telegram within one check, and you get the restake as a link instead. ICN Link rewards restake without the budget, so it doesn't limit them

The helper key can't move tokens out, and can't change the nodes or the lock.

**If the helper key leaked**, then for as long as the permission lasts someone could:

- claim your rewards (they go to your wallet) and restake them on your nodes with your lock, including ICN Link rewards already waiting out their 90 days. This needs no allowance, so the budget doesn't limit it
- stake ICNT that is in your wallet, or arrives in it later, up to the ICNT budget, on the same nodes and lock
- do this as often as they like and in small amounts, which could leave many small stakes and make later claims cost more gas
- use an older permission that you signed and never cancelled on Base, not only the current one

Nothing can leave your wallet, but whatever is staked stays locked until its lock ends. So keep the budget small, and when you turn Auto mode off, also send the cancel step on Base.

**If something else leaked:**

| What leaked | What someone could do | What to do |
|---|---|---|
| The bot token (in `.env`) | Run their own copy of the bot: read what you send it (commands, wallet addresses) and send you messages as the bot, including fake "Review and sign" links | Send `/revoke` to @BotFather for a new token, put it in `.env`, restart the bot |
| The RPC key (in `.env`) | Use your RPC provider's quota | Make a new key at the provider |
| The database (`data/icn-toolkit.sqlite`) | See your wallet addresses, chat id and history. The database itself holds no keys, but the `data/` folder also holds the helper key (`data/helper.key`) once you set up Auto mode, so a copy of the whole folder includes it | Nothing to rotate for the database; keep backups of `data/` private, and treat a leaked copy that includes `helper.key` as a leaked helper key |
| The log (`bot.log`) | See wallet addresses and chat ids. Don't paste it in public | Nothing to rotate |
| The helper key | See above | `/auto revoke`, send its cancel step and set the ICNT budget to 0 |

**Known limits:**

- A permission replaced by a newer setup stays valid on Base until it ends or you cancel it. The bot stops using it, and `/auto revoke` cancels every one this bot knows about, but only that step on Base makes them unusable for a leaked helper key.
- The bot only knows permissions in its own database. After a reinstall or a lost `data/` folder, `/auto revoke` may say Auto mode is off while an older permission is still valid on Base. Setting ICN staking's ICNT allowance to 0 in your wallet (Rabby's Approvals page, for example) always stops the wallet-ICNT part; reward restakes on your nodes and lock can continue until that permission ends.
- Switching the wallet back to a standard account in MetaMask doesn't cancel a permission: if it becomes a smart account again later, the permission works again. Cancel it on Base with `/auto revoke`.
- Messages sent while the bot isn't running: when it starts, it still carries out the stops among them (`/pause`, `/auto … off`, `/auto … revoke` and their buttons) before any scheduled restake, and skips the rest with a note. Telegram keeps them for at most 24 hours, so after a longer break send a stop again.
- Nothing limits how often the permission can be used. The bot itself restakes only on your schedule, but a leaked helper key could restake many times in small amounts (within the rules above). A limit on calls is planned once it's tested with MetaMask's Delegation Framework.

Before each run the bot checks the plan against the permission, checks that the wallet is still a MetaMask smart account, and tests the exact transaction on Base. If anything is off (permission ended, nodes changed, helper out of gas, a failed test), it sends the link for you to approve instead and says why.

**If a restake is slow to confirm.** The bot saves each Auto mode transaction before sending it. If Base hasn't confirmed it within 3 minutes, the bot doesn't start another Auto restake (for any wallet, since they share the gas account): it checks again on every poll, also after a restart, and tells you the result. Only that exact transaction counts, and only if it shows the planned stakes. If the network dropped it, the bot sends the same signed transaction again. It gives up, without counting it, after a day, or once Base shows it can't go through any more; if another transaction from the bot's gas account took its place, it also pauses the chat so you can check. One-tap restakes you approve yourself aren't held back.

**Turn it off:** `/auto revoke` stops the bot using the permission at once, and gives a link to cancel it on Base too and set the ICNT budget back to 0. Any wallet with your address can send that, MetaMask included. See [docs/safety-model.md](docs/safety-model.md).

## Bot commands

| Command | What it does |
| --- | --- |
| `/add address [name]` | Watch an address (up to 20 per chat) |
| `/remove address\|name` | Stop watching |
| `/list` | Addresses you watch |
| `/status [address\|name]` | Positions and rewards now |
| `/restake [address\|name]` | Claim and restake rewards; you approve in your wallet |
| `/auto [name] daily\|weekly\|monthly\|off [hour UTC]` | Scheduled: prepare the restake on a schedule; you approve each one. `/auto min 20` sets a minimum |
| `/auto rotate`, `/auto split` | With several nodes: each restake goes on one node, taking turns (default), or is split across all of them |
| `/auto setup [days]` | Auto mode: sign one permission in Rabby, then the bot restakes by itself |
| `/auto now` | Auto mode: restake through the permission right away, instead of waiting for the schedule |
| `/auto budget ICNT`, `/auto revoke` | Set how much wallet ICNT Auto mode may stake; turn Auto mode off |
| `/threshold amount\|off` | Alert when rewards ready to claim reach this many ICNT |
| `/digest daily\|weekly\|off [hour UTC]` | Regular summary (weekly is on Mondays) |
| `/settings` | Your settings |
| `/pause`, `/resume` | Stop or restart alerts and scheduled restakes |

## Layout

```
packages/core      Contract addresses and ABIs, the position reader, alert rules, formatting,
                   Auto-mode delegations (MetaMask Delegation Framework)
packages/restaker  Restake planning and simulation (shared by every way of restaking)
packages/bot       Telegram bot (grammY), SQLite store, monitor loop, local signing page
scripts/           Address verification, ABI fetching, reward parameters, status CLI
docs/              Contract map, reward flow, safety model
```

Addresses come from ICN's official list and are checked against the chain (`npm run verify-addresses`). Six protocol modules have been upgraded since that list was published; see [docs/contracts.md](docs/contracts.md).

## Develop

```bash
npm test               # unit tests (Vitest)
npm run typecheck
npm run verify-addresses
npm run simulate-auto-mode   # Auto mode's helper-key permission on live Base state; nothing is sent
```

`npm test` sets an environment variable the POSIX way, so on Windows run it in Git Bash or WSL.

## Licence

MIT. See [LICENSE](LICENSE).
