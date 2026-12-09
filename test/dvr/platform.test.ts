import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import * as hap from '@homebridge/hap-nodejs';
import type { API, PlatformAccessory, PlatformConfig } from 'homebridge';

import { DvrPlatform } from '../../src/platform.js';
import { fakeLog } from '../helpers/fakes.js';

// Several DVRs on a fake Homebridge. Every camera here has a source URL, so no DVR session is
// opened (nothing goes to the cloud); what is tested is which DVR keeps which accessory.

class FakeAccessory {
  context: Record<string, unknown> = {};
  constructor(public displayName: string, readonly UUID: string) {}
  getService() {
    const info = { setCharacteristic: () => info };
    return info;
  }
  configureController() {}
}

class FakeApi extends EventEmitter {
  readonly hap = hap;
  readonly platformAccessory = FakeAccessory;
  registered: string[] = [];
  unregistered: string[] = [];
  updated: string[] = [];
  registerPlatformAccessories(_p: string, _n: string, list: FakeAccessory[]) {
    this.registered.push(...list.map((a) => a.displayName));
  }
  unregisterPlatformAccessories(_p: string, _n: string, list: FakeAccessory[]) {
    this.unregistered.push(...list.map((a) => a.displayName));
  }
  updatePlatformAccessories(list: FakeAccessory[]) {
    this.updated.push(...list.map((a) => a.displayName));
  }
}

const A = 'AAAAAAAA11111111';
const B = 'BBBBBBBB22222222';
const uuid = (serial: string, channel: number) => hap.uuid.generate(`instaon:${serial}:${channel}`);

function cachedAccessory(name: string, serial: string, channel: number): PlatformAccessory {
  const a = new FakeAccessory(name, uuid(serial, channel));
  a.context.channel = channel;
  return a as unknown as PlatformAccessory;
}

async function run(raw: Record<string, unknown>, cached: PlatformAccessory[]) {
  const api = new FakeApi();
  const log = fakeLog();
  const platform = new DvrPlatform(log, {
    platform: 'InstaOnDVR', ffmpegPath: 'false', snapshotRefreshInterval: 0, ...raw,
  } as PlatformConfig, api as unknown as API);
  cached.forEach((a) => platform.configureAccessory(a));
  api.emit('didFinishLaunching');
  await new Promise((r) => setTimeout(r, 50));
  api.emit('shutdown');
  await new Promise((r) => setTimeout(r, 10));
  return { api, log, errors: log.lines.filter((l) => l.level === 'error').map((l) => l.msg) };
}

const cam = (name: string, channel: number) => ({ name, channel, source: `rtsp://127.0.0.1:1/${name}` });

test('two DVRs: each keeps its own cameras (same channel numbers), the stale one is removed', async () => {
  const { api, log, errors } = await run({
    dvrs: [{ serial: A, cameras: [cam('Gate', 1)] }, { name: 'Office', serial: B, cameras: [cam('Desk', 1), cam('Door', 2)] }],
  }, [cachedAccessory('Gate', A, 1), cachedAccessory('Old', A, 5), cachedAccessory('Desk', B, 1)]);
  assert.deepEqual(errors, []);
  assert.deepEqual(api.updated.sort(), ['Desk', 'Gate'], 'cached cameras of both DVRs are restored');
  assert.deepEqual(api.registered, ['Door']);
  assert.deepEqual(api.unregistered, ['Old']);
  const msgs = log.lines.map((l) => l.msg);
  assert.ok(msgs.includes('Restoring camera Gate (DVR 1 ch 1)'), 'with several DVRs, labels name the DVR');
  assert.ok(msgs.includes('Adding camera Door (Office ch 2)'));
});

test('one DVR: labels stay as before', async () => {
  const { log } = await run({ serial: A, cameras: [cam('Gate', 1)] }, []);
  assert.ok(log.lines.some((l) => l.msg === 'Adding camera Gate (ch 1)'));
});

test("a DVR with a configuration problem doesn't stop the others, and no camera is removed", async () => {
  const { api, errors } = await run({
    dvrs: [
      { serial: A, cameras: [cam('Gate', 1)] },
      { name: 'Office', serial: B, cameras: [{ name: 'Desk', channel: 1 }] }, // needs the DVR, has no login
    ],
  }, [cachedAccessory('Gate', A, 1), cachedAccessory('Desk', B, 1)]);
  assert.deepEqual(api.updated, ['Gate']);
  assert.deepEqual(api.unregistered, [], "Office's camera stays (it isn't gone from the config)");
  assert.ok(errors.some((e) => e.startsWith('Configuration problem (Office): the DVR login')), errors.join('\n'));
  assert.ok(errors.includes('1 of 2 DVRs did not start (see above); the others are running.'));
  assert.ok(!errors.some((e) => e.startsWith('Not starting')));
});

test('the same DVR twice, or the same tunnel port, is refused for the later one', async () => {
  const { api, errors } = await run({
    dvrs: [
      { serial: A, cameras: [cam('Gate', 1)], tunnelPort: 18600 },
      { name: 'Copy', serial: A, cameras: [cam('Gate again', 2)] },
      { name: 'Shop', serial: B, cameras: [cam('Till', 1)], tunnelPort: 18600 },
    ],
  }, []);
  assert.deepEqual(api.registered, ['Gate']);
  assert.ok(errors.includes('Configuration problem (Copy): it has the same serial number as "DVR 1": each DVR is listed once'));
  assert.ok(errors.includes('Configuration problem (Shop): its tunnel port 18600 is also "DVR 1"\'s: please use another, or 0 for automatic'));
});

test('when no DVR can start, nothing starts', async () => {
  const { api, errors } = await run({ serial: A, cameraMode: 'pick', cameras: [] }, [cachedAccessory('Gate', A, 1)]);
  assert.deepEqual([api.registered, api.updated, api.unregistered], [[], [], []]);
  assert.equal(errors.at(-1), 'Not starting. Please fix the configuration above and restart Homebridge.');
});

test('a DVR moved from the top level into `dvrs` keeps its cameras (same accessories, same labels)', async () => {
  const { api, log, errors } = await run({ dvrs: [{ serial: A, cameras: [cam('Gate', 1)] }] }, [cachedAccessory('Gate', A, 1)]);
  assert.deepEqual(errors, []);
  assert.deepEqual([api.updated, api.registered, api.unregistered], [['Gate'], [], []]);
  assert.ok(log.lines.some((l) => l.msg === 'Restoring camera Gate (ch 1)'));
});

test('top-level DVR settings left beside `dvrs` (as the Homebridge UI keeps them) are ignored, not a second DVR', async () => {
  const { api, log, errors } = await run({
    serial: A, cameraMode: 'pick', cameras: [cam('Gate', 1)],
    dvrs: [{ serial: A, cameras: [cam('Gate', 1)] }],
  }, [cachedAccessory('Gate', A, 1)]);
  assert.deepEqual(errors, []);
  assert.deepEqual([api.updated, api.registered, api.unregistered], [['Gate'], [], []]);
  assert.ok(log.lines.some((l) => l.msg === 'Restoring camera Gate (ch 1)'));
  assert.ok(log.lines.some((l) => l.msg === 'These settings are no longer used and can be removed: serial, cameraMode, cameras'));
});
