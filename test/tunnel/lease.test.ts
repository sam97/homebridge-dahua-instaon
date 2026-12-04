import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TunnelLease } from '../../src/tunnel/lease.js';

test('a snapshot only runs while the camera is free', () => {
  const lease = new TunnelLease();
  const release = lease.trySnapshot(() => {});
  assert.ok(release);
  assert.equal(lease.busy, true);
  assert.equal(lease.trySnapshot(() => {}), null);
  release();
  assert.equal(lease.busy, false);
});

test('live view stops a running snapshot and takes over', async () => {
  const lease = new TunnelLease();
  let aborted = false;
  const release: () => void = lease.trySnapshot(() => {
    aborted = true;
    setTimeout(release, 10); // the snapshot's FFmpeg exits a moment later
  })!;
  const releaseLive = await lease.acquireLive(() => {});
  assert.equal(aborted, true);
  assert.equal(lease.liveActive, true);
  releaseLive();
  assert.equal(lease.busy, false);
});

test('a snapshot that does not exit in time is taken over anyway', async () => {
  const lease = new TunnelLease();
  lease.trySnapshot(() => {});
  const releaseLive = await lease.acquireLive(() => {}, 20);
  assert.equal(lease.liveActive, true);
  releaseLive();
});

test('a second live view on the same camera is refused', async () => {
  const lease = new TunnelLease();
  await lease.acquireLive(() => {});
  await assert.rejects(lease.acquireLive(() => {}), /already using this tunnel/);
});
