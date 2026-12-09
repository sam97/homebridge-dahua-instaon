import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { PlatformConfig } from 'homebridge';

import { parseConfig, resolveFfmpeg, usesDvr } from '../../src/config/config.js';
import { credentialsOf, missingCredentials } from '../../src/config/credentials.js';

const raw = (o: Record<string, unknown>) => ({ platform: 'InstaOnDVR', ...o }) as PlatformConfig;

test('defaults: instaon, auto mode, libx264, automatic port', () => {
  const c = parseConfig(raw({ serial: ' ABCDEFGH12345678 ', cameras: [{ name: 'Gate', channel: 1 }] }));
  assert.equal(c.dvrs.length, 1);
  const [d] = c.dvrs;
  assert.equal(d.name, 'DVR');
  assert.equal(d.serial, 'ABCDEFGH12345678');
  assert.equal(d.profile, 'instaon');
  assert.equal(d.mode, 'auto');
  assert.equal(d.tunnelPort, 0);
  assert.deepEqual(d.cameras, [{ name: 'Gate', channel: 1 }]);
  assert.equal(c.encoder, 'libx264');
  assert.equal(c.hdLive, true);
  assert.deepEqual(c.retired, []);
});

test('invalid values fall back, numbers are clamped, bad cameras are dropped', () => {
  const c = parseConfig(raw({
    profile: 'other', mode: 'fast', encoder: 'nvenc', maxBitrate: 99999, snapshotMaxAge: 'x',
    cameras: [{ name: 'A', channel: 0 }, { channel: '3' }, null, { name: 'B', channel: 2.5 }],
  }));
  assert.equal(c.dvrs[0].profile, 'instaon');
  assert.equal(c.dvrs[0].mode, 'auto');
  assert.equal(c.encoder, 'libx264');
  assert.equal(c.maxBitrate, 8000);
  assert.equal(c.snapshotMaxAge, 30);
  assert.deepEqual(c.dvrs[0].cameras, [{ name: 'Camera 3', channel: 3 }]);
});

test("homebridge-instaon's settings still parse; the retired ones are listed", () => {
  const c = parseConfig(raw({
    serial: 'ABCDEFGH12345678', encoder: 'h264_vaapi', secretsDir: '~/instaon/secrets',
    pythonPath: '~/venv/bin/python', tunnelScript: '~/dh-p2p/main.py', recycleHours: 3,
    cameras: [{ name: 'Gate', channel: 2 }],
  }));
  assert.equal(c.encoder, 'h264_vaapi');
  assert.deepEqual(c.retired, ['pythonPath', 'tunnelScript', 'recycleHours', 'secretsDir']);
});

test('a camera with a source URL does not need the DVR', () => {
  const [d] = parseConfig(raw({ cameras: [{ name: 'Yard', channel: 1, source: ' rtsp://nvr/1 ' }] })).dvrs;
  assert.equal(d.cameras[0].source, 'rtsp://nvr/1');
  assert.equal(usesDvr(d), false);
  assert.equal(usesDvr(parseConfig(raw({ cameras: [{ name: 'Yard', channel: 1, source: 'rtsp://nvr/1' }, { name: 'Gate', channel: 2 }] })).dvrs[0]), true);
});

test('FFmpeg: configured, else the system one for VAAPI, else the bundled one', () => {
  assert.equal(resolveFfmpeg('/opt/ffmpeg', 'libx264', '/bundled'), '/opt/ffmpeg');
  assert.equal(resolveFfmpeg('', 'h264_vaapi', '/bundled'), 'ffmpeg');
  assert.equal(resolveFfmpeg('', 'libx264', '/bundled'), '/bundled');
  assert.equal(resolveFfmpeg('', 'h264_v4l2m2m', undefined), 'ffmpeg');
});

// ------------------------------------------------------------------ credentials

test('credentials come only from the settings', () => {
  const [c] = parseConfig(raw({
    username: 'admin', password: 'pw', clientUsername: 'cu', clientUserkey: 'ck', cameras: [{ name: 'A', channel: 1 }],
  })).dvrs;
  const creds = credentialsOf(c);
  assert.deepEqual(creds, { username: 'admin', password: 'pw', clientUsername: 'cu', clientUserkey: 'ck' });
  assert.deepEqual(missingCredentials(c, creds), []);
});

test('missing credentials are named, never shown', () => {
  const [c] = parseConfig(raw({ password: 'secret', cameras: [{ name: 'A', channel: 1 }] })).dvrs;
  const missing = missingCredentials(c, credentialsOf(c));
  assert.deepEqual(missing, ['the DVR login (username and password)', 'the InstaOn client username and key']);
  assert.ok(!missing.join(' ').includes('secret'));
  const [easy] = parseConfig(raw({ profile: 'easy4ip', username: 'u', password: 'p', cameras: [] })).dvrs;
  assert.deepEqual(missingCredentials(easy, credentialsOf(easy)), [], 'easy4ip needs no client key');
});

