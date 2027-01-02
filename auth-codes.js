// ADEZGAINS email verification + password-reset codes.
// Pure logic with injected store/mail/clock so it is unit-testable with a
// mocked mailer. Codes are never stored or returned in plain text: only a
// SHA-256 hash salted with email+purpose lives on the user record
// (user.emailCode), which works unchanged on MongoDB, Postgres JSONB and
// the JSON-file fallback because users are schemaless documents.
const crypto = require("crypto");

const CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const CODE_MAX_TRIES = 5;
const RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds between sends
const PURPOSES = ["verify", "reset"];

const normEmail = e => String(e || "").toLowerCase().trim();
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail(e));

// Grandfather rule: accounts created before this feature have no
// emailVerified field (undefined) and count as verified, super admins
// included — nobody existing is locked out. Only an explicit false
// (new signups with a valid email) blocks login.
const isVerifiedUser = u => !!u && u.emailVerified !== false;

const hashCode = (email, purpose, code) =>
  crypto.createHash("sha256").update(normEmail(email) + ":" + purpose + ":" + String(code || "").trim()).digest("hex");

const genCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, "0");

// Build the stored slot for a fresh code. Returns { slot, code } — the
// plain code is only for the outgoing email, never persisted.
function makeSlot(email, purpose, now = Date.now(), code = genCode()) {
  return {
    code,
    slot: {
      purpose,
      hash: hashCode(email, purpose, code),
      expiresAt: now + CODE_TTL_MS,
      tries: 0,
      lastSentAt: now,
    },
  };
}

// Seconds until another code may be sent for this slot (0 = allowed now).
function cooldownLeftSec(slot, now = Date.now()) {
  if (!slot || !slot.lastSentAt) return 0;
  return Math.max(0, Math.ceil((slot.lastSentAt + RESEND_COOLDOWN_MS - now) / 1000));
}

// Check a submitted code against the stored slot (mutates a copy semantics:
// caller persists result.slot, or clears it when result.clear is true).
// Returns { ok, slot, clear, error } — error is always generic.
function checkSlot(user, purpose, code, now = Date.now()) {
  const slot = user && user.emailCode;
  const fail = (patch, clear) => ({ ok: false, slot: patch, clear: !!clear, error: "Invalid or expired code. Request a new code and try again." });
  if (!slot || slot.purpose !== purpose || !slot.hash) return fail(slot || null, false);
  if (!slot.expiresAt || slot.expiresAt <= now) return fail(null, true); // expired: dead
  if ((slot.tries || 0) >= CODE_MAX_TRIES) return fail(null, true); // already burnt
  const given = Buffer.from(hashCode(user.email, purpose, code), "hex");
  const stored = Buffer.from(String(slot.hash), "hex");
  if (given.length === stored.length && crypto.timingSafeEqual(given, stored))
    return { ok: true, slot: null, clear: true, error: null };
  const tries = (slot.tries || 0) + 1;
  if (tries >= CODE_MAX_TRIES) return fail(null, true); // burnt after max tries
  return fail({ ...slot, tries }, false);
}

// Service wired by server.js with the real store + mailer; tests inject
// fakes. store: { findByEmail(email)->user|null, updateUser(id,patch)->user }
// sendMail(email, code, purpose) -> Promise<boolean> (false = not sent).
function createCodeService({ store, sendMail, now = Date.now, makeCode = genCode }) {
  if (!store || !sendMail) throw new Error("createCodeService needs store and sendMail");

  // Issue + email a code for an existing user. Honours the resend
  // cooldown: inside it, nothing is sent and the current code stays valid.
  async function issue(user, purpose, { awaitMail = true } = {}) {
    const left = cooldownLeftSec(user.emailCode, now());
    if (left > 0) return { sent: false, cooldown: true, retryAfterSec: left, user };
    const { slot, code } = makeSlot(user.email, purpose, now(), makeCode());
    const updated = await store.updateUser(user._id, { emailCode: slot });
    const deliver = Promise.resolve()
      .then(() => sendMail(user.email, code, purpose))
      .then(ok => !!ok)
      .catch(() => false);
    const sent = awaitMail ? await deliver : (deliver.catch(() => {}), null);
    return { sent, cooldown: false, retryAfterSec: 0, user: updated || user };
  }

  // Verify a code; persists try-count / clearing. Returns { ok, user, error }.
  async function verify(user, purpose, code) {
    const r = checkSlot(user, purpose, code, now());
    let updated = user;
    if (r.clear) updated = (await store.updateUser(user._id, { emailCode: null })) || user;
    else if (r.slot && r.slot !== user.emailCode) updated = (await store.updateUser(user._id, { emailCode: r.slot })) || user;
    return { ok: r.ok, user: updated, error: r.error };
  }

  return { issue, verify };
}

module.exports = {
  CODE_TTL_MS, CODE_MAX_TRIES, RESEND_COOLDOWN_MS, PURPOSES,
  normEmail, validEmail, isVerifiedUser, hashCode, genCode,
  makeSlot, cooldownLeftSec, checkSlot, createCodeService,
};
