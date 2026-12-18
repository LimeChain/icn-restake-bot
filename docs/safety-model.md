# Safety model

How the bot keeps your wallet safe, and why Auto mode is built the way it is. The research and
checks below were done on 10 Dec 2026 and were read-only: nothing was signed or sent. Auto mode was
then verified live on Base mainnet on 15-16 Dec 2026 (see the end).

## The rule that cannot bend

The bot never holds the user's main wallet key. Manual and scheduled restakes only prepare
transactions, and the user signs each one. Auto mode uses a **helper key** that can call only a short list of ICN functions
and nothing else.

## Why Auto mode works on your own address, not a separate smart wallet

**1. ICN's contracts accept calls from smart wallets.** No staking, reward or token contract checks
whether the caller is a plain wallet: none uses `tx.origin`, checks code length or requires a
signature. Rewards are paid to whoever calls. The protocol is also not paused. A simulation on
current Base state confirmed it (`npm run simulate-smart-wallet`). A contract address:
- approved ICNT,
- staked ICNT on a ScalerNode and staked an ICN Link on a HyperNode,
- two days later claimed Link rewards and restaked the still-locked claim (90-day lock),
- started and completed an ICNT reward claim, and was paid.

The same run confirmed the lock rule from [reward-flow.md](reward-flow.md). Restaking a claim one
hour after making it with a 30-day lock reverts with `LockupDurationNotAllowed`. With a 90-day lock
it succeeds.

**2. ICN Links can't be moved into a smart wallet today.** On the ICN Link contract,
`transfersDisabled` is `true`, so no Link can change owner until ICN governance turns transfers on.
Two more facts close the other routes:
- Only the staker can claim or restake (see reward-flow.md).
- A Link reward restake creates the ICNT position under the same staker.

So a staker's Links, Link rewards and resulting ICNT positions all stay at the wallet address that
holds the Links. The obvious design (move the stake into a Safe or Coinbase Smart Wallet, then give
a helper key limited rights) **can't automate any existing Link holder**. ICNT
already staked is also stuck until its lock ends. It can't be withdrawn earlier.

**3. EIP-7702 avoids the problem.** EIP-7702 lets an ordinary wallet (EOA) keep its address and
attach smart-account code to it. The positions never move. It is live on Base: a test address given
a 7702 delegation to MetaMask's account contract ran that contract's code, while calling the
contract directly was refused. With smart-account code attached, the user can grant the helper key
narrow, revocable permissions.

## Options compared

| | **A. EIP-7702 + MetaMask Delegation Framework** (recommended) | **B. Safe + Zodiac Roles v2** | C. Custom Safe guard or module |
|---|---|---|---|
| Works for existing Link stakers | **Yes**, same address | No, Links can't be transferred | No |
| Works for new money | Yes | Yes | Yes |
| Moving needed | None | Unstake, wait out the lock, withdraw, send, stake again | Same as B |
| Permission controls | Caveat enforcers: allowed targets, allowed methods, allowed calldata (pin node ID and lock length), value 0, expiry, call limits | Per-target and per-function scoping, parameter conditions | Whatever we write |
| Revoke | One transaction: `disableDelegation` on the DelegationManager | One transaction: revoke role or disable module | One transaction |
| Who audits it | MetaMask, widely deployed | Gnosis Guild, used by large DAO treasuries | **Us**: new code that guards money. Reject. |
| Main risk | 7702 gives the attached code full control of the account, so we depend on MetaMask's audited DeleGator. Some hardware wallets can't sign 7702 authorizations yet. The main key keeps full power. | Roles **2.1.0 had an authorization bypass** and is deprecated. Only the current release may be used. Two steps to set up (Safe, then module). | Audit burden |

**Chosen: option A for Auto mode, and one-tap restakes for everyone who doesn't opt in.** Option B
could later serve users who stake fresh funds from a Safe.

## Contracts the design relies on (all checked on Base, 10 Dec 2026)

