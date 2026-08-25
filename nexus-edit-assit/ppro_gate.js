/**
 * ppro_gate.js - PPro Serial Queue
 *
 * Prevents EXC_BAD_ACCESS crashes by serializing ALL Premiere Pro API calls.
 * Every PPro operation - reads, writes - goes through a single queue. Only one
 * operation executes at a time. This eliminates race conditions between
 * concurrent async PPro calls.
 *
 * Ported from BuzzRolls Studio's ppro_gate.js (same crash-safety rationale:
 * Premiere's UXP API has a known race between concurrent async timeline reads
 * and mutations). See ~/.claude/skills/nexus-edit-assist/references/bridge-tool-design.md
 * for the full contract this implements.
 *
 * Re-entrancy: nested withPPro calls within the same async call stack pass
 * through directly (no deadlock) - a script that calls withPPro itself is a
 * harmless no-op, since bridge.js already holds the gate for the whole
 * command body.
 */

/** Current executing promise chain */
let queue = Promise.resolve();

/** Re-entrancy depth - when > 0, we're inside a queued call's execution */
let depth = 0;

/**
 * Queue an async function for exclusive PPro API access.
 * Only one fn executes at a time. Nested calls pass through directly.
 *
 * @param {Function} fn - Async function containing PPro API calls
 * @returns {Promise<*>} - Result of fn()
 */
async function withPPro(fn) {
  // Re-entrancy: if we're already inside a queued call, execute directly.
  if (depth > 0) {
    return await fn();
  }

  const p = queue.then(async () => {
    depth++;
    try {
      return await fn();
    } finally {
      depth--;
    }
  });

  // Update queue head - swallow rejections so the chain doesn't break.
  queue = p.catch(() => {});

  return p;
}

module.exports = { withPPro };
