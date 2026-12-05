import assert from 'node:assert/strict';
import { test } from 'node:test';

import { LibraryTunnel, type TunnelSettings } from '../../src/tunnel/tunnel.js';
import { FakeSupervisor, fakeLog } from '../helpers/fakes.js';

const settings: TunnelSettings = {
  serial: 'ABCDEFGH12345678',
  profile: 'instaon',
  mode: 'auto',
  username: 'admin',
  password: 'dvr-secret',
  clientUsername: 'client',
  clientUserkey: 'client-secret',
  port: 18600,
  debug: false,
};

function make(over: Partial<TunnelSettings> = {}) {
  const log = fakeLog();
  let sup!: FakeSupervisor;
  const tunnel = new LibraryTunnel(log, 'DVR', { ...settings, ...over }, (opts) => (sup = new FakeSupervisor(opts)));
  return { log, tunnel, sup };
}

test('passes the settings to the library', () => {
  const { sup } = make();
  assert.equal(sup.opts.serial, 'ABCDEFGH12345678');
  assert.equal(sup.opts.profile, 'instaon');
  assert.equal(sup.opts.mode, 'auto');
  assert.deepEqual(sup.opts.client, { username: 'client', userkey: 'client-secret' });
  assert.deepEqual(sup.opts.auth, { username: 'admin', password: 'dvr-secret' });
  assert.equal(sup.opts.keepAlive, 'always');
  assert.equal(sup.opts.realms, 'concurrent');
  assert.equal(make({ profile: 'easy4ip' }).sup.opts.client, undefined, 'easy4ip uses its built-in client');
});

test('start() opens the local port on 127.0.0.1 for the device RTSP port', async () => {
  const { tunnel, sup } = make();
  await tunnel.start();
  assert.deepEqual(sup.listened, { host: '127.0.0.1', port: 18600, targetPort: 554 });
  assert.equal(tunnel.port, 18600);
  const auto = make({ port: 0 });
  await auto.tunnel.start();
  assert.equal(auto.tunnel.port, 40123, 'an automatic port is whatever the library picked');
});

test('a port that is taken stops the library and says which port', async () => {
  const { tunnel, sup } = make();
  sup.listenError = new Error('listen EADDRINUSE');
  await assert.rejects(tunnel.start(), /could not open 127.0.0.1:18600: listen EADDRINUSE/);
  assert.equal(sup.state, 'stopped');
});

test('states map onto the plugin states, and ready/down are passed on', async () => {
  const { tunnel, sup, log } = make();
  const events: string[] = [];
  tunnel.on('ready', () => events.push('ready'));
  tunnel.on('down', () => events.push('down'));
  await tunnel.start();
  assert.equal(tunnel.state, 'starting');
  sup.set('connecting');
  assert.equal(tunnel.ready, false);
  sup.set('ready', 'direct, 6111 ms');
  assert.equal(tunnel.state, 'ready');
  assert.equal(tunnel.ready, true);
  sup.emit('down', 'stalled');
  sup.set('backoff', 'stalled; retrying in 5 s');
  assert.equal(tunnel.state, 'backoff');
  assert.deepEqual(events, ['ready', 'down']);
  assert.ok(log.lines.some((l) => l.level === 'info' && l.msg === '[DVR] tunnel ready on 127.0.0.1:18600 (direct, 6111 ms)'));
  assert.ok(log.lines.some((l) => l.level === 'warn' && l.msg === '[DVR] tunnel down: stalled; retrying in 5 s'));
});

test('waitReady resolves when a session comes up, or false on timeout', async () => {
  const { tunnel, sup } = make();
  assert.equal(await tunnel.waitReady(20), false);
  const waiting = tunnel.waitReady(1000);
  sup.set('ready');
  assert.equal(await waiting, true);
});

test('the library giving up is an error; our own stop is not', async () => {
  const a = make();
  a.sup.set('stopped', 'the instaon profile needs a client username and key');
  assert.ok(a.log.lines.some((l) => l.level === 'error' && /tunnel stopped: the instaon profile needs.*restart Homebridge/.test(l.msg)));

  const b = make();
  await b.tunnel.stop();
  assert.equal(b.sup.stoppedWith, 'Homebridge is shutting down');
  assert.ok(!b.log.lines.some((l) => l.level === 'error'));
});

test('notices are warnings; protocol messages are debug unless asked for', () => {
  const quiet = make();
  quiet.sup.emit('notice', 'device refused a concurrent connection');
  quiet.sup.opts.log?.('relay-channel 200');
  assert.ok(quiet.log.lines.some((l) => l.level === 'warn' && l.msg === '[DVR] device refused a concurrent connection'));
  assert.ok(quiet.log.lines.some((l) => l.level === 'debug' && l.msg === '[DVR] p2p: relay-channel 200'));

  const loud = make({ debug: true });
  loud.sup.opts.log?.('relay-channel 200');
  assert.ok(loud.log.lines.some((l) => l.level === 'info' && l.msg === '[DVR] p2p: relay-channel 200'));
});

test('nothing logged by the adapter contains a credential', async () => {
  const { tunnel, sup, log } = make();
  await tunnel.start();
  sup.set('connecting');
  sup.set('ready', 'direct, 6000 ms');
  sup.set('backoff', 'stalled');
  await tunnel.stop();
  const all = log.lines.map((l) => l.msg).join('\n');
  for (const secret of ['dvr-secret', 'client-secret']) {
    assert.ok(!all.includes(secret), `${secret} leaked`);
  }
});

test('connections to other DVR ports go through the same session', async () => {
  const { tunnel, sup } = make();
  await assert.rejects(tunnel.connect(80), /no device/);
  assert.deepEqual(sup.connected, [80]);
  assert.equal(tunnel.session, null);
});
