// Auto mode setup page. Plain browser JavaScript, no dependencies, no build step.
// Step 1 asks the chosen wallet to sign the permission the bot built (eth_signTypedData_v4) and
// hands the signature back to the bot, which checks it. Step 2 (optional) sends one ICNT approve to
// the ICN proxy: the Auto mode budget. Step 3 (if needed) sends a little ETH on Base to the bot's
// gas account, the helper key the permission names. Nothing else is ever sent.
"use strict";

const BASE_CHAIN_HEX = "0x2105"; // 8453
const BASE_CHAIN_ID = 8453;
const ICN_PROXY = "0x9131f272d9eaa4bec30eb4254c78b50df7bc8791";
const ICNT = "0xe0cd4cacddcbf4f36e845407ce53e87717b6601d";
const DELEGATION_MANAGER = "0xdb9b1e94b5b69df7e401ddbede43491141047db3";
const APPROVE = "0x095ea7b3";

const $ = (id) => document.getElementById(id);
const id = location.pathname.split("/").pop();
const wallets = new Map(); // rdns -> { info, provider }
let request = null;
let chosen = null; // { provider, name }
let account = null;
// With a budget step, the signature stays on this page until the budget transaction is confirmed,
// so the bot never holds a signed permission while the wallet's ICNT allowance is above the budget.
let heldSignature = null;
let notificationFailed = false;

function setStatus(text, kind) {
  const el = $("status");
  el.textContent = text;
  el.className = kind || "";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Shown if the wallet hasn't answered after 10 seconds: its request is often waiting in the popup.
const WAITING_HINT = "Still waiting for your wallet. Click its icon in the browser toolbar: the request is often waiting there.";
const lower = (x) => String(x || "").toLowerCase();

function lockText(days) {
  if (days % 360 === 0) return `${days / 360} year${days === 360 ? "" : "s"}`;
  if (days % 30 === 0) return `${days / 30} months`;
  return `${days} days`;
}

// The permission must be exactly what the bot showed in Telegram: this wallet, the helper key,
// MetaMask's DelegationManager on Base.
function typedDataLooksRight(setup, address) {
  const t = setup.typedData;
  return t && t.primaryType === "Delegation"
    && lower(t.domain.verifyingContract) === DELEGATION_MANAGER
    && Number(t.domain.chainId) === BASE_CHAIN_ID
    && lower(t.message.delegator) === lower(address)
    && lower(t.message.delegate) === lower(setup.helper)
    && lower(t.message.delegate) !== lower(address);
}

function budgetCallAllowed(call) {
  const data = lower(call.data);
  return lower(call.to) === ICNT && data.slice(0, 10) === APPROVE && data.slice(10, 74) === ICN_PROXY.slice(2).padStart(64, "0");
}

// --- Wallet discovery (EIP-6963), with window.ethereum as a fallback --------------------------

window.addEventListener("eip6963:announceProvider", (event) => {
  const { info, provider } = event.detail || {};
  if (!info || !provider || wallets.has(info.rdns)) return;
  wallets.set(info.rdns, { info, provider });
  renderWallets();
  if (lastGas && !lastGas.enough) renderGasWallets(lastGas);
});

function renderWallets() {
  const box = $("wallets");
  if (!request || request.setup.grantStatus !== "pending") return;
  box.textContent = "";
  const list = [...wallets.values()];
  if (list.length === 0 && window.ethereum) list.push({ info: { name: "this browser's wallet", rdns: "injected" }, provider: window.ethereum });
  if (list.length === 0) {
    setStatus("No wallet found in this browser. Open the link in the browser where Rabby or Brave Wallet is installed.", "bad");
    return;
  }
  if ($("status").className === "bad" && /No wallet found/.test($("status").textContent)) setStatus("");
  // Rabby and Brave first; MetaMask last and explained.
  const rank = (w) => (/rabby|brave/i.test(w.info.rdns) ? 0 : /metamask/i.test(w.info.rdns) ? 2 : 1);
  for (const w of list.sort((a, b) => rank(a) - rank(b))) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `Sign with ${w.info.name}`;
    if (/metamask/i.test(w.info.rdns)) {
      button.disabled = true;
      button.title = "MetaMask refuses to sign this kind of permission for a site.";
      button.textContent = `${w.info.name} (refuses this signature)`;
    } else if (rank(w) === 1) {
      // Not checked for Auto mode. It may work; the bot verifies any signature before using it.
      button.className = "secondary";
      button.title = "Not tried with Auto mode yet. It is built for Rabby and Brave Wallet.";
      button.textContent = `Sign with ${w.info.name} (not tried yet)`;
    }
    button.addEventListener("click", () => signWith(w.provider, w.info.name));
    box.appendChild(button);
  }
}

