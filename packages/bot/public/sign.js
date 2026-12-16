// Approve-mode signing page. Plain browser JavaScript, no dependencies, no build step.
// It only ever asks the wallet to send calls it has checked against the allow-list below.
"use strict";

const BASE_CHAIN_HEX = "0x2105"; // 8453
const ICN_PROXY = "0x9131f272d9eaa4bec30eb4254c78b50df7bc8791";
const ICNT = "0xe0cd4cacddcbf4f36e845407ce53e87717b6601d";
// ICN functions a restake may use: claim and stake only.
const ICN_SELECTORS = new Set([
  "0x49478ccd", // claimRewards(uint256,uint8)
  "0x55b5a244", // batchClaimRewards(uint256[],uint8[])
  "0x90bd45bd", // batchDelegateRewards(uint256[],uint8[],uint256[],uint256,uint256)
  "0x1deef3d5", // claimFixedRewards(uint256[])
  "0x687a8506", // initiateDelegationRewardsClaim(uint256,uint256)
  "0x96e580c0", // batchInitiateDelegationRewardsClaim(uint256[],uint256[])
  "0x793c45ce", // claimDelegationRewards(uint256)
  "0xb7f16898", // delegateCollateral(uint256,uint256,uint256)
]);
const APPROVE = "0x095ea7b3"; // approve(address,uint256), only with the ICN proxy as spender
// Cancelling an Auto mode permission: MetaMask's DelegationManager, disableDelegation only.
const DELEGATION_MANAGER = "0xdb9b1e94b5b69df7e401ddbede43491141047db3";
const DISABLE_DELEGATION = "0x49934047";

const $ = (id) => document.getElementById(id);
const id = location.pathname.split("/").pop();
let request = null;
let account = null;
// The wallet the user picked: { provider, name }. Wallets announce themselves (EIP-6963).
let chosen = null;
const wallets = new Map();
let ready = false; // true once the request is loaded and allowed

function setStatus(text, kind) {
  const el = $("status");
  el.textContent = text;
  el.className = kind || "";
}

function isAllowed(call) {
  const to = String(call.to).toLowerCase();
  const data = String(call.data).toLowerCase();
  if (!/^0x[0-9a-f]*$/.test(data) || data.length < 10) return false;
  const selector = data.slice(0, 10);
  if (to === ICN_PROXY) return ICN_SELECTORS.has(selector);
  if (to === ICNT && selector === APPROVE) return data.slice(10, 74) === ICN_PROXY.slice(2).padStart(64, "0");
  if (to === DELEGATION_MANAGER) return selector === DISABLE_DELEGATION;
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The page title says what this request is: a restake, cancelling Auto mode, or the ICNT budget.
function headingFor(body) {
  if (body.kind === "revoke") return "Cancel the Auto mode permission";
  const onlyApprovals = body.calls.length > 0
    && body.calls.every((c) => String(c.to).toLowerCase() === ICNT && String(c.data).toLowerCase().startsWith(APPROVE));
  return onlyApprovals ? "Set the ICNT budget" : "Approve restake";
}

// Shown if the wallet hasn't answered after 10 seconds: its request is often waiting in the popup.
const WAITING_HINT = "Still waiting for your wallet. Click its icon in the browser toolbar: the request is often waiting there.";

async function load() {
  const res = await fetch(`/api/requests/${encodeURIComponent(id)}`);
  const body = await res.json();
  if (!res.ok) return setStatus(body.error || "This link can't be used.", "bad");
  request = body;
  $("summary").textContent = body.summary;
  $("wallet").textContent = body.address;
  $("expires").textContent = new Date(body.expiresAt * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  $("before-address").textContent = `${body.address.slice(0, 6)}…${body.address.slice(-4)}`;
  $("heading").textContent = headingFor(body);
  document.title = `ICN Restake Bot · ${headingFor(body)}`;
  for (const call of body.calls) {
    const li = document.createElement("li");
    li.textContent = call.label;
    $("steps").appendChild(li);
  }
  $("request").hidden = false;
  if (!body.calls.every(isAllowed)) {
    return setStatus("This request contains a call this page doesn't allow, so it won't be sent.", "bad");
  }
  if (!body.simulation.ok) {
    $("simulation").className = "bad";
    $("simulation").textContent = `A test run on Base just failed: ${body.simulation.failure}. Ask the bot for a fresh /restake.`;
    return;
  }
  $("simulation").className = "ok";
  $("simulation").textContent = "A test run on current Base state just passed.";
  ready = true;
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  setTimeout(renderWallets, 400); // give wallets a moment to announce themselves
}

// --- Wallet choice (EIP-6963), with window.ethereum as a fallback ------------------------------

window.addEventListener("eip6963:announceProvider", (event) => {
  const { info, provider } = event.detail || {};
  if (!info || !provider || !info.rdns || wallets.has(info.rdns)) return;
  wallets.set(info.rdns, { info, provider });
  renderWallets();
});

function renderWallets() {
  if (!ready || chosen) return;
  const box = $("wallets");
  box.textContent = "";
  const list = [...wallets.values()];
  if (list.length === 0 && window.ethereum) list.push({ info: { name: "your wallet", rdns: "injected" }, provider: window.ethereum });
  if (list.length === 0) {
    return setStatus("No wallet found in this browser. Open this link in the browser where your wallet is installed.", "bad");
  }
  if (/No wallet found/.test($("status").textContent)) setStatus("");
  for (const w of list) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `Connect ${w.info.name}`;
    button.addEventListener("click", () => connect(w));
    box.appendChild(button);
  }
  if (list.length > 1) setStatus("Pick the wallet that holds this address.");
}

async function connect(w) {
  const name = w.info.name;
  for (const b of $("wallets").querySelectorAll("button")) b.disabled = true;
  setStatus(`Waiting for ${name}…`);
  const hint = setTimeout(() => setStatus(WAITING_HINT), 10000);
  try {
    const accounts = await w.provider.request({ method: "eth_requestAccounts" });
    account = accounts.find((a) => a.toLowerCase() === request.address.toLowerCase());
    if (!account) throw new Error(`Switch ${name} to ${request.address} and connect again.`);
    if ((await w.provider.request({ method: "eth_chainId" })) !== BASE_CHAIN_HEX) {
      await w.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: BASE_CHAIN_HEX }] });
    }
  } catch (err) {
    clearTimeout(hint);
    for (const b of $("wallets").querySelectorAll("button")) b.disabled = false;
    return setStatus(err && err.message ? err.message : `${name} didn't connect.`, "bad");
  }
  clearTimeout(hint);
  chosen = { provider: w.provider, name };
  $("wallets").hidden = true;
  $("approve").textContent = `Approve in ${name}`;
  $("approve").hidden = false;
  $("switch").hidden = false;
  setStatus(`Connected with ${name}. Review the steps, then approve.`);
}

