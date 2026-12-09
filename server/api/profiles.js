/** Profile and kid-approval endpoints, plus the helpers that tell who is asking. */

import { Router } from 'express';

import { content, profiles } from '../content/index.js';

const route = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

/** The profile named by `X-Heos-Profile`, looked up server-side; unknown or missing is `null` (an adult). */
export function profileOf(req) {
  const id = req.get('x-heos-profile');
  return id ? profiles.get(id) : null;
}

export const isKid = (req) => profileOf(req)?.kind === 'kid';

const sendError = (res, err) => {
  const status = err instanceof TypeError ? 400 : err.statusCode;
  if (status === 400 || status === 404) {
    res.status(status).json({ error: err.message });
    return true;
  }
  return false;
};

const notForKids = (req, res, next) => {
  if (isKid(req)) {
    res.status(403).json({ error: 'Ask a grown-up to change this' });
    return;
  }
  next();
};

/** Wrap a handler so validation errors answer `{ error }` and the rest reach the error middleware. */
const guarded = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch((err) => {
    if (!sendError(res, err)) next(err);
  });

export function createProfilesRouter() {
  const router = Router();

  router.get('/profiles', (req, res) => res.json({ profiles: profiles.list() }));

  router.post('/profiles', guarded(async (req, res) => {
    const { name, kind } = req.body ?? {};
    res.status(201).json({ profile: await profiles.create({ name, kind }) });
  }));

  router.patch('/profiles/:id', guarded(async (req, res) => {
    const { name, kind } = req.body ?? {};
    res.json({ profile: await profiles.update(req.params.id, { name, kind }) });
  }));

  router.delete('/profiles/:id', guarded(async (req, res) => {
    await profiles.remove(req.params.id);
    res.json({ ok: true });
  }));

  router.get('/kid-approvals', (req, res) => res.json({ approvals: content.listApprovals() }));

  router.post('/kid-approvals', notForKids, guarded(async (req, res) => {
    res.json({ approval: await content.approve(req.body?.item) });
  }));

  // Keys contain ':' and '|'; Express decodes the :key parameter.
  router.delete('/kid-approvals/:key', notForKids, guarded(async (req, res) => {
    await content.unapprove(req.params.key);
    res.json({ ok: true });
  }));

  return router;
}