// --- Step 1: sign --------------------------------------------------------------------------

async function connect(provider) {
  const accounts = await provider.request({ method: "eth_requestAccounts" });
  const match = accounts.find((a) => lower(a) === lower(request.address));
  if (!match) throw new Error(`Switch the wallet to ${request.address} and try again.`);
  if ((await provider.request({ method: "eth_chainId" })) !== BASE_CHAIN_HEX) {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: BASE_CHAIN_HEX }] });
  }
  return match;
}

async function signWith(provider, name) {
  chosen = { provider, name };
  for (const b of $("wallets").querySelectorAll("button")) b.disabled = true;
  setStatus(`Waiting for ${name}…`);
  const hint = setTimeout(() => setStatus(WAITING_HINT), 10000);
  try {
    account = await connect(provider);
    clearTimeout(hint);
    setStatus(`Approve the signature in ${name}…`);
    const signature = await provider.request({
      method: "eth_signTypedData_v4",
      params: [account, JSON.stringify(request.setup.typedData)],
    });
    if (request.calls.length > 0) {
      heldSignature = signature; // sent to the bot after the budget step
    } else {
      setStatus("Checking the signature…");
      await submitSignature(signature);
    }
  } catch (err) {
    clearTimeout(hint);
    renderWallets();
    return setStatus(err && err.message ? err.message : `${name} didn't sign.`, "bad");
  }
  $("wallets").textContent = "";
  if (request.calls.length === 0) {
    signDone();
    setStatus("");
    return checkGas();
  }
  signDone("✅ 1. Signed in your wallet (the bot receives it after step 2)");
  hadBudgetStep = true;
  setStatus("Signed. Next: the ICNT budget. Auto mode only starts after it.", "ok");
  showBudget();
}

async function submitSignature(signature) {
  const res = await fetch(`/api/requests/${encodeURIComponent(id)}/signature`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ signature }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) throw new Error(body.error || "The bot didn't accept the signature.");
  notificationFailed = !!body.notificationFailed;
}

// --- Step 2: ICNT budget -------------------------------------------------------------------

function showBudget() {
  $("budget-text").textContent = request.calls[0].label + ". It's an ordinary transaction; any wallet with this address can send it, MetaMask included.";
  $("simulation").className = request.simulation.ok ? "ok" : "bad";
  $("simulation").textContent = request.simulation.ok
    ? "A test run on current Base state just passed."
    : `A test run on Base failed: ${request.simulation.failure}`;
  $("budget").disabled = !request.simulation.ok;
  $("budget-step").hidden = false;
}

async function waitForReceipt(provider, hash) {
  for (let i = 0; i < 150; i++) {
    const r = await provider.request({ method: "eth_getTransactionReceipt", params: [hash] });
    if (r) return r;
    await sleep(2000);
  }
  throw new Error("The transaction wasn't confirmed within 5 minutes.");
}