Each address has contract code and a Sourcify-verified source.

| Contract | Address | Source |
|---|---|---|
| MetaMask DelegationManager (v1.3.0) | `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3` | [delegation-framework Deployments.md](https://github.com/MetaMask/delegation-framework/blob/main/documents/Deployments.md) |
| MetaMask EIP7702StatelessDeleGator | `0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B` | same |
| AllowedTargetsEnforcer | `0x7F20f61b1f09b08D970938F6fa563634d65c4EeB` | same |
| AllowedMethodsEnforcer | `0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5` | same |
| AllowedCalldataEnforcer | `0xc2b0d624c1c4319760C96503BA27C347F3260f55` | same |
| Zodiac Roles v2, current (option B) | `0xF2964CE6161ce0e75964Fe7927cE114cb0B283D5` | [zodiac-modifier-roles-v2](https://github.com/zodiaceco/zodiac-modifier-roles-v2) |
| Zodiac Roles 2.1.0, **deprecated, never use** | `0x9646fDAD06d3e24444381f44362a3B0eB343D337` | same; see also [Safe advisory](https://help.safe.global/articles/3569845223-zodiac-module-vulnerability) |

## What the helper key may do (option A)

The user signs **one** delegation from their own wallet to the helper key's address, for up to 5
nodes (built by `buildHelperGrant` in `packages/core/src/delegation.ts`). MetaMask's enforcers
accept only single calls, and a calldata pin checks one fixed byte position. The node ID sits at a
different position in each ICN function, so one plain set of caveats can't pin it. The delegation
therefore carries a `LogicalOrWrapperEnforcer` with one complete group of caveats per action, and
the helper picks one group for each call:

| Group | Functions (all on the ICN Protocol proxy) | Pinned in calldata |
|---|---|---|
| Claim (one group) | `claimRewards`, `batchClaimRewards`, `claimFixedRewards`, `initiateDelegationRewardsClaim`, `batchInitiateDelegationRewardsClaim`, `claimDelegationRewards` | Nothing: these only pay the user |
| Restake Link rewards (one group per node) | `batchDelegateRewards` | Node ID (byte 100) and lock (byte 132) |
| Stake ICNT (one group per node) | `delegateCollateral` | Node ID (byte 4) and lock (byte 68). The amount is not pinned |

The delegation also carries:

| Condition | Value |
|---|---|
| Target | ICN Protocol proxy `0x9131…8791` only (`AllowedTargetsEnforcer`) |
| Value | 0 ETH (`ValueLteEnforcer`) |
| Expiry | The user picks an end date: 180 days by default, 365 at most (`TimestampEnforcer`) |
| Lock | A whole number of days, at least 90, so Link reward restakes always meet the remaining-lock rule |
| Spend cap | Staking ICNT from the wallet pulls it through the wallet's ICNT allowance for the ICN proxy (the "ICNT budget"), so the allowance caps the total. The helper key can't call `approve`, because the token isn't an allowed target. The cap is only as tight as the allowance, so setup lowers a larger allowance (such as an earlier unlimited approval) to the budget, and the bot refuses to run Auto mode while the allowance is above the budget. Link reward restakes don't use the allowance |

**Never allowed:** any transfer, `approve`, `setApprovalForAll`, unstake or undelegate, withdraw to
another address, or any other contract.

**If the helper key leaks,** the worst an attacker can do is:
- claim the user's rewards, which go to the user,
- restake them onto the user's chosen nodes with the user's chosen lock,
- stake idle ICNT up to the allowance the user set, again only on those nodes with that lock.

For as long as the permission lasts, they can also:
- do the same with ICNT that arrives in the wallet later (the stake amount is not pinned; only the
  allowance limits it),
- restake ICN Link reward claims that are already waiting to be withdrawn. This needs no allowance,
  so the budget does not limit it,
- repeat this as often as they like and in small amounts, which could leave many small stakes and
  make later claims cost more gas,
- use an older permission that was signed and never cancelled on Base, not only the current one.
  `/auto revoke` stops the bot using a permission and offers the on-chain cancel; until that
  transaction is sent, the permission stays valid on Base until its end date.

They can't move anything out, and can't change the nodes or the lock. The user cancels a permission
on Base with one transaction (`disableDelegation`).

## Other rules

- Secrets never go in the repo. The Telegram bot token and the RPC URL live in `.env`. The helper
  key lives in its own file (`data/helper.key` by default, created readable only by its owner).
  `.gitignore` excludes `.env`, `data/` and logs.
- Every write is simulated first and sent only if the simulation passes.
- Telegram `/pause` stops alerts, scheduled restakes and new Auto mode runs. An Auto mode
  transaction already signed and sent can still confirm, and the bot keeps re-sending it if the
  network dropped it. The on-chain revoke is the hard stop.
- The helper key holds only a little ETH for Base gas.
- Run `npm run verify-addresses` before any write feature runs. It catches ICN module upgrades.

## Checks before Auto mode was built

- [x] **Fork test of the whole option A flow** (`npm run simulate-auto-mode`, 10 Dec 2026). On live
      Base state, with throwaway keys and nothing sent: a wallet with EIP7702StatelessDeleGator code
      signed the helper delegation (since 10 Dec 2026: one delegation with an OR group per action and
      node, see below). The helper key then claimed Link rewards and restaked them in one
      transaction, and claimed ICNT rewards and staked ICNT in another. Rewards went only to the
      wallet. Each of these was refused by the expected check:
      - calling the ICNT token (`transfer`, `approve`) or the DelegationManager
      - unstaking ICNT or Links
      - another node, or a shorter lock, on either restake function
      - using the restake delegation for `delegateCollateral`
      - staking more than the allowance
      - a stranger using the delegation
      - a delegation with a caveat removed, or signed by someone else
      - batch call mode, or sending ETH
      - a revoked delegation, and an expired one
      - picking the wrong OR group for a call, a group that doesn't exist, or the wrong number of
        group arguments

      The same run checks that our EIP-712 domain and delegation hashes equal the deployed
      DelegationManager's own (`getDomainHash`, `getDelegationHash`).
- [x] **A test wallet** that MetaMask had already upgraded has EIP-7702 code pointing at MetaMask's
      EIP7702StatelessDeleGator `0x63c0…E32B` (read 10 Dec 2026). Such a wallet is a MetaMask smart
      account already, so Auto mode needs no upgrade transaction from it.
- [x] **MetaMask release.** v1.3.0 is still the latest release (re-checked 10 Dec 2026), and the
      deployment list is unchanged.
- [ ] The test simulates the 7702 code with a state override. It does not send a real type-4
      authorization; MetaMask does that when a user switches to a smart account.
- [ ] No local Anvil fork was used. `eth_simulateV1` runs the same contract code on the same
      state.

## How the design changed

**10 Dec 2026: option A chosen.** Auto mode uses EIP-7702 on the staker's existing wallet, with a
helper key limited by the MetaMask Delegation Framework, as specified above. One-tap restakes stay
available to everyone. The fork test of the full option A flow (see "Checks before Auto mode was
built") came first, before any Auto mode transaction code.

**MetaMask can't sign the permission.** While building the setup page we found that the MetaMask
extension refuses delegation signatures (EIP-712 primary type `Delegation`) that a site requests
for MetaMask's own accounts. This is a deliberate safety rule: a careless site could ask for
unlimited control. MetaMask's ERC-7715 "Advanced Permissions" only offer token spending limits,
which can't stake on the user's behalf. So option A can't be set up from MetaMask.

So scheduled restakes came first: the bot prepares and simulates the restake on a schedule and sends
a Review and sign link, and the user confirms in their wallet with one tap. No helper key, no
permission, no change to the wallet's approval.

The delegation code stayed and is tested: `buildHelperGrant` in packages/core/src/delegation.ts
makes ONE delegation for up to 5 nodes. Its caveats are: target is the ICN proxy, 0 ETH, an end
date, and a LogicalOrWrapperEnforcer with one complete group per action ("claim", and per node
"restake Link rewards" and "stake ICNT", each with node and lock pinned). The helper picks a group
per call, so every group is safe on its own. LogicalOrWrapperEnforcer `0xE130…eB46c` isn't
Sourcify-verified on Base, but its code on Base is byte-for-byte the same as the exact-match
verified copies on Base Sepolia, Optimism, Arbitrum, Polygon and Linea. `npm run simulate-auto-mode`
passes every step.

**Auto mode for wallets that can sign it.** Reading each wallet's source code (10 Dec 2026) showed
that the permission can be signed outside MetaMask, on the same address:

- **Rabby** (extension and mobile) and **Brave Wallet** sign `eth_signTypedData_v4` with primary
  type `Delegation` with no special rule, and don't write 7702 code of their own (Rabby refuses
  site-requested 7702 transactions). So the address keeps MetaMask's DeleGator code, set when the
  user switches to a MetaMask smart account, and the signature is a plain ECDSA signature by the
  address, which is all `EIP7702StatelessDeleGator.isValidSignature` checks. Rabby is verified
  live; Brave Wallet is not tried yet.
- MetaMask's block (`validateDelegation` in `@metamask/signature-controller`) applies to the
  extension and mobile alike. Its exemptions are MetaMask's own requests and ERC-7715 permission
  requests, which cover token permissions only. No on-chain transaction can replace the signature:
  the stateless DeleGator stores no approvals.
- Not usable: Rainbow (its Smart Wallet can replace the 7702 code), wallet session keys (Ambire,
  OKX, Coinbase, Trust, Bitget: not shipped or token-only), and hardware wallets (Ledger, Trezor):
  we found no supported way to make a hardware key a MetaMask smart account, so they stay on one-tap
  restakes.

What the bot does (packages/bot: full-auto.ts, auto-service.ts, public/auto.*):

- `/auto setup` checks the wallet has MetaMask's DeleGator code, creates the helper key
  (`HELPER_KEY_PATH`, mode 600, never overwritten), builds ONE grant with `buildHelperGrant` for
  the chosen nodes and lock (default 180 days, at most 365), and stores it as pending.
- The setup page (127.0.0.1 only, same hardening as the signing page) lists wallets by EIP-6963,
  greys out MetaMask, checks the typed data names this wallet, this helper and the DelegationManager
  on Base, and returns only the signature. The bot normalizes v, recovers the signer against the
  stored delegation and re-checks the code before activating. An optional second step sends one
  ICNT `approve` to the proxy: the budget.
- Each scheduled run with an active grant plans with `approvals: "none"`, checks every call with
  `groupForCall` plus the pinned lock, re-checks the signature and the DeleGator code, simulates the
  exact redeem from the helper, checks the helper's gas, then signs the transaction locally. Any
  failure up to here sends nothing and falls back to the one-tap link with the reason. Right before
  sending it checks once more that the chat isn't paused and the grant is still the active one, saves
  the hash and signed bytes, and only then broadcasts. Only a receipt for that exact hash, with the
  owner's stake events on the planned nodes, counts. Without a receipt the send stays open across
  restarts and blocks every Auto run from the same gas account; it is re-broadcast if dropped, and closed
  without counting after a day or once finalized Base state shows it can't land (nonce used, grant
  ended or disabled; a used nonce also pauses the chat). One-tap restakes while Auto mode is on use
  `keep-budget`, so they don't shrink the budget.
- `/auto revoke` stops local use at once and offers `disableDelegation` for every signed grant
  still live on chain (skipping ones already disabled) plus `approve(proxy, 0)`; the signing page
  allows exactly that DelegationManager call.

Verified live on Base mainnet (15-16 Dec 2026): a permission signed in a real wallet, the budget
approve, and a helper restake through the permission. Not tried live yet: Brave Wallet.
