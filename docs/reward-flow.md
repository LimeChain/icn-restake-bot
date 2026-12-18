# ICN reward flow

How ICN rewards accrue, get claimed and get restaked. This is based on the verified source of the
live modules (see [contracts.md](contracts.md)) and on live parameters read from Base at block
68,339,765 (10 Dec 2026). Run `npm run reward-params` to read the parameters again.

All staking calls go to the ICN Protocol proxy, `0x9131…8791`. Function names below are module
functions that you call through that proxy.

## Summary

1. **Claiming costs nothing in rewards.** Both reward types accrue continuously. A claim only moves
   a checkpoint forward, so claiming often or rarely ends with the same total. Unclaimed rewards
   don't compound, though. Rewards only start earning once they're restaked.
2. **Restaking doesn't cost a reward era.** Eras (1,800 blocks, about 6 minutes) only matter when you
   unstake or move a stake. Restaking rewards creates a new stake that earns from the same block.
   A "restake when it doesn't cost an era" rule has nothing to guard against for
   restaking. It applies only to moving stakes between nodes (see "What things cost").
3. **ICN Link rewards can skip the 90-day wait.** The Console shows claim, wait 90 days, withdraw,
   stake. The contracts also allow claim, then `batchDelegateRewards`, which stakes the still-locked
   claim straight into a ScalerNode. That's 2 transactions with no wait. The catch is that the new
   ICNT stake must stay locked at least as long as the claim had left, up to 90 days.
4. **ICNT staking rewards have no wait.** They restake in 4 transactions: start a claim, claim,
   approve, stake. Contract code exists to restake them directly in one step
   (`delegateUnclaimedRewards`), but ICN has not enabled it on the live proxy.
5. **Lock length drives APY a lot.** Today a 1-day lock earns 0.58% base APY, 90 days earns 7.25%
   and 48 months earns 47.49%. So restaking Link rewards with the minimum 90-day lock earns far
   less than a long lock. So the bot always asks the user to choose the lock.
6. **Only the staking address can claim or restake.** Every function acts on `msg.sender`'s own
   positions. There is no operator or "claim on behalf" role. This is why Auto mode works through
   a permission signed by the staking address (see [safety-model.md](safety-model.md)).

## Time units

| Unit | Value | Used for |
|---|---|---|
| Era | 1,800 Base blocks. About 6 minutes since Base moved to 0.2-second blocks in November 2026 (about 1 hour before that). Era 21,347 on 10 Dec 2026 | Unstake and reclaim waits, HyperNode activation |
| Month | Exactly 30 days, in the contracts | ICN Link reward curve, lock limits |
| Lock unit | 1 day | ICNT locks must be a whole number of days, from 1 day to 48 months (1,440 days) |

## 1. ICN Links staked to HyperNodes or ScalerNodes

**Staking.** `batchStakeLink(nodeType, nodeId, sortedLinkIds)` takes `nodeType` 0 = ScalerNode or
1 = HyperNode, and up to 100 Links per transaction. The Links stay in the owner's wallet: the
contract only checks ownership and marks them as staked. Each call creates one "stake", stored per
owner and node type and addressed by `stakeIndex`. A HyperNode takes at most 400 Links and a
ScalerNode at most 2,000.

**How rewards accrue.** Rewards depend on time alone. They follow a 48-month cumulative curve that
started on 3 Jul 2025 (read from the ICN Link contract), so 10 Dec 2026 is month 17 of 48:
- 15% of a Link's rewards is a one-time fixed reward (ICN's docs call it the month-0 share). It is
  claimed separately with `claimFixedRewards(sortedLinkIds)` and paid straight to the wallet.
- The rest accrues along the curve while the Link is staked. Within a month it accrues linearly.
- In the live code, a Link's reward does not depend on the node's uptime or performance. The docs
  say missed monitoring reduces rewards and that a Link's term can be cut, but the live ICN Link
  contract has no function that shortens a term (`decreasedTime` is never written).
- Time spent unstaked is lost for good. A new stake earns from its own start time.

**Reading what's owed.** `getPendingRewards(owner, stakeIndex, nodeType)` returns the claimable
amount, and `getPendingRewardClaims(stakeId)` lists the claims already made with their unlock
times. `getStakedLinksBatch(owner, nodeType, stakeIndex)` returns the stake itself: its Links, start
time, node and unstake status.

