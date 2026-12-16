/**
 * Prints the same status the Telegram bot shows, for any address. Read-only.
 * Usage: npm run status -- 0xYourAddress
 */
import { isAddress } from "viem";
import { createIcnClient, readWalletSnapshot } from "../packages/core/src/index.ts";
import { renderStatus } from "../packages/bot/src/messages.ts";

const address = process.argv[2];
if (!address || !isAddress(address, { strict: false })) {
  console.error("Usage: npm run status -- 0xYourAddress");
  process.exit(1);
}
const html = renderStatus(await readWalletSnapshot(createIcnClient(process.env.BASE_RPC_URL), address), null);
console.log(html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
