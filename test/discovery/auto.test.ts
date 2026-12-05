import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DeviceAuthFailed, DeviceBusy, MissingClientCredentials } from 'dahua-instaon-p2p';

import { homeKitName, planAutoCameras } from '../../src/discovery/auto.js';
import { explainConnectError } from '../../src/discovery/explain.js';

test('all cameras: adds new channels with a camera, keeps the rest', () => {
  const plan = planAutoCameras([
    { channel: 1, name: 'Gate', enabled: true },
    { channel: 2, name: 'Yard', enabled: true },
    { channel: 3, name: 'Channel3', enabled: false },
  ], [1]);
  assert.deepEqual(plan.add.map((c) => c.channel), [2]);
  assert.deepEqual(plan.remove, []);
  assert.deepEqual(plan.probe, []);
});

test('all cameras: removes only what the DVR reports as switched off', () => {
  const plan = planAutoCameras([{ channel: 1, name: 'Gate', enabled: false }, { channel: 2, name: 'Yard', enabled: true }], [1, 2, 9]);
  assert.deepEqual(plan.remove, [1], 'channel 9, not in the answer at all, stays');
  assert.deepEqual(planAutoCameras([], [1, 2]).remove, [], 'an empty answer removes nothing');
});

test('all cameras: an analog DVR (no camera status) gets its channels checked for a picture', () => {
  const plan = planAutoCameras([{ channel: 1, name: 'A' }, { channel: 2, name: 'B' }], [2]);
  assert.deepEqual(plan.probe.map((c) => c.channel), [1]);
  assert.deepEqual(plan.add, []);
});

test('camera names are made HomeKit-safe', () => {
  assert.equal(homeKitName('1st Floor', 7), '1st Floor');
  assert.equal(homeKitName('  Gate #2 (old) ', 2), 'Gate 2 old');
  assert.equal(homeKitName('***', 4), 'Camera 4');
  assert.equal(homeKitName('Café', 5), 'Café');
});

test('connection failures are explained step by step', () => {
  const x = (err: unknown, p: 'instaon' | 'easy4ip' = 'instaon') => explainConnectError(err, p);
  assert.match(x(new MissingClientCredentials('instaon', 'U', 'K')), /enter the InstaOn client username and key/);
  assert.match(x(new DeviceAuthFailed('403')), /DVR rejected the username or password/);
  assert.match(x(new Error('the DVR rejected the username or password')), /DVR rejected/);
  assert.match(x(new DeviceBusy()), /no free P2P session/);
  assert.match(x(Object.assign(new Error('getaddrinfo EAI_AGAIN instaonserver.com'), { code: 'EAI_AGAIN' })), /can't reach the InstaOn cloud/);
  assert.match(x(Object.assign(new Error('Unauthorized'), { code: 401 })), /rejected the client username or key/);
  assert.match(x(new Error('device 2408…8600 is not online in the cloud')), /doesn't see this DVR online.*serial/);
  assert.match(x(new Error('timeout waiting for 1.2.3.4:8800'), 'easy4ip'), /Easy4ip cloud didn't answer/);
  assert.match(x(new Error('/probe/device/ZZZZ0000ZZZZ0000: 404 Not Found')), /doesn't know this serial number/);
  assert.match(x(new Error('something odd')), /^Could not connect: something odd$/);
});
