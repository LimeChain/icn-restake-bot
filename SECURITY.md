# Security

ICN Restake Bot runs on your own computer and can restake on your behalf, so security reports are very welcome.

## Reporting a problem

Please don't open a public issue for a security problem. Report it privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Include what you found, how to reproduce it, and what it lets someone do.

We aim to reply within a week. There is no bug bounty.

## What's in scope

- The bot (`packages/bot`), its signing pages (`packages/bot/public`) and the shared code (`packages/core`, `packages/restaker`)
- The Auto mode permission the bot builds, and how it checks, uses and cancels it
- The setup and update instructions (`SETUP.md`, `README.md`)

Problems in ICN's contracts, MetaMask's Delegation Framework, wallets or Telegram belong with those projects.

## Using it safely

- The bot never asks for a seed phrase or wallet key. Anyone who does isn't this bot.
- Signing pages only ever open at `http://127.0.0.1` on your own computer.
- See "What the permission allows" and "If something else leaked" in the [README](README.md), and [docs/safety-model.md](docs/safety-model.md).