async function sendBudget() {
  const call = request.calls[0];
  if (!budgetCallAllowed(call)) return setStatus("This step isn't an ICNT approve for ICN staking, so it won't be sent.", "bad");
  const provider = chosen ? chosen.provider : window.ethereum;
  if (!provider) return setStatus("No wallet found in this browser.", "bad");
  $("budget").disabled = true;
  try {
    account = account || (await connect(provider));
    // Checked again right before sending: the wallet may have changed network since connecting.
    if ((await provider.request({ method: "eth_chainId" })) !== BASE_CHAIN_HEX) {
      throw new Error("Your wallet is no longer on Base. Switch it back to Base and press the button again.");
    }
    setStatus("Approve the transaction in your wallet…");
    const hash = await provider.request({ method: "eth_sendTransaction", params: [{ from: account, to: call.to, data: call.data, value: "0x0", chainId: BASE_CHAIN_HEX }] });
    setStatus("Sent. Waiting for Base to confirm…");
    const receipt = await waitForReceipt(provider, hash);
    await fetch(`/api/requests/${encodeURIComponent(id)}/sent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txHashes: [hash] }),
    }).catch(() => {});
    if (receipt.status !== "0x1") throw new Error("The transaction failed on chain.");
  } catch (err) {
    $("budget").disabled = false;
    return setStatus(err && err.message ? err.message : "The wallet didn't send the transaction.", "bad");
  }
  budgetDone(request.setup && !request.setup.unlimitedBudget ? request.setup.budget : "");
  if (heldSignature) {
    setStatus("Budget set. Handing the signed permission to the bot…");
    // Right after the budget transaction the bot's node may still report the old allowance.
    let lastError;
    for (let i = 0; i < 4; i++) {
      try {
        await submitSignature(heldSignature);
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        await sleep(3000);
      }
    }
    if (lastError) return setStatus(lastError.message || "The bot didn't accept the signature.", "bad");
    heldSignature = null;
    signDone();
  }
  setStatus("");
  checkGas();
}

// --- Finished steps: a ✅ line instead of their instructions --------------------------------

function signDone(text) {
  $("sign-heading").textContent = text || (notificationFailed
    ? "✅ 1. Permission active. Telegram could not be notified. Check /auto when you reconnect."
    : "✅ 1. Permission signed");
  for (const el of ["sign-text", "before", "wallets"]) $(el).style.display = "none"; // .actions sets display, so hidden alone isn't enough
}

function budgetDone(budget) {
  $("budget-step").hidden = false;
  $("budget-heading").textContent = `✅ 2. ICNT budget set${budget ? `: ${budget}` : ""}`;
  for (const el of ["budget-text", "simulation"]) $(el).style.display = "none";
  $("budget").parentElement.style.display = "none";
}

// --- Step 3: gas for the bot's gas account --------------------------------------------------

let gasTimer;
let hadBudgetStep = false;
let gasSending = false;
let lastGas = null;

/** "0.0005" -> wei, without floating point. */
function ethToWei(text) {
  const [whole, frac = ""] = String(text).split(".");
  return BigInt(whole || "0") * 10n ** 18n + BigInt((frac + "0".repeat(18)).slice(0, 18) || "0");
}

/** One button per wallet in this browser: "Send 0.0005 ETH on Base with Rabby". Any wallet can send ETH. */
function renderGasWallets(gas) {
  const box = $("gas-wallets");
  if (gasSending) return;
  box.textContent = "";
  const list = [...wallets.values()];
  if (list.length === 0 && window.ethereum) list.push({ info: { name: "your wallet", rdns: "injected" }, provider: window.ethereum });
  if (chosen) list.sort((a, b) => (a.provider === chosen.provider ? -1 : b.provider === chosen.provider ? 1 : 0));
  for (const [i, w] of list.entries()) {
    const button = document.createElement("button");
    button.type = "button";
    if (i > 0) button.className = "secondary";
    button.textContent = `Send ${gas.suggested} ETH on Base with ${w.info.name}`;
    button.addEventListener("click", () => sendGas(w.provider, w.info.name, gas));
    box.appendChild(button);
  }
  $("gas-send-text").textContent = list.length === 0
    ? "No wallet found in this browser. Send it yourself (below), on Base only."
    : "The button prepares the transfer for you: it switches your wallet to Base, then asks you to approve sending the ETH. Check that your wallet shows Base before you approve.";
}

async function sendGas(provider, name, gas) {
  // The gas account must be the helper key this permission names, nothing else.
  if (!request || lower(gas.helper) !== lower(request.setup.helper)) return setStatus("The gas account doesn't match this permission, so the page won't send to it.", "bad");
  gasSending = true;
  clearTimeout(gasTimer);
  for (const b of $("gas-wallets").querySelectorAll("button")) b.disabled = true;
  const hint = setTimeout(() => setStatus(WAITING_HINT), 10000);
  try {
    setStatus(`Waiting for ${name}…`);
    const accounts = await provider.request({ method: "eth_requestAccounts" });
    const from = accounts.find((a) => lower(a) === lower(request.address)) || accounts[0];
    if (!from) throw new Error(`${name} didn't share an account.`);
    setStatus(`Switching ${name} to Base…`);
    if ((await provider.request({ method: "eth_chainId" })) !== BASE_CHAIN_HEX) {
      await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: BASE_CHAIN_HEX }] });
    }
    // Never send on another network: check again after the switch.
    if ((await provider.request({ method: "eth_chainId" })) !== BASE_CHAIN_HEX) throw new Error(`${name} isn't on Base. Switch it to Base and try again.`);
    setStatus(`Approve sending ${gas.suggested} ETH on Base in ${name}…`);
    const hash = await provider.request({
      method: "eth_sendTransaction",
      params: [{ from, to: gas.helper, value: "0x" + ethToWei(gas.suggested).toString(16), chainId: BASE_CHAIN_HEX }],
    });
    clearTimeout(hint);
    setStatus("Sent. Waiting for Base to confirm…");
    const receipt = await waitForReceipt(provider, hash);
    if (receipt.status !== "0x1") throw new Error("The transfer failed on Base.");
  } catch (err) {
    clearTimeout(hint);
    gasSending = false;
    setStatus(err && err.message ? err.message : `${name} didn't send it.`, "bad");
    return checkGas();
  }
  gasSending = false;
  checkGas();
}
/** Shows the gas step until the bot's gas account has enough ETH, checking every 10 seconds. */
async function checkGas() {
  clearTimeout(gasTimer);
  const res = await fetch(`/api/requests/${encodeURIComponent(id)}/gas`).catch(() => undefined);
  const gas = res && res.ok ? await res.json().catch(() => undefined) : undefined;
  if (!gas) return; // the bot says what's left in Telegram anyway
  lastGas = gas;
  $("gas-heading").textContent = `${hadBudgetStep ? "3" : "2"}. Send gas to the bot's gas account`;
  $("gas-amount").textContent = gas.suggested;
  $("gas-address").textContent = gas.helper;
  if (gas.enough) {
    // Shown only if it was waiting; then it says "Received" instead of disappearing.
    $("gas-heading").textContent = `✅ ${hadBudgetStep ? "3" : "2"}. Gas account funded`;
    for (const el of ["gas-intro", "gas-send-text", "gas-wallets"]) $(el).style.display = "none";
    for (const el of document.querySelectorAll(".gas-manual")) el.style.display = "none";
    $("gas-status").className = "ok";
    $("gas-status").textContent = `Received: the gas account has ${gas.balance} ETH.`;
    return setStatus("Setup complete. Check /auto for your schedule. You can close this tab.", "ok");
  }
  $("gas-step").hidden = false;
  renderGasWallets(gas);
  $("gas-status").className = "";
  $("gas-status").textContent = `The gas account has ${gas.balance} ETH. Waiting for it to arrive… (checks every 10 seconds)`;
  if (!gasSending) setStatus("One step left: send gas to the bot's gas account (below).", "bad");
  gasTimer = setTimeout(checkGas, 10_000);
}

