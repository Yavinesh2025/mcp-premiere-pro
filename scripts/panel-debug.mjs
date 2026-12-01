#!/usr/bin/env node
// Out-of-band access to the bridge panel through CEP's local debug port (panel/.debug).
// Works even when the pipe bridge itself is down. Development aid only.
//
//   node scripts/panel-debug.mjs status            panel status line + recent activity log
//   node scripts/panel-debug.mjs reload            reload the panel's page (re-reads panel.js from disk)
//   node scripts/panel-debug.mjs eval "<js>"       evaluate JavaScript in the panel
const PORTS = [8872, 8871]; // background instance first, then the visible panel
const [cmd = "status", arg] = process.argv.slice(2);

async function target(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(3000) });
  const list = await res.json();
  return list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
}

function evaluate(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("timed out talking to the panel"));
    }, 8000);
    ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } })));
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      if (msg.result?.exceptionDetails) reject(new Error(msg.result.exceptionDetails.exception?.description || "evaluation failed"));
      else resolve(msg.result?.result?.value);
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("could not open the debug socket"));
    });
  });
}

const STATUS = `JSON.stringify({status: document.getElementById("status").textContent, endpoint: document.getElementById("endpoint").textContent, clients: document.getElementById("clients").textContent, calls: document.getElementById("calls").textContent, last: document.getElementById("last").textContent, log: Array.prototype.slice.call(document.querySelectorAll("#log li"), 0, 12).map(function (li) { return li.textContent; })})`;

let found = false;
for (const port of PORTS) {
  let t;
  try {
    t = await target(port);
  } catch {
    continue;
  }
  if (!t) continue;
  found = true;
  try {
    if (cmd === "status") console.log(`port ${port}:`, JSON.stringify(JSON.parse(await evaluate(t.webSocketDebuggerUrl, STATUS)), null, 2));
    else if (cmd === "reload") {
      await evaluate(t.webSocketDebuggerUrl, "setTimeout(function () { window.location.reload(); }, 50); 'reloading'");
      console.log(`port ${port}: reload requested`);
    } else if (cmd === "eval") console.log(`port ${port}:`, await evaluate(t.webSocketDebuggerUrl, arg || "1"));
    else {
      console.error("usage: panel-debug status | reload | eval <js>");
      process.exit(2);
    }
  } catch (err) {
    console.error(`port ${port}: ${err.message}`);
  }
  if (cmd !== "status") break;
}
if (!found) {
  console.error("No panel debug port answered. Is Premiere running with the panel installed and CEP debug mode on?");
  process.exit(1);
}
