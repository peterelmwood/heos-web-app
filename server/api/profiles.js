/** Profile and kid-approval endpoints, plus the helpers that tell who is asking. */

import { Router } from 'express';

import { content, profiles, searches } from '../content/index.js';

/** The profile named by `X-Heos-Profile`, looked up server-side; unknown or missing is `null` (an adult). */
export function profileOf(req) {
  const id = req.get('x-heos-profile');
  return id ? profiles.get(id) : null;
}

export const isKid = (req) => profileOf(req)?.kind === 'kid';

const notForKids = (req, res, next) => {
  if (isKid(req)) {
    res.status(403).json({ error: 'Ask a grown-up to change this' });
    return;
  }
  next();
};

/** Wrap an async handler so rejections reach the error middleware; 400/404 errors carry their status. */
const guarded = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch((err) => {
    if (err.statusCode === 400 || err.statusCode === 404) {
      res.status(err.statusCode).json({ error: err.message });
    } else {
      next(err);
    }
  });

export function createProfilesRouter() {
  const router = Router();

  router.get('/profiles', (req, res) => res.json({ profiles: profiles.list() }));

  router.post('/profiles', notForKids, guarded(async (req, res) => {
    const { name, kind } = req.body ?? {};
    res.status(201).json({ profile: await profiles.create({ name, kind }) });
  }));

  router.patch('/profiles/:id', notForKids, guarded(async (req, res) => {
    const { name, kind } = req.body ?? {};
    res.json({ profile: await profiles.update(req.params.id, { name, kind }) });
  }));

  router.delete('/profiles/:id', notForKids, guarded(async (req, res) => {
    // In this order, so that if the second step fails, deleting the profile again finishes the job.
    await searches.removeOwner(req.params.id);
    await profiles.remove(req.params.id);
    res.json({ ok: true });
  }));

  router.get('/kid-approvals', (req, res) => res.json({ approvals: content.listApprovals() }));

  router.post('/kid-approvals', notForKids, guarded(async (req, res) => {
    let approval;
    try {
      approval = await content.approve(req.body?.item);
    } catch (err) {
      if (!(err instanceof TypeError)) throw err;
      res.status(400).json({ error: err.message });
      return;
    }
    res.json({ approval });
  }));

  // Keys contain ':' and '|'; Express decodes the :key parameter.
  router.delete('/kid-approvals/:key', notForKids, guarded(async (req, res) => {
    await content.unapprove(req.params.key);
    res.json({ ok: true });
  }));

  return router;
}
