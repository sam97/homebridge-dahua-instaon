import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import type { PlatformConfig } from 'homebridge';

import { parseConfig, resolveFfmpeg, usesDvr } from '../../src/config/config.js';
import { loadCredentials, missingCredentials } from '../../src/config/credentials.js';

const raw = (o: Record<string, unknown>) => ({ platform: 'InstaOnDVR', ...o }) as PlatformConfig;

test('defaults: instaon, auto mode, libx264, automatic port', () => {
  const c = parseConfig(raw({ serial: ' ABCDEFGH12345678 ', cameras: [{ name: 'Gate', channel: 1 }] }));
  assert.equal(c.serial, 'ABCDEFGH12345678');
  assert.equal(c.profile, 'instaon');
  assert.equal(c.mode, 'auto');
  assert.equal(c.encoder, 'libx264');
  assert.equal(c.tunnelPort, 0);
  assert.equal(c.hdLive, true);
  assert.deepEqual(c.cameras, [{ name: 'Gate', channel: 1 }]);
  assert.deepEqual(c.retired, []);
});

test('invalid values fall back, numbers are clamped, bad cameras are dropped', () => {
  const c = parseConfig(raw({
    profile: 'other', mode: 'fast', encoder: 'nvenc', maxBitrate: 99999, snapshotMaxAge: 'x',
    cameras: [{ name: 'A', channel: 0 }, { channel: '3' }, null, { name: 'B', channel: 2.5 }],
  }));
  assert.equal(c.profile, 'instaon');
  assert.equal(c.mode, 'auto');
  assert.equal(c.encoder, 'libx264');
  assert.equal(c.maxBitrate, 8000);
  assert.equal(c.snapshotMaxAge, 30);
  assert.deepEqual(c.cameras, [{ name: 'Camera 3', channel: 3 }]);
});

test("homebridge-instaon's settings still parse; the retired ones are listed", () => {
  const c = parseConfig(raw({
    serial: 'ABCDEFGH12345678', encoder: 'h264_vaapi', secretsDir: '~/instaon/secrets',
    pythonPath: '~/venv/bin/python', tunnelScript: '~/dh-p2p/main.py', recycleHours: 3,
    cameras: [{ name: 'Gate', channel: 2 }],
  }));
  assert.equal(c.encoder, 'h264_vaapi');
  assert.ok(path.isAbsolute(c.secretsDir) && c.secretsDir.endsWith('/instaon/secrets'));
  assert.deepEqual(c.retired, ['pythonPath', 'tunnelScript', 'recycleHours']);
});

test('a camera with a source URL does not need the DVR', () => {
  const c = parseConfig(raw({ cameras: [{ name: 'Yard', channel: 1, source: ' rtsp://nvr/1 ' }] }));
  assert.equal(c.cameras[0].source, 'rtsp://nvr/1');
  assert.equal(usesDvr(c), false);
  assert.equal(usesDvr(parseConfig(raw({ cameras: [{ name: 'Yard', channel: 1, source: 'rtsp://nvr/1' }, { name: 'Gate', channel: 2 }] }))), true);
});

test('FFmpeg: configured, else the system one for VAAPI, else the bundled one', () => {
  assert.equal(resolveFfmpeg('/opt/ffmpeg', 'libx264', '/bundled'), '/opt/ffmpeg');
  assert.equal(resolveFfmpeg('', 'h264_vaapi', '/bundled'), 'ffmpeg');
  assert.equal(resolveFfmpeg('', 'libx264', '/bundled'), '/bundled');
  assert.equal(resolveFfmpeg('', 'h264_v4l2m2m', undefined), 'ffmpeg');
});

// ------------------------------------------------------------------ credentials

const files = (map: Record<string, unknown>) => (file: string) => {
  const name = path.basename(file);
  if (!(name in map)) {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  }
  return typeof map[name] === 'string' ? (map[name] as string) : JSON.stringify(map[name]);
};

test('credentials come from the settings first, then the credentials folder', () => {
  const c = parseConfig(raw({ secretsDir: '/s', username: 'viewer', cameras: [{ name: 'A', channel: 1 }] }));
  const creds = loadCredentials(c, files({
    'instaon-client.json': { client_username: 'cu', client_userkey: 'ck' },
    'rtsp-auth.json': { username: 'admin', password: 'pw' },
  }));
  assert.deepEqual(creds, { username: 'viewer', password: 'pw', clientUsername: 'cu', clientUserkey: 'ck' });
  assert.deepEqual(missingCredentials(c, creds), []);
});

test('missing credentials are named, never shown', () => {
  const c = parseConfig(raw({ secretsDir: '/s', password: 'secret', cameras: [{ name: 'A', channel: 1 }] }));
  const creds = loadCredentials(c, files({}));
  const missing = missingCredentials(c, creds);
  assert.deepEqual(missing, ['the DVR login (username and password)', 'the InstaOn client username and key']);
  assert.ok(!missing.join(' ').includes('secret'));
  const easy = parseConfig(raw({ profile: 'easy4ip', username: 'u', password: 'p', cameras: [] }));
  assert.deepEqual(missingCredentials(easy, loadCredentials(easy)), [], 'easy4ip needs no client key');
});

test('a broken credentials file is reported', () => {
  const c = parseConfig(raw({ secretsDir: '/s', cameras: [] }));
  assert.throws(() => loadCredentials(c, files({ 'rtsp-auth.json': '{ not json' })), /could not read \/s\/rtsp-auth.json/);
});
