import { createWalletClient, http, keccak256, type Hex } from "viem";
import { base } from "viem/chains";
import type { AutoServiceDeps } from "./auto-service.ts";

/**
 * Signs the helper's transaction locally first, so its hash (and the signed bytes) can be saved
 * before anything goes out. broadcast() then sends exactly those bytes.
 */
export function helperTransactions(rpcUrl: string | undefined): AutoServiceDeps["prepareTransaction"] {
  return async (helper, tx) => {
    const wallet = createWalletClient({ account: helper, chain: base, transport: http(rpcUrl || undefined) });
    const request = await wallet.prepareTransactionRequest({ ...tx, value: 0n });
    const raw = await wallet.signTransaction(request);
    return {
      nonce: request.nonce,
      hash: keccak256(raw),
      raw,
      broadcast: () => wallet.sendRawTransaction({ serializedTransaction: raw }),
    };
  };
}

/** Sends already-signed bytes again (for a transaction the network dropped). */
export function rawSender(rpcUrl: string | undefined): (raw: Hex) => Promise<Hex> {
  const wallet = createWalletClient({ chain: base, transport: http(rpcUrl || undefined) });
  return (raw) => wallet.sendRawTransaction({ serializedTransaction: raw });
}