$("gas-copy").addEventListener("click", () => {
  navigator.clipboard.writeText($("gas-address").textContent).then(
    () => { $("gas-copy").textContent = "Copied"; setTimeout(() => { $("gas-copy").textContent = "Copy address"; }, 1500); },
    () => {},
  );
});

// --- Load ----------------------------------------------------------------------------------

async function load() {
  const res = await fetch(`/api/requests/${encodeURIComponent(id)}`);
  const body = await res.json();
  if (!res.ok) return setStatus(body.error || "This link can't be used.", "bad");
  if (body.kind !== "grant" || !body.setup) return setStatus("This link isn't an Auto mode setup.", "bad");
  request = body;
  window.dispatchEvent(new Event("eip6963:requestProvider")); // wallets announce themselves for every step
  const s = body.setup;
  $("summary").textContent = body.summary;
  $("wallet").textContent = body.address;
  $("helper").textContent = s.helper;
  $("until").textContent = new Date(s.validUntil * 1000).toLocaleDateString();
  $("expires").textContent = new Date(body.expiresAt * 1000).toLocaleTimeString();
  $("nodes").textContent = s.nodes.map((n) => `ScalerNode #${n}`).join(", ");
  $("lock").textContent = lockText(s.lockDays);
  $("before-address").textContent = `${body.address.slice(0, 6)}…${body.address.slice(-4)}`;
  if (!s.unlimitedBudget) $("budget-amount").textContent = `, ${s.budget}`;
  if (s.unlimitedBudget) {
    // A link made before setup lowered "approve max": there is no budget limit, so don't claim one.
    $("budget-rule").hidden = true;
    $("budget-warning").hidden = false;
  }
  $("request").hidden = false;
  if (body.used) {
    // A reopened link: nothing to sign or send here, only what's left.
    if (s.grantStatus !== "active") return setStatus("This permission is turned off. Send /auto setup in Telegram for a new one.", "bad");
    if (!body.budgetSent) {
      return setStatus("You've signed the permission, but the ICNT budget step wasn't sent, so Auto mode won't run. Send /auto budget in Telegram for a new link, or /auto revoke if you won't finish.", "bad");
    }
    signDone();
    hadBudgetStep = true;
    budgetDone(s.unlimitedBudget ? "" : s.budget);
    setStatus("");
    return checkGas();
  }
  if (!typedDataLooksRight(s, body.address)) {
    return setStatus("This permission doesn't match this wallet and helper key, so the page won't ask for it.", "bad");
  }
  if (s.grantStatus !== "pending") {
    if (body.calls.length > 0) {
      signDone();
      hadBudgetStep = true;
      setStatus("");
      return showBudget();
    }
    signDone();
    setStatus("");
    return checkGas();
  }
  if (body.budgetSent) {
    // The budget step went through earlier but the signature never reached the bot: sign again.
    hadBudgetStep = true;
    budgetDone(s.unlimitedBudget ? "" : s.budget);
  }
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  setTimeout(renderWallets, 400); // give wallets a moment to announce themselves
}

$("budget").addEventListener("click", sendBudget);
load().catch(() => setStatus("Couldn't reach the toolkit. Is the bot running?", "bad"));