test('camera mode: listed cameras mean "pick", none means "all"', () => {
  const base = { platform: 'InstaOnDVR', serial: 'ABCDEFGH12345678' } as PlatformConfig;
  const dvr = (o: Record<string, unknown>) => parseConfig({ ...base, ...o }).dvrs[0];
  assert.equal(dvr({ cameras: [{ name: 'Gate', channel: 1 }] }).cameraMode, 'pick');
  assert.equal(dvr({}).cameraMode, 'all');
  assert.equal(dvr({ cameras: [{ name: 'Gate', channel: 1 }], cameraMode: 'all' }).cameraMode, 'all');
  assert.equal(usesDvr(dvr({ cameraMode: 'all' })), true);
  assert.equal(usesDvr(dvr({ cameras: [{ name: 'U', channel: 9, source: 'rtsp://x/y' }] })), false);
});

// ------------------------------------------------------------------ several DVRs

test('DVRs in `dvrs`, each with its own settings; the InstaOn client identity is shared', () => {
  const c = parseConfig(raw({
    clientUsername: 'cu', clientUserkey: 'ck', encoder: 'h264_vaapi',
    dvrs: [
      { serial: 'ABCDEFGH12345678', username: 'admin', password: 'pw', cameras: [{ name: 'Gate', channel: 1 }], tunnelPort: 18600 },
      { name: ' Office ', serial: 'OFFICE0012345678', profile: 'easy4ip', username: 'u2', password: 'p2', mode: 'relay' },
      { serial: 'SHOP000012345678', username: 'u3', password: 'p3', clientUserkey: 'own', cameras: [{ channel: 4 }] },
      'junk', null, [],
    ],
  }));
  assert.equal(c.encoder, 'h264_vaapi', 'encoder settings stay shared');
  assert.deepEqual(c.dvrs.map((d) => [d.name, d.serial, d.profile, d.mode, d.cameraMode, d.tunnelPort]), [
    ['DVR 1', 'ABCDEFGH12345678', 'instaon', 'auto', 'pick', 18600],
    ['Office', 'OFFICE0012345678', 'easy4ip', 'relay', 'all', 0],
    ['DVR 3', 'SHOP000012345678', 'instaon', 'auto', 'pick', 0],
  ]);
  assert.deepEqual(c.dvrs.map((d) => [d.clientUsername, d.clientUserkey]), [['cu', 'ck'], ['cu', 'ck'], ['cu', 'own']]);
  assert.deepEqual(c.dvrs[2].cameras, [{ name: 'Camera 4', channel: 4 }]);
  assert.deepEqual(c.retired, []);
});

test('with DVRs in `dvrs`, top-level DVR settings left over from 0.2 are ignored and listed as unused', () => {
  // As the Homebridge UI saves it after the move: it keeps the keys the settings page removed.
  const c = parseConfig(raw({
    serial: 'ABCDEFGH12345678', username: 'admin', password: 'pw', cameraMode: 'pick', cameras: [{ name: 'Gate', channel: 1 }],
    dvrName: 'Old', clientUsername: 'cu', clientUserkey: 'ck',
    dvrs: [{ serial: 'ABCDEFGH12345678', username: 'admin', password: 'pw', cameras: [{ name: 'Gate', channel: 1 }] }],
  }));
  assert.equal(c.dvrs.length, 1);
  assert.equal(c.dvrs[0].name, 'DVR');
  assert.deepEqual(c.retired, ['serial', 'username', 'password', 'cameraMode', 'cameras', 'dvrName']);
  assert.ok(!c.retired.includes('clientUsername'), 'the client identity is shared, not a DVR setting');
});

test('one DVR in `dvrs` (as the settings page saves it) is read like one at the top level', () => {
  const top = parseConfig(raw({ serial: 'AAAAAAAA11111111', username: 'u', password: 'p', clientUsername: 'cu', clientUserkey: 'ck' }));
  const inList = parseConfig(raw({ clientUsername: 'cu', clientUserkey: 'ck', dvrs: [{ serial: 'AAAAAAAA11111111', username: 'u', password: 'p' }] }));
  assert.deepEqual(inList.dvrs, top.dvrs);
  assert.equal(inList.dvrs[0].name, 'DVR', 'one DVR keeps the log label it had');
});

test('a 0.2 config (no `dvrs`) is one DVR at the top level, which can be named', () => {
  assert.equal(parseConfig(raw({ dvrName: 'Home', serial: 'AAAAAAAA11111111' })).dvrs[0].name, 'Home');
  assert.equal(parseConfig(raw({ dvrs: [] })).dvrs.length, 1, 'with no DVR anywhere, the top level is still checked (and reported)');
});
