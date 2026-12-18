/** What counts as a valid form entry: the shared checks, and the API refusing the same bad values. */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import {
  checkEmail, checkHost, checkNotBlank, checkProfileName, checkSearchName, checkSearchQuery, checkSearchSources, checkStreamUrl, checkVoice,
} from '../public/js/checks.js';
import { stubSpeech, until, withServer } from './helpers.js';

const accepts = (check, values) => {
  for (const value of values) assert.equal(check(value), null, `${JSON.stringify(value)} should be accepted`);
};
const refuses = (check, values) => {
  for (const value of values) {
    const reason = check(value);
    assert.ok(typeof reason === 'string' && reason, `${JSON.stringify(value)} should be refused with a reason`);
  }
};

/** What an API client can send that no text field can. */
const NOT_TEXT = [undefined, null, 42, {}, ['a']];

describe('form checks', () => {
  test('required text is refused when it is missing, empty or only spaces', () => {
    accepts(checkNotBlank, ['Dinner', '  Dinner  ', '0']);
    refuses(checkNotBlank, ['', '   ', '\t\n', ...NOT_TEXT]);
  });

  test('a profile name is refused when blank, over 40 characters, or taken in any letter case', () => {
    const check = (name) => checkProfileName(name, [{ id: '1', name: 'Sam' }]);
    accepts(check, ['Mia', 'Samantha', 'x'.repeat(40), `  ${'x'.repeat(40)}  `]);
    refuses(check, ['', '   ', 'x'.repeat(41), 'Sam', 'sAM', '  sam ']);
  });

  test('a search is refused when blank, over 128 characters or with control characters in it', () => {
    accepts(checkSearchQuery, ['night', '  night  ', '!!!', '東京', 'x'.repeat(128), '🎵'.repeat(128), ` ${'x'.repeat(128)} `]);
    refuses(checkSearchQuery, ['', '   ', '\n', 'x'.repeat(129), '🎵'.repeat(129), 'a\nb', 'a\r\nheos://player/get_players', 'a\tb', 'a\u0000b', 'a\u0085b', ...NOT_TEXT]);
  });

  test("a saved search's name follows the same rules, and must not be taken in any letter case", () => {
    const check = (name) => checkSearchName(name, [{ name: 'Dinner' }]);
    accepts(check, ['Dinner 2', 'x'.repeat(128), '🎵'.repeat(128)]);
    refuses(check, ['', '   ', 'x'.repeat(129), '🎵'.repeat(129), 'a\nb', 'Dinner', ' dINNER ', ...NOT_TEXT]);
    accepts(checkSearchName, ['Dinner']);
  });

  test('a saved search covers every source, or 1 to 50 different ones', () => {
    const sources = (count) => Array.from({ length: count }, (_, i) => ({ sid: i - 5, name: `Source ${i}` }));
    accepts(checkSearchSources, [null, sources(1), sources(50)]);
    refuses(checkSearchSources, [
      undefined, [], sources(51), 'all', {}, [null], [{ sid: 1 }], [{ sid: '1', name: 'A' }], [{ sid: 1.5, name: 'A' }], [{ sid: 1, name: ' ' }],
      [{ sid: 1, name: 'A' }, { sid: 1, name: 'B' }],
    ]);
  });

  test('a device address may be an IPv4 address, an IPv6 address or a hostname', () => {
    accepts(checkHost, ['192.168.1.50', ' 192.168.1.50 ', 'denon', 'living-room.local', 'heos_kitchen', 'fe80::1', '127.0.0.1']);
  });

  test('a device address is refused when malformed, or when it carries a scheme, port or path', () => {
    refuses(checkHost, [
      '', '   ', '192.168.1', '192.168.1.256', '1.2.3.4.5', 'bogus host!', 'http://192.168.1.50',
      '192.168.1.50:1255', '192.168.1.50/', '-denon', 'denon..local', 'x'.repeat(64), ...NOT_TEXT,
    ]);
  });

  test('a stream address must be a complete http or https URL', () => {
    accepts(checkStreamUrl, ['http://stream.example.com/live.mp3', ' https://example.com/a?b=c ', 'http://192.168.1.2:8000/x']);
    refuses(checkStreamUrl, [
      '', '   ', 'not a url', 'stream.example.com/live.mp3', 'http://', 'http:example.com', 'ftp://example.com/a.mp3',
      'javascript:alert(1)', 'file:///etc/passwd', 'http://a b/c', ...NOT_TEXT,
    ]);
  });

  test('a HEOS account must look like an email address', () => {
    accepts(checkEmail, ['sam@example.com', ' sam+heos@example.co.uk ']);
    refuses(checkEmail, ['', '   ', 'sam', 'sam@', '@example.com', 'sam@exa mple.com', 'a@b@c', ...NOT_TEXT]);
  });

  test('a voice must be one of those offered, and leaving it out means the default', () => {
    const check = (value) => checkVoice(value, [{ id: 'amy', label: 'Amy' }, { id: 'joe', label: 'Joe' }]);
    accepts(check, [undefined, null, '', '   ', 'amy', ' joe ']);
    refuses(check, ['Amy', 'bob', 'amy; reboot', 0, false, 42, {}, ['amy']]);
    refuses((value) => checkVoice(value, []), ['amy']);
  });
});

