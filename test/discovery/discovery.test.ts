import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { PlatformConfig } from 'homebridge';
import type { Tunnel, TunnelOptions } from 'dahua-instaon-p2p';

import { parseConfig } from '../../src/config/config.js';
import { discoverCameras } from '../../src/discovery/discover.js';
import { digestAuthorization, dvrGet, parseChannels } from '../../src/discovery/dvrHttp.js';
import { fakeHttpConnection, type Routes } from '../helpers/fakeDvr.js';

test('Digest login matches the RFC 2617 worked example', () => {
  const challenge = 'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", ' +
    'opaque="5ccc069c403ebaf9f0171e9517f40e41"';
  const auth = digestAuthorization(challenge, { username: 'Mufasa', password: 'Circle Of Life' }, '/dir/index.html', '0a4f113b');
  assert.match(auth, /response="6629fae49393a05397450978507c4ef1"/);
  assert.match(auth, /qop=auth, nc=00000001, cnonce="0a4f113b", opaque="5ccc069c403ebaf9f0171e9517f40e41"$/);
});

const TITLES = 'table.ChannelTitle[0].Name=Gate\r\ntable.ChannelTitle[1].Name=Yard\r\ntable.ChannelTitle[2].Name=\r\n';
const REMOTE = [
  'table.RemoteDevice.uuid:System_CONFIG_NETCAMERA_INFO_0.Enable=true',
  'table.RemoteDevice.uuid:System_CONFIG_NETCAMERA_INFO_0.Password=cam-secret-0',
  'table.RemoteDevice.uuid:System_CONFIG_NETCAMERA_INFO_1.Enable=true',
  'table.RemoteDevice.uuid:System_CONFIG_NETCAMERA_INFO_1.UserName=admin',
  'table.RemoteDevice.uuid:System_CONFIG_NETCAMERA_INFO_2.Enable=false',
].join('\r\n');

test('channels: names, which have a camera, and nothing else from RemoteDevice', () => {
  const channels = parseChannels(3, TITLES, REMOTE);
  assert.deepEqual(channels, [
    { channel: 1, name: 'Gate', enabled: true },
    { channel: 2, name: 'Yard', enabled: true },
    { channel: 3, name: 'Channel 3', enabled: false },
  ]);
  assert.ok(!JSON.stringify(channels).includes('cam-secret'));
  assert.deepEqual(parseChannels(1, TITLES), [{ channel: 1, name: 'Gate' }], 'a DVR without RemoteDevice');
});

test('dvrGet logs in with Digest, and reports a wrong login plainly', async () => {
  const routes: Routes = { '/cgi-bin/magicBox.cgi?action=getDeviceType': 'type=TEST-NVR\r\n' };
  const seen: string[] = [];
  const body = await dvrGet(async () => fakeHttpConnection(routes, seen), '/cgi-bin/magicBox.cgi?action=getDeviceType', { username: 'admin', password: 'x' });
  assert.equal(body.trim(), 'type=TEST-NVR');
  assert.equal(seen.length, 2, 'challenge, then the authorised request');
  await assert.rejects(dvrGet(async () => fakeHttpConnection(routes), '/cgi-bin/magicBox.cgi?action=getDeviceType', { username: 'bob', password: 'x' }),
    /rejected the username or password/);
  await assert.rejects(dvrGet(async () => fakeHttpConnection(routes), '/cgi-bin/nothing.cgi', { username: 'admin', password: 'x' }),
    /HTTP 400/);
});

// ------------------------------------------------------------------ discoverCameras

const ROUTES: Routes = {
  '/cgi-bin/configManager.cgi?action=getConfig': (q) => (q.includes('ChannelTitle') ? TITLES : q.includes('RemoteDevice') ? REMOTE : ''),
  '/cgi-bin/magicBox.cgi?action=getDeviceType': 'type=TEST-NVR\r\n',
  '/cgi-bin/magicBox.cgi?action=getProductDefinition': 'table.MaxRemoteInputChannels=3\r\n',
};

const config = (o: Record<string, unknown> = {}) => parseConfig({
  platform: 'InstaOnDVR', serial: 'ABCDEFGH12345678', username: 'admin', password: 'pw',
  clientUsername: 'cu', clientUserkey: 'ck', cameras: [], ...o,
} as PlatformConfig, '/bundled/ffmpeg').dvrs[0];

function fakeTunnel() {
  const state = { closed: '', opts: undefined as TunnelOptions | undefined, ports: [] as number[] };
  const open = async (opts: TunnelOptions) => {
    state.opts = opts;
    return {
      connect: async (port: number) => {
        state.ports.push(port);
        return fakeHttpConnection(ROUTES);
      },
      close: (reason: string) => (state.closed = reason),
      stats: { mode: 'direct' },
    } as unknown as Tunnel;
  };
  return { state, open };
}

test('discovery lists the channels, with thumbnails of those that have a camera, and closes the session', async () => {
  const { state, open } = fakeTunnel();
  const captured: number[] = [];
  const result = await discoverCameras(config(), 'ffmpeg', {
    open,
    capture: (async (_t: Tunnel, o: { channel: number }) => {
      captured.push(o.channel);
      if (o.channel === 2) {
        throw new Error('no keyframe in time');
      }
      const audio = o.channel === 1 ? { codec: 'pcmu', encoding: 'PCMU', sampleRate: 8000, channels: 1 } : null;
      return { frame: { codec: 'h265', data: Buffer.from([0, 0, 0, 1]), keyframe: true, timestamp: 0 }, bytes: 0, ms: 1, audio };
    }) as never,
    toJpeg: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  });
  assert.equal(result.model, 'TEST-NVR');
  assert.equal(result.mode, 'direct');
  assert.deepEqual(result.channels.map((c) => [c.channel, c.name, c.enabled]), [[1, 'Gate', true], [2, 'Yard', true], [3, 'Channel 3', false]]);
  assert.deepEqual(captured.sort(), [1, 2], 'no thumbnail for the channel without a camera');
  assert.equal(result.channels[0].thumbnail, 'data:image/jpeg;base64,/9j/2Q==');
  assert.equal(result.channels[1].thumbnailError, 'no keyframe in time');
  assert.equal(result.channels[0].sound, 'G.711 µ-law, 8 kHz');
  assert.equal(result.channels[1].sound, undefined, 'unknown when the stream could not be opened');
  assert.equal(result.channels[2].sound, undefined);
  assert.ok(state.ports.every((p) => p === 80));
  assert.equal(state.closed, 'discovery done');
  assert.deepEqual(state.opts?.client, { username: 'cu', userkey: 'ck' });
  assert.ok(!JSON.stringify(result).includes('cam-secret'));
});

test('discovery asks for what is missing before connecting', async () => {
  const { state, open } = fakeTunnel();
  await assert.rejects(discoverCameras(config({ serial: '', clientUserkey: '' }), 'ffmpeg', { open }),
    /Please enter the DVR serial number and the InstaOn client username and key first/);
  assert.equal(state.opts, undefined, 'no session opened');
});

test('the session is closed even when the DVR fails', async () => {
  let closed = false;
  const open = async () => ({
    connect: async () => {
      throw new Error('device refused the connection');
    },
    close: () => (closed = true),
    stats: { mode: 'relay' },
  }) as unknown as Tunnel;
  await assert.rejects(discoverCameras(config(), 'ffmpeg', { open }), /device refused/);
  assert.equal(closed, true);
});
