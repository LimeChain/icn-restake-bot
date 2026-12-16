/**
 * Approve mode's signing page, served on this machine only (127.0.0.1).
 *
 * The bot prepares a restake, simulates it, and stores it as a sign request with a random id. The
 * user opens /sign/<id> in the browser where MetaMask runs. The page shows what will happen, and
 * MetaMask asks the user to approve. The toolkit never sees or holds a key. Afterwards the page
 * reports the transaction hashes here; the server checks them on chain and the bot reports back.
 *
 * Hardening:
 * - Listens on 127.0.0.1 only, and refuses any request whose Host isn't this server
 *   (DNS-rebinding protection) or whose POST Origin isn't this server.
 * - Request ids are 128-bit random, expire (30 minutes, 12 hours for scheduled restakes) and can be used once.
 * - The calls are re-simulated each time the page loads; the page refuses to send if that fails.
 * - The page itself only allows calls to the ICN proxy, ICNT approve-to-proxy and cancelling an
 *   Auto mode permission (see sign.js).
 *
 * Auto mode setup (/auto/<id>, auto.html): the page asks a wallet that allows it (Rabby, Brave
 * Wallet) to sign the permission. The bot built the permission; the page only returns the
 * signature, which the bot checks against the stored permission before turning Auto mode on.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { getAddress, isHash, type Address, type Hex } from "viem";
import { BASE_CHAIN_ID, stakesFromLogs, type IcnClient, type NewStake } from "@icn-agent-toolkit/core";
import { simulateCalls } from "@icn-agent-toolkit/restaker";
import type { SignRequest, Store } from "./store.ts";

export interface SignServerOptions {
  store: Store;
  client: IcnClient;
  port: number;
  /** Called once the reported transactions are checked on chain. */
  onFinished: (request: SignRequest, outcome: SignOutcome) => Promise<void>;
  log?: (message: string) => void;
  now?: () => number;
  /** Auto mode setup: what the page shows and the wallet signs, for "grant" requests. */
  describeSetup?: (request: SignRequest) => Record<string, unknown> | undefined;
  /** Auto mode setup: the bot's gas account balance, so the page can show the last step. Read-only. */
  gasStatus?: (request: SignRequest) => Promise<{ helper: string; balance: string; enough: boolean; suggested: string } | undefined>;
  /** The page couldn't start (for example, the port is taken). The bot keeps running without it. */
  onListenError?: (message: string) => void;
  /** Auto mode setup: checks the wallet's signature and turns Auto mode on. */
  onSignature?: (request: SignRequest, signature: string) => Promise<{ ok: true; notificationFailed?: boolean } | { ok: false; error: string }>;
}

export interface SignOutcome {
  ok: boolean;
  txHashes: Hex[];
  problem?: string;
  /** New stakes the transactions created, read from their receipts. */
  stakes: NewStake[];
}

const PUBLIC_DIR = path.resolve(import.meta.dirname, "../public");
const MAX_BODY = 4_096;
const ID_PATTERN = /^[0-9a-f]{32}$/;

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

export function signUrl(port: number, id: string): string {
  return `http://127.0.0.1:${port}/sign/${id}`;
}

export function autoSetupUrl(port: number, id: string): string {
  return `http://127.0.0.1:${port}/auto/${id}`;
}

const STATIC_FILES: Record<string, string> = {
  "/sign.js": "text/javascript; charset=utf-8",
  "/auto.js": "text/javascript; charset=utf-8",
  "/sign.css": "text/css; charset=utf-8",
};

