/** The announcer the web app uses, wired to the live HEOS connection. */

import { config } from '../config.js';
import { manager } from '../heos/manager.js';
import { Announcer } from './announcer.js';
import { ClipStore } from './clips.js';
import { Tts } from './tts.js';

/**
 * Where a speaker should fetch clips from.
 *
 * The socket to the HEOS device already answers this: its local end is our
 * address on the network the speakers are on. That beats enumerating
 * interfaces, which cannot tell a VPN or a Docker bridge from the LAN.
 */
export function speakerFacingOrigin() {
  if (config.publicUrl) return config.publicUrl;
  let address = manager.client?.localAddress ?? '127.0.0.1';
  // An IPv4 peer reached through a dual-stack socket is reported as ::ffff:a.b.c.d
  address = address.replace(/^::ffff:/i, '');
  const host = address.includes(':') ? `[${address}]` : address;
  return `http://${host}:${config.port}`;
}

export const clips = new ClipStore();

/** Only what the operator set: anything else keeps the announcer's own default. */
const timings = Object.fromEntries(
  Object.entries({ leadMs: config.announce.leadMs, tailMs: config.announce.tailMs }).filter(([, value]) => value !== undefined),
);

export const announcer = new Announcer({
  manager,
  clips,
  tts: new Tts({
    preference: config.tts.engine,
    command: config.tts.command,
    voice: config.tts.voice,
    voices: config.tts.voices,
  }),
  getBaseUrl: speakerFacingOrigin,
  isSimulated: () => manager.mode === 'mock',
  timings,
  log: config.announce.debug ? (line) => console.log(line) : null,
});