**Claim and withdraw (the Console flow).**
1. `claimRewards(stakeIndex, nodeType)` or `batchClaimRewards(...)` turns pending rewards into a
   claim that can be withdrawn after **90 days** (`getMinWaitPeriodForClaimsWithdrawal`).
2. After 90 days, `withdrawRewards(stakeIndex, nodeType, claimIndex)` sends the ICNT to the wallet.
3. To restake, use the ICNT staking flow in section 2.

**Restake without waiting.** `batchDelegateRewards(stakeIndexes, nodeTypes, claimIndexes, nodeId,
lockDuration)` takes one or more claims, locked or not, and stakes the total as ICNT on ScalerNode
`nodeId`. The ICNT comes straight from the reward reserve and never passes through the wallet, so no
token approval is needed. Rules from the code:
- **Lock length.** The lock is `max(lockDuration, the longest remaining lock among the claims)`. It
  must still come out as a whole number of days. In practice, pass a whole number of days that is at
  least the longest remaining claim lock, or the transaction reverts. A claim made seconds earlier
  needs a lock of 90 days or more.
- **Input order.** The arrays must be sorted in descending order by node type, then stake index,
  then claim index. At most 1,000 claims fit in one call.
- **Index shifts.** Claims and stakes are deleted by swapping in the last item. Indexes change after
  every withdraw or delegate, so read them fresh right before each transaction.

**Unstake.**
1. `batchUnstakeLink(nodeType, stakeIndex)` is allowed one day after staking. It claims pending
   rewards automatically, and rewards stop immediately.
2. After **2 eras**, `completeUnstaking(nodeType, stakeIndex)` frees the Links.

## 2. ICNT staked to ScalerNodes (delegation)

**Staking.** First call `approve(proxy, amount)` on ICNT. Then call
`delegateCollateral(nodeId, amount, lockSeconds)`. The node must be a validated ScalerNode. Each
call creates a new delegation, addressed by `lockedDelegationIndex`, with its own lock end and its
own APY scaling factor, which are fixed when it's created. Inside it, a node delegation (addressed
by `nodeDelegationIndex`) holds the amount on that node.

**How rewards accrue.** Rewards accrue every second and have two parts:
1. **Base APY.** `maxApy(collateralization) × scalingFactor(lock)`.
   - `maxApy` falls as more of the 700M ICNT supply is staked. Today 3.71M ICNT is staked (0.53%),
     so `maxApy` is 83.52%.
   - The scaling factor rises with lock length. It is fixed per delegation, but `maxApy` moves for
     everyone as total stake changes.

   | Lock | 1 day | 30 days | 90 days | 6 months | 12 months | 24 months | 48 months |
   |---|---|---|---|---|---|---|---|
   | Base APY today | 0.58% | 2.89% | 7.25% | 12.92% | 21.93% | 34.13% | 47.49% |

2. **Node reward share.** The node earns capacity rewards and booking (utilization) rewards. The
   operator's `nodeRewardShare` of these goes to the node's delegators, split per ICNT staked. The
   operator sets the share and can change it. **On 10 Dec 2026 it was 0% on all 225 ScalerNodes**,
   checked two ways: the stored share, and a one-day simulation of `unclaimedHpRewards`. So today
   the node doesn't change a staker's return; only the lock does. Node data comes from the registry
   getters (`getScalerNode`); `packages/core/src/nodes.ts` reads all nodes and measures the share.

   Node statuses (`getProtocolScalerNodeStatus`): **Booked** = a customer rents some of its capacity;
   **Active** = validated, in a cluster and fully collateralised, not rented yet; **Registered** = not
   ready; **Offboarded** = rejected. `delegateCollateral` accepts any validated node.

**Reading what's owed.**
- `unclaimedDelegationRewards(owner, lockedDelegationIndex, nodeDelegationIndex)` returns rewards
  not yet claimed.
- `getDelegations(owner)` returns all positions.
- `getPendingDelegatorRewardsClaims(owner)` returns claims already started.

**Claim.**
1. `initiateDelegationRewardsClaim(lockedIdx, nodeIdx)`, or the batch version, creates a pending
   claim.
