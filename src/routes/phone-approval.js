// #8055 — Phone approval routes. These carry WebAuthn ceremonies between the
// installed PWA and the approval authority; none of them grants by itself.
//   POST   /api/phone-approval/enrollments                 — begin pairing a phone key
//   POST   /api/phone-approval/enrollments/:id/credential  — phone returns its new passkey
//   GET    /api/phone-approval/keys                        — paired and waiting keys
//   DELETE /api/phone-approval/keys/:id                    — remove a key (reduces authority)
//   POST   /api/phone-approval/sessions                    — unlock challenge for a new phone session key
//   POST   /api/phone-approval/sessions/:id                — passkey (fingerprint) assertion opens 6 h session
//   DELETE /api/phone-approval/sessions/:id                — lock (reduces authority)
//   POST   /api/phone-approval/challenges                  — exact subject + single-use challenge
//   POST   /api/phone-approval/challenges/:id/approve      — session-key signature, consumed atomically
// A key becomes usable only through the desktop native 'enroll-phone' dialog.
import { loadConfig, nativeConfigAuthority } from '../config.js';
import { getDb } from '../queue.js';
import { issuePhoneApprovalChallenge, executePhoneApproval } from '../native-approval-authority.js';
import {
  PhoneApprovalError, beginPhoneEnrollment, endPhoneSession, finishPhoneEnrollment, issuePhoneSessionChallenge,
  listPhoneApprovalKeys, openPhoneSession, phoneApprovalOrigins, resolvePhoneApprovalOrigin, revokePhoneApprovalKey,
} from '../phone-approval-webauthn.js';

function sendPhoneError(res, error) {
  if (error instanceof PhoneApprovalError) return res.status(error.status).json({ ok: false, code: error.code, error: error.message });
  return res.status(409).json({ ok: false, code: 'phone_approval_refused', error: String(error?.message || error) });
}

export function mountPhoneApprovalRoutes({ app, requireLocalhostOrToken, log = () => {} }) {
  const originFor = req => resolvePhoneApprovalOrigin(req.headers.origin, loadConfig());

  app.post('/api/phone-approval/enrollments', requireLocalhostOrToken, (req, res) => {
    try {
      const { origin, rpId } = originFor(req);
      res.json({ ok: true, ...beginPhoneEnrollment(getDb(), { origin, rpId, label: req.body?.label }) });
    } catch (error) { sendPhoneError(res, error); }
  });

  app.post('/api/phone-approval/enrollments/:id/credential', requireLocalhostOrToken, (req, res) => {
    try {
      const { origin } = originFor(req);
      const result = finishPhoneEnrollment(getDb(), { enrollmentId: req.params.id, payload: req.body, origin });
      log(`[phone-approval] key awaiting desktop confirmation enrollment=${result.enrollmentId}`);
      res.json({ ok: true, ...result });
    } catch (error) { sendPhoneError(res, error); }
  });

  app.get('/api/phone-approval/keys', requireLocalhostOrToken, (_req, res) => {
    try {
      res.json({ ok: true, origins: phoneApprovalOrigins(loadConfig()), keys: listPhoneApprovalKeys(getDb()) });
    } catch (error) { sendPhoneError(res, error); }
  });

  app.delete('/api/phone-approval/keys/:id', requireLocalhostOrToken, (req, res) => {
    try {
      const result = revokePhoneApprovalKey(getDb(), req.params.id);
      if (result.ok) log(`[phone-approval] key removed enrollment=${req.params.id}`);
      res.status(result.ok ? 200 : 404).json(result.ok ? { ok: true } : { ok: false, error: 'Phone key not found.' });
    } catch (error) { sendPhoneError(res, error); }
  });

  app.post('/api/phone-approval/sessions', requireLocalhostOrToken, (req, res) => {
    try {
      const { origin, rpId } = originFor(req);
      res.json({ ok: true, ...issuePhoneSessionChallenge(getDb(), { origin, rpId,
        sessionPublicKey: req.body?.sessionPublicKey, duration: req.body?.duration ?? '6h' }) });
    } catch (error) { sendPhoneError(res, error); }
  });

  app.post('/api/phone-approval/sessions/:id', requireLocalhostOrToken, (req, res) => {
    try {
      const { origin } = originFor(req);
      const result = openPhoneSession(getDb(), { challengeId: req.params.id, payload: req.body, origin });
      log(`[phone-approval] approvals unlocked session=${result.sessionId} until=${result.expiresAt}`);
      res.json({ ok: true, ...result });
    } catch (error) {
      log(`[phone-approval] unlock refused challenge=${req.params.id} code=${error?.code || 'error'}`);
      sendPhoneError(res, error);
    }
  });

  app.delete('/api/phone-approval/sessions/:id', requireLocalhostOrToken, (req, res) => {
    try { res.json(endPhoneSession(getDb(), req.params.id)); } catch (error) { sendPhoneError(res, error); }
  });

  app.post('/api/phone-approval/challenges', requireLocalhostOrToken, (req, res) => {
    try {
      const { origin, rpId } = originFor(req);
      res.json({ ok: true, ...issuePhoneApprovalChallenge(getDb(), { targets: req.body?.targets, origin, rpId }) });
    } catch (error) { sendPhoneError(res, error); }
  });

  // The session signature is the only input; executePhoneApproval verifies it
  // against the unlocked session key, consumes the challenge, rechecks the exact
  // subject and reads the result back through resolveDispatchApproval in one
  // transaction. Launch is a separate dispatch-approved call.
  app.post('/api/phone-approval/challenges/:id/approve', requireLocalhostOrToken, (req, res) => {
    try {
      const { origin } = originFor(req);
      const result = executePhoneApproval(getDb(), { challengeId: req.params.id, sessionId: req.body?.sessionId,
        signature: req.body?.signature, origin, configAuthority: nativeConfigAuthority });
      log(`[phone-approval] approved challenge=${req.params.id} rows=${result.approved.map(batch => `${batch.project}:${batch.rowIds.join(',')}`).join(' ')}`);
      res.json(result);
    } catch (error) {
      log(`[phone-approval] refused challenge=${req.params.id} code=${error?.code || 'error'}`);
      sendPhoneError(res, error);
    }
  });
}
