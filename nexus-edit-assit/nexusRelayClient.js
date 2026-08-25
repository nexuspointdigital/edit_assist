/**
 * nexusRelayClient.js — cloud relay polling client for neXus Edit Assist.
 *
 * Polls the nexusRelay Base44 function for pending jobs addressed to this
 * device (identified by pluginAuth's device_token) and executes them the
 * same way local file-mailbox commands are executed — through a caller-
 * supplied runScriptBody function, which wraps every execution in
 * ppro_gate.js's crash-safety queue. That queue is shared process-wide, so
 * relay jobs and file-mailbox jobs are automatically serialized against
 * each other too, not just within themselves — no extra coordination needed.
 *
 * This is what lets neXus Edit Assist work with zero local Companion app,
 * zero local server, zero local port: the plugin only ever makes outbound
 * fetch() calls, which is all UXP's network permission model allows anyway
 * (confirmed: UXP has no local-listener/http.createServer() equivalent).
 */

const pluginAuth = require('./pluginAuth');

const RELAY_URL =
  'https://narrate-story-edit.base44.app/api/apps/699c0d244e3266e46acb244f/functions/nexusRelay';
const POLL_INTERVAL_MS = 2000;

let pollTimer = null;
let lastPollError = null;
let isPolling = false;
let handlers = { start: () => {}, done: () => {}, error: () => {}, log: () => {} };

/** Wire UI callbacks — start(job)/done(job)/error(job)/log(message, level). */
function setHandlers(newHandlers) {
  handlers = { ...handlers, ...newHandlers };
}

async function pollOnce(runScriptBody) {
  if (isPolling) return; // never overlap polls
  const deviceToken = pluginAuth.getDeviceToken();
  if (!deviceToken) return;

  isPolling = true;
  try {
    const res = await fetch(RELAY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'poll', device_token: deviceToken }),
    });
    const data = await res.json().catch(() => ({}));

    // A rejected poll used to look exactly like "no work to do": both returned
    // here in silence. So a revoked token, a 500, or a wrong user produced a
    // panel that said "Relay polling started" and then nothing, for hours,
    // while the dashboard reported the plugin as silent. Say it once, and stop
    // repeating it every two seconds.
    if (!res.ok) {
      const reason = data.error || `relay returned ${res.status}`;
      if (reason !== lastPollError) {
        lastPollError = reason;
        handlers.log(`Relay poll rejected: ${reason}`, 'error');
      }
      return;
    }
    if (lastPollError) {
      handlers.log('Relay poll recovered', 'info');
      lastPollError = null;
    }

    if (!data.job) return;

    const { request_id, script, label } = data.job;
    handlers.start({ request_id, label });

    let completeBody;
    try {
      const result = await runScriptBody(script);
      completeBody = { action: 'complete', device_token: deviceToken, request_id, status: 'done', result };
    } catch (err) {
      completeBody = {
        action: 'complete',
        device_token: deviceToken,
        request_id,
        status: 'error',
        error: err.message,
      };
    }

    let completeRes;
    try {
      completeRes = await fetch(RELAY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(completeBody),
      });
    } catch (err) {
      // Result was computed but never left the device (network drop, or the
      // JSON payload was rejected outright). Surface this loudly instead of
      // letting the job sit stuck at "running" server-side with no trace.
      handlers.error({ request_id, label, error: `Failed to report completion: ${err.message}` });
      return;
    }

    if (!completeRes.ok) {
      const bodyText = await completeRes.text().catch(() => '');
      handlers.error({
        request_id,
        label,
        error: `Relay rejected job result: HTTP ${completeRes.status} ${bodyText.slice(0, 300)}`,
      });
      return;
    }

    if (completeBody.status === 'done') {
      handlers.done({ request_id, label, result: completeBody.result });
    } else {
      handlers.error({ request_id, label, error: completeBody.error });
    }
  } catch (err) {
    // Transient network hiccup — the next poll retries on its own, no need
    // to surface every dropped poll as a user-visible error.
  } finally {
    isPolling = false;
  }
}

/** Start polling. runScriptBody must match bridge.js's (ppro, withPPro)-bound executor. */
function start(runScriptBody) {
  stop();
  handlers.log('Relay polling started (no local Companion app needed)', 'info');
  pollTimer = setInterval(() => pollOnce(runScriptBody), POLL_INTERVAL_MS);
}

function stop() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
    handlers.log('Relay polling stopped', 'info');
  }
}

function isRunning() {
  return !!pollTimer;
}

module.exports = { start, stop, isRunning, setHandlers };
