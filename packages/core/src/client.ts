import { createPublicClient, http } from "viem";
import { base } from "viem/chains";

/**
 * Read-only Base mainnet client. Batches reads through Multicall3 so one wallet snapshot costs a
 * handful of RPC requests. Pass an RPC URL (Alchemy or similar) in production; with none it uses
 * the public Base endpoint, which is rate-limited.
 */
export function createIcnClient(rpcUrl?: string) {
  return createPublicClient({
    chain: base,
    transport: http(rpcUrl || undefined, { retryCount: 3, retryDelay: 500 }),
    batch: { multicall: { wait: 16 } },
  });
}

export type IcnClient = ReturnType<typeof createIcnClient>;