export function startSignServer(opts: SignServerOptions): Server {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));

  const send = (res: ServerResponse, status: number, body: string, type: string) => {
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, body: unknown) => send(res, status, JSON.stringify(body), "application/json");

  async function readBody(req: IncomingMessage): Promise<unknown> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new Error("body too large");
      chunks.push(chunk as Buffer);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  async function verify(request: SignRequest, txHashes: Hex[]): Promise<void> {
    const owner = getAddress(request.address);
    let problem: string | undefined;
    const stakes: NewStake[] = [];
    const seen = new Set<string>();
    for (const hash of txHashes) {
      // The transactions must be new and belong to this request: not reported twice, not
      // reported for another request, and not mined before this request was made.
      if (seen.has(hash.toLowerCase())) problem = `transaction ${hash} was reported twice`;
      else if (opts.store.txHashUsedElsewhere(hash, request.id)) problem = `transaction ${hash} was already reported for another request`;
      if (problem) break;
      seen.add(hash.toLowerCase());
      try {
        // checkReplacement off: only the reported transaction itself counts, never a replacement.
        const receipt = await opts.client.waitForTransactionReceipt({ hash, timeout: 180_000, checkReplacement: false });
        if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) {
          problem = "the receipt belongs to a different transaction. Check the original in your wallet";
          break;
        }
        const block = await opts.client.getBlock({ blockNumber: receipt.blockNumber });
        if (getAddress(receipt.from) !== owner) problem = `transaction ${hash} was not sent from the watched wallet`;
        else if (receipt.status !== "success") problem = `transaction ${hash} failed on chain`;
        // A couple of minutes' slack for this computer's clock.
        else if (Number(block.timestamp) < request.createdAt - 120) problem = `transaction ${hash} is older than this request`;
        else stakes.push(...stakesFromLogs(receipt.logs ?? [], owner));
      } catch {
        problem = `transaction ${hash} was not found on Base within 3 minutes`;
      }
      if (problem) break;
    }
    // Confirm a restake by its effect: a successful transaction from the wallet isn't enough.
    if (!problem && request.kind === "restake" && stakes.length === 0) {
      problem = "the transactions went through, but none of them staked anything, so this restake isn't counted";
    }
    const ok = !problem;
    opts.store.updateSignRequest(request.id, ok ? "done" : "failed");
    opts.store.logAction({
      chatId: request.chatId, address: request.address, kind: ok ? "approve-restake" : "approve-restake-failed",
      detail: problem ?? request.summary, txHash: txHashes.join(","),
    });
    await opts.onFinished(request, { ok, txHashes, problem, stakes });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const port = (server.address() as AddressInfo).port;
    if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) {
      return send(res, 421, "Wrong host", "text/plain");
    }
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const parts = url.pathname.split("/").filter(Boolean);

    if (req.method === "GET" && (parts[0] === "sign" || parts[0] === "auto") && parts.length === 2) {
      return send(res, 200, await readFile(path.join(PUBLIC_DIR, `${parts[0]}.html`), "utf8"), "text/html; charset=utf-8");
    }
    if (req.method === "GET" && STATIC_FILES[url.pathname]) {
      return send(res, 200, await readFile(path.join(PUBLIC_DIR, url.pathname.slice(1)), "utf8"), STATIC_FILES[url.pathname]!);
    }
    if (parts[0] !== "api" || parts[1] !== "requests" || !ID_PATTERN.test(parts[2] ?? "")) return send(res, 404, "Not found", "text/plain");

    const request = opts.store.getSignRequest(parts[2]!);
    if (!request) return json(res, 404, { error: "This link isn't valid. Ask the bot for a new one with /restake." });

    if (req.method === "GET" && parts.length === 3) {
      // A setup link that was already signed stays readable, so reopening it shows what's left
      // (usually the gas). It offers nothing to sign or send: no calls, no simulation.
      if (request.kind === "grant" && (request.status !== "open" || now() > request.expiresAt)) {
        const setup = opts.describeSetup?.(request);
        if (setup && setup.grantStatus !== "pending") {
          return json(res, 200, {
            kind: request.kind, address: getAddress(request.address), chainId: BASE_CHAIN_ID, summary: request.summary,
            calls: [], expiresAt: request.expiresAt, simulation: { ok: true, failure: null }, setup, used: true,
            budgetSent: request.calls.length === 0 || request.status !== "open",
          });
        }
      }
      // A setup whose budget step went through but whose signature never reached the bot (tab
      // closed, error): it can still be signed until the link expires, with nothing left to send.
      const budgetSent = request.kind === "grant" && (request.status === "sent" || request.status === "done");
      if (request.status !== "open" && !budgetSent) return json(res, 409, { error: "This request was already used." });
      if (now() > request.expiresAt) return json(res, 410, { error: "This link has expired. Ask the bot for a new one with /restake." });
      const calls = budgetSent ? [] : request.calls;
      // Simulate again: state may have moved since the bot prepared the request.
      const sim = calls.length === 0
        ? { ok: true, failure: undefined }
        : await simulateCalls(opts.client, getAddress(request.address), calls as { to: Address; data: Hex; label: string }[]);
      const setup = request.kind === "grant" ? opts.describeSetup?.(request) : undefined;
      if (request.kind === "grant" && !setup) return json(res, 404, { error: "This setup link isn't valid any more. Send /auto setup for a new one." });
      return json(res, 200, {
        kind: request.kind,
        address: getAddress(request.address),
        chainId: BASE_CHAIN_ID,
        summary: request.summary,
        calls,
        expiresAt: request.expiresAt,
        simulation: { ok: sim.ok, failure: sim.failure ?? null },
        ...(setup ? { setup } : {}),
        ...(budgetSent ? { budgetSent: true } : {}),
      });
    }

    // Read-only, and still answers after the link is used or expired: the page polls it until the
    // gas account has ETH, which usually happens after the signature and the budget step.
    if (req.method === "GET" && parts[3] === "gas" && parts.length === 4) {
      if (request.kind !== "grant" || !opts.gasStatus) return json(res, 404, { error: "Not an Auto mode setup" });
      const gas = await opts.gasStatus(request).catch(() => undefined);
      return gas ? json(res, 200, gas) : json(res, 404, { error: "Not an Auto mode setup" });
    }

    if (req.method === "POST" && parts[3] === "signature" && parts.length === 4) {
      if (req.headers.origin !== `http://${req.headers.host}`) return json(res, 403, { error: "Wrong origin" });
      if (request.kind !== "grant" || !opts.onSignature) return json(res, 404, { error: "Not an Auto mode setup" });
      let body: { signature?: unknown };
      try {
        body = (await readBody(req)) as { signature?: unknown };
      } catch {
        return json(res, 400, { error: "Bad request" });
      }
      if (typeof body.signature !== "string" || body.signature.length > 200) return json(res, 400, { error: "Expected a signature" });
      const result = await opts.onSignature(request, body.signature);
      return json(res, result.ok ? 200 : 409, result);
    }

    if (req.method === "POST" && parts[3] === "sent" && parts.length === 4) {
      if (req.headers.origin !== `http://${req.headers.host}`) return json(res, 403, { error: "Wrong origin" });
      let body: { txHashes?: unknown };
      try {
        body = (await readBody(req)) as { txHashes?: unknown };
      } catch {
        return json(res, 400, { error: "Bad request" });
      }
      const hashes = Array.isArray(body.txHashes) ? body.txHashes : [];
      if (hashes.length === 0 || hashes.length > 20 || !hashes.every((h) => typeof h === "string" && isHash(h))) {
        return json(res, 400, { error: "Expected transaction hashes" });
      }
      if (now() > request.expiresAt) return json(res, 410, { error: "This link has expired, so the bot won't confirm transactions for it. Send the command again for a new link." });
      if (!opts.store.updateSignRequest(request.id, "sent", hashes as string[])) return json(res, 409, { error: "This request was already used." });
      json(res, 202, { ok: true });
      void verify(request, hashes as Hex[]).catch((err: unknown) => log(`verify failed: ${String(err)}`));
      return;
    }
    return send(res, 405, "Method not allowed", "text/plain");
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      log(`sign server error: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) json(res, 500, { error: "Something went wrong. Try again." });
    });
  });
  // Without this a taken port would crash the whole bot (and a background service would keep
  // restarting it), while whatever holds the port answers at the address users trust.
  server.on("error", (err: NodeJS.ErrnoException) => {
    const message = err.code === "EADDRINUSE"
      ? `port ${opts.port} is already used by another program`
      : err.code === "EACCES" ? `this account may not use port ${opts.port}` : err.message;
    log(`signing page couldn't start: ${message}`);
    opts.onListenError?.(message);
  });
  server.listen(opts.port, "127.0.0.1", () => log(`signing page on http://127.0.0.1:${opts.port}`));
  return server;
}