describe('the API refuses what the forms refuse', () => {
  let baseUrl;
  let release;
  let server;
  before(async () => {
    await new Promise((resolve, reject) => {
      server = withServer({ port: 3441 }, (context) => {
        baseUrl = context.baseUrl;
        resolve();
        return new Promise((done) => { release = done; });
      });
      server.catch(reject);
    });
  });
  after(async () => {
    release?.();
    await server;
  });

  const post = async (url, body) => {
    const response = await fetch(`${baseUrl}/api${url}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  /** Refused by our own check: an `eid` would mean the bad value had reached the device. */
  const refused = async (url, body) => {
    const result = await post(url, body);
    const sent = `${url} ${JSON.stringify(body)}`;
    assert.equal(result.status, 400, sent);
    assert.ok(result.body.error, `${sent} should explain itself`);
    assert.equal(result.body.eid, undefined, `${sent} should not reach the device`);
  };
  const firstPid = async () => (await (await fetch(`${baseUrl}/api/players`)).json()).players[0].pid;

  test('a playlist cannot be saved without a name', async () => {
    const pid = await firstPid();
    for (const body of [{}, { name: '' }, { name: '   ' }, { name: 7 }]) await refused(`/players/${pid}/queue/save`, body);
    assert.equal((await post(`/players/${pid}/queue/save`, { name: 'Dinner' })).status, 200);
  });

  test('a playlist cannot be renamed to nothing', async () => {
    for (const body of [{ cid: 'x' }, { cid: 'x', name: '  ' }]) await refused('/playlists/rename', body);
  });

  test('a stream address that is not a web address is refused', async () => {
    const pid = await firstPid();
    for (const url of [undefined, '   ', 'not a url', 'ftp://example.com/a.mp3']) await refused('/play-url', { pid, url });
  });

  test('a malformed device address is refused and the current connection is kept', async () => {
    for (const host of [undefined, '', '   ', 'bogus host!', 'http://192.168.1.50', 5]) await refused('/connect', { host });
    assert.equal((await (await fetch(`${baseUrl}/api/status`)).json()).connected, true);
  });

  test('sign-in is refused without an email address and a password', async () => {
    for (const body of [{}, { username: 'sam', password: 'x' }, { username: '  ', password: 'x' }, { username: 'sam@example.com', password: '' }]) {
      await refused('/account/sign-in', body);
    }
  });
});

describe('the API and the announcement voice', () => {
  let stub;
  before(async () => {
    stub = await stubSpeech();
  });
  after(() => stub.dispose());

  test('an offered voice is used, a blank one means the default, and anything else is refused', async () => {
    const env = {
      HEOS_TTS_ENGINE: 'command',
      HEOS_TTS_COMMAND: stub.command,
      HEOS_TTS_VOICE: 'amy',
      HEOS_TTS_VOICES: 'amy=Amy,joe=Joe (deep)',
      HEOS_ANNOUNCE_LEAD_MS: '0',
      HEOS_ANNOUNCE_TAIL_MS: '0',
    };
    await withServer({ port: 3442, env }, async ({ baseUrl }) => {
      const status = async () => (await fetch(`${baseUrl}/api/announce`)).json();
      const { speech } = (await status()).capabilities;
      assert.deepEqual(speech.voices, [
        { id: 'amy', label: 'Amy' },
        { id: 'joe', label: 'Joe (deep)' },
      ]);
      assert.equal(speech.defaultVoice, 'amy');

      const { players } = await (await fetch(`${baseUrl}/api/players`)).json();
      const announce = (extra) =>
        fetch(`${baseUrl}/api/announce`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'Dinner is ready', pids: [players[0].pid], ...extra }),
        });

      for (const voice of ['bob', 'Amy', 'amy; reboot', 42, false, {}, ['amy']]) {
        const response = await announce({ voice });
        assert.equal(response.status, 400, JSON.stringify(voice));
        assert.match((await response.json()).error, /voice/i);
      }
      assert.equal((await status()).current, null, 'a refused voice must not start an announcement');

      for (const [extra, expected] of [
        [{ voice: 'joe' }, 'joe'],
        [{ voice: ' joe ' }, 'joe'],
        [{}, 'amy'],
        [{ voice: null }, 'amy'],
        [{ voice: '' }, 'amy'],
      ]) {
        const response = await announce(extra);
        assert.equal(response.status, 202, JSON.stringify(extra));
        assert.equal(await stub.spokenBy(), expected, JSON.stringify(extra));
        await until(async () => (await status()).current.phase === 'done', { message: 'the announcement to finish', timeout: 15_000 });
      }
    });
  });
});
