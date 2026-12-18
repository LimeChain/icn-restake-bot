# ICN contracts on Base

Checked 2026-12-10 at Base block ~68,338,000. The code is in
[`packages/core/src/addresses.ts`](../packages/core/src/addresses.ts) and
[`packages/core/src/abis/`](../packages/core/src/abis/). Run `npm run verify-addresses` to check it
again. The script only reads from the chain.

## Sources

- **Addresses:** ICN's official list, <https://docs.icn.global/icn-protocol-smart-contracts>.
- **Code:** Sourcify. Each contract's published source recompiles to the bytecode deployed on Base
  (status "match"). Only the Treasury proxy is not on Sourcify, and its bytecode is identical to the
  verified ReservePool proxy.
- **Live module addresses:** read from the ICN Protocol proxy's own routing table on-chain. The
  proxy is on the official list.

## Which address to call

| What | Address to send calls to | ABI |
|---|---|---|
| ICNT token | `0xE0Cd4cAcDdcBF4f36e845407CE53E87717b6601d` | `icnTokenAbi` |
| ICN Link NFT | `0xDa24c1F7669bf9b12EAfE5A3967BC9358eE48A12` (ERC-1967 proxy) | `icnLinkAbi` |
| Link staking, Link rewards, ICNT delegation to nodes, HP rewards, eras, node registry, slashing | `0x9131f272d9eAA4BeC30eb4254C78B50Df7bc8791` (ICN Protocol proxy) | the module's ABI |

The ICN Protocol proxy routes each call by its function selector. The proxy looks up which module
handles that selector, then runs the module's code against the proxy's own storage. So you always
call the proxy address with the module's ABI. Never send a transaction to a module address
directly.

## The official list is out of date

Six modules have been upgraded since ICN published its list. The proxy now routes their calls to new
code at these addresses:

| Module | On the official list | Live (routed by the proxy) |
|---|---|---|
| HP Delegation (ICNT staking to nodes) | `0xeD788eF1…66c1` | `0xB81ea0EeceaF09166b559eeaCFA20F9379cB2372` |
| HP Rewards | `0x6EC92B42…2093` | `0xC4377f130Ccd3D6AA15a9E5630312E884A4a2A95` |
| ICN Registry | `0x05C5ab6E…1563` | `0xd6d19E119246FeBc1FaED8B9bc65209D7Bee0063` |
| ICN Registry Getters | `0x9232ede9…e6a0` | `0xB64377C16DeE50705Bb15649eB51a1465376FA75` |
| Slashing | `0x2f9D478d…71EB` | `0x9d42725107ec344Bc9d5BB6d1A8738458BD725b5` |
| Booking Manager | `0x2e38083d…7EB5` | `0x6dBAE222d57A701038DA47043b7D7A9e4bdB677A` |

All six live modules are verified on Sourcify under the same contract names. This does not change
the address we call, because the proxy address is current. It does mean ABIs taken from the listed
addresses would be stale, so the bot takes ABIs from the live modules.

## Facts worth knowing

- **Eras:** one era is 1,800 blocks. Since Base moved to 0.2-second blocks in November 2026 that is
  about 6 minutes (it was about 1 hour at the old 2-second blocks). The era was 21,347 at the time of
  the check. `verify-addresses` prints the current era length in minutes.
- **Restake without the 90-day wait:** ICN Link rewards can be staked straight from a claim that is
  still waiting, using `LinkRewards.batchDelegateRewards`. See [reward-flow.md](reward-flow.md).
- **One function is not live:** `delegateUnclaimedRewards` is in the HP Delegation ABI, but the
  proxy does not route it, so it cannot be called.
- **Upgrades:** ICN can upgrade modules at any time. The proxy admin was
  `0xECeDF82E6EF227A6c9342596756E6b2Bad0916a0` at the time of the check. Run `verify-addresses`
  before every release and before any write feature runs.