function switchWallet() {
  chosen = null;
  account = null;
  $("approve").hidden = true;
  $("switch").hidden = true;
  $("wallets").hidden = false;
  setStatus("");
  renderWallets();
}

async function waitForReceipt(eth, hash) {
  for (let i = 0; i < 150; i++) {
    const r = await eth.request({ method: "eth_getTransactionReceipt", params: [hash] });
    if (r) return r;
    await sleep(2000);
  }
  throw new Error("The transaction wasn't confirmed within 5 minutes.");
}

async function supportsBatch(eth) {
  try {
    const caps = await eth.request({ method: "wallet_getCapabilities", params: [account, [BASE_CHAIN_HEX]] });
    const status = caps && caps[BASE_CHAIN_HEX] && caps[BASE_CHAIN_HEX].atomic && caps[BASE_CHAIN_HEX].atomic.status;
    return status === "supported" || status === "ready";
  } catch {
    return false;
  }
}

// Right before each send: the wallet may have been switched to another network since connecting.
async function requireBase(eth, name) {
  if ((await eth.request({ method: "eth_chainId" })) !== BASE_CHAIN_HEX) {
    throw new Error(`${name} is no longer on Base. Switch it back to Base and press the button again.`);
  }
}

async function approve() {
  if (!chosen) return;
  const eth = chosen.provider, name = chosen.name;
  $("approve").disabled = true;
  $("switch").disabled = true;
  const calls = request.calls.map((c) => ({ to: c.to, data: c.data, value: "0x0" }));
  const hashes = [];
  let batchSubmitted = false;
  try {
    if (await supportsBatch(eth)) {
      await requireBase(eth, name);
      setStatus(`Approve the batch in ${name}…`);
      const sent = await eth.request({
        method: "wallet_sendCalls",
        params: [{ version: "2.0.0", chainId: BASE_CHAIN_HEX, from: account, atomicRequired: true, calls }],
      });
      batchSubmitted = true;
      setStatus("Sent. Waiting for Base to confirm…");
      for (let i = 0; i < 150; i++) {
        const st = await eth.request({ method: "wallet_getCallsStatus", params: [sent.id] });
        if (st.status >= 400) throw new Error(`${name} reports the batch failed.`);
        if (st.status === 200) {
          for (const r of st.receipts || []) hashes.push(r.transactionHash);
          break;
        }
        await sleep(2000);
      }
      if (hashes.length === 0) throw new Error("The batch wasn't confirmed within 5 minutes.");
    } else {
      // One transaction per step; each waits for the previous, since later steps depend on it.
      for (let i = 0; i < calls.length; i++) {
        setStatus(`Approve step ${i + 1} of ${calls.length} in ${name}…`);
        await requireBase(eth, name);
        const hash = await eth.request({ method: "eth_sendTransaction", params: [{ from: account, ...calls[i], chainId: BASE_CHAIN_HEX }] });
        hashes.push(hash);
        setStatus(`Step ${i + 1} sent. Waiting for Base to confirm…`);
        const receipt = await waitForReceipt(eth, hash);
        if (receipt.status !== "0x1") throw new Error(`Step ${i + 1} failed on chain.`);
      }
    }
  } catch (err) {
    if (hashes.length > 0 || batchSubmitted) {
      // Never replay earlier steps after a partial send or an unresolved wallet batch.
      if (hashes.length > 0) await report(hashes);
      return setStatus("Some steps may already have gone through. Check your wallet history before requesting a new link. " +
        (err && err.message ? err.message : ""), "bad");
    }
    $("approve").disabled = false;
    $("switch").disabled = false;
    return setStatus(err && err.message ? err.message : `${name} didn't send the transaction.`, "bad");
  }
  if (!(await report(hashes))) {
    return setStatus("Your wallet sent the transactions, but the bot did not acknowledge them. Check your wallet history before requesting a new link.", "bad");
  }
  setStatus("Done. The bot will confirm in Telegram. You can close this tab.", "ok");
  $("approve").hidden = true;
  $("switch").hidden = true;
}

async function report(hashes) {
  const response = await fetch(`/api/requests/${encodeURIComponent(id)}/sent`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ txHashes: hashes }),
  }).catch(() => undefined);
  return response?.ok === true;
}

$("switch").addEventListener("click", switchWallet);
$("approve").addEventListener("click", approve);
load().catch(() => setStatus("Couldn't reach the toolkit. Is the bot running?", "bad"));
