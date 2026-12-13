/**
 * REST surface for announcements.
 *
 *   GET    /api/announce               capabilities + the announcement in flight
 *   POST   /api/announce               {text, voice, pids, volume, resume}  → speak it
 *   POST   /api/announce/audio?pids=…  raw audio body                       → play it
 *   DELETE /api/announce               stop and restore every room
 *   GET    /api/announce/clips/:name   the audio itself — fetched by speakers
 */

import express, { Router } from 'express';

const route = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

const asPids = (value) =>
  (Array.isArray(value) ? value : String(value ?? '').split(','))
    .map((entry) => Number.parseInt(entry, 10))
    .filter((pid) => Number.isInteger(pid));

const asFlag = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  return value === true || ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
};

/**
 * @param {import('../announce/announcer.js').Announcer} announcer
 * @param {import('../announce/clips.js').ClipStore} clips
 */
export function createAnnounceRouter(announcer, clips) {
  const router = Router();

  router.get('/', route(async (req, res) => {
    res.json({ capabilities: await announcer.capabilities(), current: announcer.current });
  }));

  router.post('/', route(async (req, res) => {
    const { text, voice, pids, volume, resume } = req.body ?? {};
    const announcement = await announcer.announceText({
      text,
      voice,
      pids: asPids(pids),
      volume,
      resume: asFlag(resume, true),
    });
    res.status(202).json({ announcement });
  }));

  router.post(
    '/audio',
    // Recordings and files arrive as the raw request body: no multipart parser
    // to depend on, and the size limit is enforced while the bytes stream in.
    express.raw({ type: ['audio/*', 'application/octet-stream'], limit: announcer.limits.maxAudioBytes }),
    route(async (req, res) => {
      const announcement = await announcer.announceAudio({
        buffer: Buffer.isBuffer(req.body) ? req.body : null,
        label: req.query.label,
        pids: asPids(req.query.pids),
        volume: req.query.volume,
        resume: asFlag(req.query.resume, true),
      });
      res.status(202).json({ announcement });
    }),
  );

  router.delete('/', route(async (req, res) => {
    res.json({ announcement: await announcer.cancel() });
  }));

  router.get('/clips/:name', (req, res, next) => {
    const clip = clips.get(req.params.name);
    if (!clip) {
      res.status(404).json({ error: 'No such clip' });
      return;
    }
    // `root` keeps the lookup inside the store's directory, and `sendFile`
    // answers the Range requests some players make before they start playing.
    res.sendFile(
      clip.name,
      {
        root: clips.dir,
        headers: {
          'Content-Type': clip.contentType,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      },
      (err) => {
        if (err && !res.headersSent) next(err);
      },
    );
  });

  return router;
}
