/** Searching songs across every source, and saved searches. */

import { Router } from 'express';

import { content, searches, songSearch } from '../content/index.js';
import { isKid, profileOf } from './profiles.js';
import { presentList } from './kids.js';
// Shared with the browser's forms, so the two cannot disagree about what is valid.
import { checkSearchQuery } from '../../public/js/checks.js';

const MAX_PAGE = 50;

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });

/** A whole number from a query string or a JSON body. Throws a 400 for anything else. */
function wholeNumber(value, name, { min = -Infinity, max = Infinity } = {}) {
  const number = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    const range = Number.isFinite(max) ? ` from ${min} to ${max}` : Number.isFinite(min) ? `, ${min} or more` : '';
    throw badRequest(`${name} must be a whole number${range}`);
  }
  return number;
}

/** Whose saved searches a request is about. */
const ownerOf = (req) => profileOf(req)?.id ?? null;

/** Wrap an async handler so rejections reach the error middleware. */
const route = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

export function createSearchRouter() {
  const router = Router();

  router.get('/search/sources', route(async (req, res) => {
    res.json({ sources: await songSearch.sources() });
  }));

  router.get('/search/songs', route(async (req, res) => {
    const sid = wholeNumber(req.query.sid, 'sid');
    const reason = checkSearchQuery(req.query.q);
    if (reason) throw badRequest(reason);
    const start = wholeNumber(req.query.start ?? 0, 'start', { min: 0 });
    const limit = wholeNumber(req.query.limit ?? MAX_PAGE, 'limit', { min: 1, max: MAX_PAGE });

    // The browser closes the request when the user searches for something else. Nobody needs the answer then.
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    let result;
    try {
      result = await songSearch.search({ sid, query: req.query.q.trim(), start, limit, signal: abort.signal });
    } catch (err) {
      if (abort.signal.aborted) return;
      throw err;
    }
    res.json(presentList(result, { kid: isKid(req), content }));
  }));

  router.post('/search/library/refresh', route(async (req, res) => {
    await songSearch.refresh(wholeNumber(req.body?.sid, 'sid'));
    res.status(202).json({ ok: true });
  }));

  router.get('/searches', (req, res) => res.json({ searches: searches.list(ownerOf(req)) }));

  router.post('/searches', route(async (req, res) => {
    const { name, query, sources } = req.body ?? {};
    res.status(201).json({ search: await searches.create(ownerOf(req), { name, query, sources }) });
  }));

  router.patch('/searches/:id', route(async (req, res) => {
    res.json({ search: await searches.rename(ownerOf(req), req.params.id, req.body?.name) });
  }));

  router.delete('/searches/:id', route(async (req, res) => {
    await searches.remove(ownerOf(req), req.params.id);
    res.json({ ok: true });
  }));

  return router;
}
