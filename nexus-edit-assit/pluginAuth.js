/**
 * pluginAuth.js — device pairing against Base44's pluginPairing function.
 *
 * Deliberately simpler than BuzzRolls Studio's OAuth 2.1 + PKCE flow: no
 * browser redirect, no shell.openExternal permission needed. Mirrors the
 * already-proven story-producer-companion pairing UX instead — the user
 * generates a 6-digit code from the logged-in Narrative AI web dashboard and
 * types it into this plugin's panel. That code is exchanged here for a
 * device_token via pluginPairing's "claim" action (see
 * base44/functions/pluginPairing/entry.ts in the Narrative AI app).
 *
 * The device_token is persisted in UXP secureStorage (Keychain-backed) and
 * reused on every launch until signOut() is called. It has no relationship
 * to a Base44 session/JWT — it's an opaque credential that Base44 functions
 * validate by looking it up directly on the PluginPairingCode entity, since
 * a native UXP client has no way to hold a real Base44 session token.
 */

const uxp = require('uxp');
const { secureStorage } = uxp.storage;

const PAIRING_URL =
  'https://narrate-story-edit.base44.app/api/apps/699c0d244e3266e46acb244f/functions/pluginPairing';
const STORAGE_KEY_TOKEN = 'nexus_device_token';
const STORAGE_KEY_USER_ID = 'nexus_user_id';
const STORAGE_KEY_DISPLAY_NAME = 'nexus_display_name';
const CLIENT_NAME = 'neXus Edit Assist MCP Bridge';
const CLIENT_VERSION = '1.0.0';

function uint8ArrayToString(uint8Array) {
  let result = '';
  for (let i = 0; i < uint8Array.length; i++) {
    result += String.fromCharCode(uint8Array[i]);
  }
  return result;
}

async function storageGet(key) {
  try {
    const value = await secureStorage.getItem(key);
    if (!value) return null;
    return value instanceof Uint8Array ? uint8ArrayToString(value) : value;
  } catch (e) {
    return null;
  }
}

async function storageSet(key, value) {
  await secureStorage.setItem(key, value);
}

async function storageRemove(key) {
  try {
    await secureStorage.removeItem(key);
  } catch (e) {
    /* ignore — nothing to remove */
  }
}

let cachedToken = null;
let cachedUserId = null;
let cachedDisplayName = null;

/** Rehydrate persisted state. Call once at plugin startup. */
async function init() {
  cachedToken = await storageGet(STORAGE_KEY_TOKEN);
  cachedUserId = await storageGet(STORAGE_KEY_USER_ID);
  cachedDisplayName = await storageGet(STORAGE_KEY_DISPLAY_NAME);
  return { signedIn: !!cachedToken, userId: cachedUserId, displayName: cachedDisplayName };
}

function isSignedIn() {
  return !!cachedToken;
}

function getDeviceToken() {
  return cachedToken;
}

function getUserId() {
  return cachedUserId;
}

/** Human-readable identity for the UI — full name, falling back to email. Never a raw ID. */
function getDisplayName() {
  return cachedDisplayName;
}

/**
 * Exchange a 6-digit pairing code for a device_token. Throws an
 * Error with a user-presentable message on failure — mirrors the
 * response-code handling already proven for companionPairing (see
 * story-producer-companion/HANDOFF.md's verified error table).
 */
async function claimCode(code) {
  const res = await fetch(PAIRING_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'claim',
      code: String(code).trim(),
      client_name: CLIENT_NAME,
      client_version: CLIENT_VERSION,
    }),
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    const messages = {
      400: 'Invalid request — is the code complete?',
      404: 'Code not found or already used.',
      410: 'That code has expired. Generate a new one from the dashboard.',
    };
    throw new Error(data.error || messages[res.status] || `Pairing failed (HTTP ${res.status})`);
  }

  if (!data.success || !data.device_token) {
    throw new Error('Pairing succeeded but no device token was returned.');
  }

  cachedToken = data.device_token;
  cachedUserId = data.user_id || null;
  cachedDisplayName = data.display_name || null;
  await storageSet(STORAGE_KEY_TOKEN, cachedToken);
  if (cachedUserId) await storageSet(STORAGE_KEY_USER_ID, cachedUserId);
  if (cachedDisplayName) await storageSet(STORAGE_KEY_DISPLAY_NAME, cachedDisplayName);

  return { userId: cachedUserId, displayName: cachedDisplayName };
}

async function signOut() {
  cachedToken = null;
  cachedUserId = null;
  cachedDisplayName = null;
  await storageRemove(STORAGE_KEY_TOKEN);
  await storageRemove(STORAGE_KEY_USER_ID);
  await storageRemove(STORAGE_KEY_DISPLAY_NAME);
}

module.exports = {
  init,
  isSignedIn,
  getDeviceToken,
  getUserId,
  getDisplayName,
  claimCode,
  signOut,
};
