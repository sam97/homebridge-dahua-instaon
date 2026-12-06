import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { answer, RingServer, type RingHandler } from '../../src/doorbell/trigger.js';
import { fakeLog } from '../helpers/fakes.js';

const PORT = 8590;
const local = { host: `127.0.0.1:${PORT}` };
const list = () => [{ channel: 1, name: 'Main Gate' }];

function recorder(): RingHandler & { calls: (number | undefined)[] } {
  const calls: (number | undefined)[] = [];
  return Object.assign((channel: number | undefined) => {
    calls.push(channel);
    return { status: 200, body: { ok: true, channel } };
  }, { calls });
}

test('POST /ring rings, with or without a channel', () => {
  const ring = recorder();
  assert.equal(answer({ method: 'POST', url: '/ring', headers: local }, PORT, ring, list).status, 200);
  assert.equal(answer({ method: 'POST', url: '/ring?channel=2', headers: local }, PORT, ring, list).status, 200);
  assert.deepEqual(ring.calls, [undefined, 2]);
});

test('a bad channel, a wrong method or path is refused without ringing', () => {
  const ring = recorder();
  assert.equal(answer({ method: 'POST', url: '/ring?channel=x', headers: local }, PORT, ring, list).status, 400);
  assert.equal(answer({ method: 'POST', url: '/ring?channel=0', headers: local }, PORT, ring, list).status, 400);
  assert.equal(answer({ method: 'GET', url: '/ring', headers: local }, PORT, ring, list).status, 405);
  assert.equal(answer({ method: 'POST', url: '/other', headers: local }, PORT, ring, list).status, 404);
  assert.deepEqual(ring.calls, []);
});

test('web pages cannot ring: an Origin header or a foreign Host is refused', () => {
  const ring = recorder();
  const fromPage = { ...local, origin: 'https://example.com' };
  assert.equal(answer({ method: 'POST', url: '/ring', headers: fromPage }, PORT, ring, list).status, 403);
  const rebound = { host: `evil.example:${PORT}` };
  assert.equal(answer({ method: 'POST', url: '/ring', headers: rebound }, PORT, ring, list).status, 403);
  assert.equal(answer({ method: 'POST', url: '/ring', headers: { host: `localhost:${PORT}` } }, PORT, ring, list).status, 200);
  assert.deepEqual(ring.calls, [undefined]);
});

test('GET /doorbells lists them', () => {
  const reply = answer({ method: 'GET', url: '/doorbells', headers: local }, PORT, recorder(), list);
  assert.deepEqual(reply, { status: 200, body: { ok: true, doorbells: list() } });
});

/** A request like curl's: no Origin header. */
function request(port: number, method: string, path: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('the server answers on 127.0.0.1, and reports a port in use', async () => {
  const ring = recorder();
  const server = new RingServer(fakeLog(), 0, ring, list);
  const port = await server.start();
  try {
    assert.deepEqual(await request(port, 'POST', '/ring?channel=1'), { status: 200, body: { ok: true, channel: 1 } });
    assert.equal((await request(port, 'GET', '/doorbells')).status, 200);
    assert.deepEqual(ring.calls, [1]);

    const second = new RingServer(fakeLog(), port, ring, list);
    await assert.rejects(second.start(), /EADDRINUSE/);
  } finally {
    await server.stop();
  }
});