2. `claimDelegationRewards(claimIndex)` pays it to the wallet. The wait between the two is
   **0 seconds** today (`getAllowRewardClaimDelayAfterStakingInSeconds`), so both can run in back-to-back blocks.

**Restake.** Claim (2 transactions), then approve and `delegateCollateral` (2 more). That's 4
transactions in all. The approve can be a standing allowance to the proxy. The one-step
`delegateUnclaimedRewards` is in the verified code but not routed by the live proxy, so it cannot be
called.

**Unstake, move or withdraw.**
1. `undelegateCollateral(lockedIdx, nodeIdx)` is allowed one day after staking. It turns unclaimed
   rewards into a pending claim, and rewards on that amount stop immediately.
2. After **2 eras**, `reclaimUndelegatedCollateral(lockedIdx, nodeIdx)` returns the amount to that
   delegation's free balance (`availableLockedTokens`).
3. From there you have two options:
   - **Move to another node:** `delegateLockedCollateral(nodeId, amount, lockedIdx)`. This keeps the
     original lock end and APY factor.
   - **Withdraw:** once the lock has ended, `withdrawUnlockedDelegatedTokens(lockedIdx, amount)`.
     ICNT still staked on a node can't be withdrawn without undelegating first, even after the lock
     ends.

**Slashing.** In the live code read on 10 Dec 2026, `slashScalerNode` takes only the node
operator's own collateral, and delegators' ICNT is not touched. ICN's docs say delegated ICNT stays
at risk and withdrawals are subject to slashing penalties, so treat slashing as possible: ICN can
upgrade the contract.

## What things cost

| Action | Rewards lost | Other cost |
|---|---|---|
| Claim (either type) | None | Gas (cents on Base) |
| Leave rewards unclaimed | No compounding | — |
| Restake Link rewards via `batchDelegateRewards` | None | New ICNT locked for at least the claim's remaining wait (up to 90 days). A short lock earns a low APY. |
| Restake ICNT rewards (claim, then stake) | None | 4 transactions, and the user must choose a lock |
| Move ICNT to another node | About 2 eras (about 12 minutes) of rewards on that amount | 3 transactions |
| Unstake Links | Rewards stop at the request, plus 2 eras before Links are free | Time unstaked is never earned back |

## How the bot uses this

- **Reading.** Everything above can be read for any address with view calls, so watching needs no
  keys. "Claimable" in the Console maps to `getPendingRewards` for Links and
  `unclaimedDelegationRewards` for ICNT. "Awaiting withdrawal" maps to claims whose unlock time
  hasn't passed.
- **Restaking Link rewards.** The bot claims, then calls `batchDelegateRewards`, with the lock the
  user chose. It bundles claims into one call to keep the number of new positions down, and
  re-reads indexes right before sending.
- **Positions add up.** Every restake creates a new ICNT position, and every later claim pays gas
  for each one. That's why, with several nodes, the bot by default puts each restake on one node,
  taking turns (see the README).
- **Auto mode.** Because only the staker can act, the bot's helper key acts through the staking
  address itself: the address is a MetaMask smart account (EIP-7702), so nothing has to be unstaked
  or moved. See [safety-model.md](safety-model.md).

## Where the docs and the live code differ

- The docs say missed HyperNode monitoring reduces Link rewards and can shorten a Link's term. In
  the live code neither happens: rewards depend on time alone, and nothing can shorten a term.
- The docs say staked Links are slashed when a HyperNode misbehaves. The live slashing only takes
  ScalerNode operator collateral.
- The docs show only the claim, wait, withdraw, stake path for Link rewards. The code also allows
  restaking a locked claim directly.
- The docs say delegated ICNT stays at risk of slashing. The live slashing doesn't touch it (see
  "Slashing" above).

## Checks

Checked against live Base state where possible:

- [x] `batchDelegateRewards` on a still-locked claim succeeds with a 90-day lock. One hour after the
      claim, a 30-day lock reverts with `LockupDurationNotAllowed`. In the same block as the claim, any
      lock up to 90 days becomes exactly 90 days and succeeds. Confirmed by `npm run simulate-smart-wallet`.
- [x] `delegateUnclaimedRewards` reverts through the proxy with `InvalidSelector()`. Confirmed
      with a read-only `eth_call` on 10 Dec 2026.
- [ ] The reward numbers for a real wallet's positions match what the ICN Console shows.
