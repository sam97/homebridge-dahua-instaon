import { existsSync } from 'node:fs';
import path from 'node:path';

import bundledFfmpeg from 'ffmpeg-for-homebridge';
import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

import { CameraStreamingDelegate } from './camera/streamingDelegate.js';
import { SnapshotCache } from './camera/snapshot.js';
import { DvrSource, UrlSource, type StreamSource } from './camera/source.js';
import type { CameraConfig, PluginConfig } from './config/config.js';
import { parseConfig, usesDvr } from './config/config.js';
import type { Credentials } from './config/credentials.js';
import { loadCredentials, missingCredentials } from './config/credentials.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { TunnelLease } from './tunnel/lease.js';
import { LibraryTunnel } from './tunnel/tunnel.js';

interface CameraRuntime {
  snapshots: SnapshotCache;
  delegate: CameraStreamingDelegate;
}

const MANUFACTURER = { instaon: 'CP Plus / InstaOn', easy4ip: 'Dahua / Easy4ip' } as const;

/**
 * One P2P session to the DVR (the library's tunnel), shared by every camera: each RTSP client
 * gets its own connection inside it. On top, an H.265 -> H.264 HomeKit camera per channel.
 *
 * One session matters: the DVR serves at most 4 P2P sessions, and a dropped one keeps its slot
 * for up to ~1.5 min, so a session per camera would lock the DVR out after a restart.
 */
export class DvrPlatform implements DynamicPlatformPlugin {
  private readonly config: PluginConfig;
  private readonly cached = new Map<string, PlatformAccessory>();
  private readonly runtimes: CameraRuntime[] = [];
  private tunnel?: LibraryTunnel;

  constructor(
    private readonly log: Logging,
    rawConfig: PlatformConfig,
    private readonly api: API,
  ) {
    this.config = parseConfig(rawConfig, bundledFfmpeg);

    this.api.on('didFinishLaunching', () => {
      this.launch().catch((err: Error) => this.log.error(`Could not start: ${err.message}`));
    });
    this.api.on('shutdown', () => void this.shutdown());
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory);
  }

  private async launch(): Promise<void> {
    const credentials = this.preflight();
    if (!credentials) {
      return;
    }
    if (this.config.retired.length) {
      this.log.info(`These settings are no longer used and can be removed: ${this.config.retired.join(', ')}`);
    }
    this.log.debug(`Using FFmpeg at ${this.config.ffmpegPath} with ${this.config.encoder}`);

    if (usesDvr(this.config)) {
      this.tunnel = new LibraryTunnel(this.log, 'DVR', {
        serial: this.config.serial,
        profile: this.config.profile,
        mode: this.config.mode,
        ...credentials,
        port: this.config.tunnelPort,
        debug: this.config.debugTunnel,
      });
      await this.tunnel.start();
    }

    const wanted = new Set<string>();
    for (const camera of this.config.cameras) {
      // The UUID scheme is kept from homebridge-instaon, so cameras keep their HomeKit identity.
      const uuid = this.api.hap.uuid.generate(`instaon:${this.config.serial}:${camera.channel}`);
      wanted.add(uuid);
      const source: StreamSource = camera.source
        ? new UrlSource(camera.source)
        : new DvrSource(this.tunnel!, credentials, camera.channel);
      this.runtimes.push(this.setupCamera(camera, uuid, source));
    }

    const stale = [...this.cached.entries()].filter(([uuid]) => !wanted.has(uuid)).map(([, acc]) => acc);
    if (stale.length) {
      this.log.info(`Removing ${stale.length} camera(s) no longer in the config: ${stale.map((a) => a.displayName).join(', ')}`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
  }

  /** Checks the configuration. Returns the credentials, or undefined (after logging why) if not ready to start. */
  private preflight(): Credentials | undefined {
    const c = this.config;
    const problems: string[] = [];
    if (c.cameras.length === 0) {
      problems.push('no cameras configured (please add at least one, with a name and a channel)');
    }
    const channels = c.cameras.map((cam) => cam.channel);
    if (new Set(channels).size !== channels.length) {
      problems.push('each camera needs a distinct channel');
    }
    if (c.encoder === 'h264_vaapi' && !existsSync(c.vaapiDevice)) {
      problems.push(`vaapiDevice not found: ${c.vaapiDevice} (please set the encoder to libx264)`);
    }
    if (path.isAbsolute(c.ffmpegPath) && !existsSync(c.ffmpegPath)) {
      problems.push(`ffmpegPath not found: ${c.ffmpegPath}`);
    }

    let credentials: Credentials | undefined;
    try {
      credentials = loadCredentials(c);
    } catch (err) {
      problems.push((err as Error).message);
    }
    if (usesDvr(c)) {
      if (!/^\w{8,}$/.test(c.serial)) {
        problems.push('"serial" is missing or invalid');
      }
      if (credentials) {
        for (const m of missingCredentials(c, credentials)) {
          problems.push(`${m} ${c.secretsDir ? `is missing (in the settings, and in ${c.secretsDir})` : 'is missing'}`);
        }
      }
    }

    if (problems.length || !credentials) {
      for (const p of problems) {
        this.log.error(`Configuration problem: ${p}`);
      }
      this.log.error('Not starting. Please fix the configuration above and restart Homebridge.');
      return undefined;
    }
    return credentials;
  }

  private setupCamera(camera: CameraConfig, uuid: string, source: StreamSource): CameraRuntime {
    const label = `${camera.name} (ch ${camera.channel})`;
    // Per camera: live view and snapshot grabs take turns.
    const lease = new TunnelLease();
    const snapshots = new SnapshotCache(this.log, label, this.config, source, lease);
    const delegate = new CameraStreamingDelegate(this.api, this.log, label, this.config, source, lease, snapshots);

    const controller = new this.api.hap.CameraController({
      cameraStreamCount: 1, // one live view per camera (it shares the lease with snapshots)
      delegate,
      streamingOptions: delegate.streamingOptions(),
    });
    delegate.controller = controller;

    let accessory = this.cached.get(uuid);
    const isNew = !accessory;
    if (!accessory) {
      accessory = new this.api.platformAccessory(camera.name, uuid, this.api.hap.Categories.CAMERA);
    }
    accessory.context.channel = camera.channel;
    if (accessory.displayName !== camera.name) {
      // A renamed camera keeps its UUID (and pairing); the Home app may keep its own name for it.
      this.log.info(`Renaming camera "${accessory.displayName}" to "${camera.name}"`);
      accessory.displayName = camera.name;
    }

    const { Service, Characteristic } = this.api.hap;
    accessory.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Name, camera.name)
      .setCharacteristic(Characteristic.Manufacturer, camera.source ? 'RTSP source' : MANUFACTURER[this.config.profile])
      .setCharacteristic(Characteristic.Model, 'DVR channel')
      .setCharacteristic(Characteristic.SerialNumber, `${this.config.serial || 'source'}-${camera.channel}`)
      .setCharacteristic(Characteristic.FirmwareRevision, '1.0.0');

    accessory.configureController(controller);

    if (isNew) {
      this.log.info(`Adding camera ${label}`);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    } else {
      this.log.info(`Restoring camera ${label}`);
      this.api.updatePlatformAccessories([accessory]);
    }

    return { snapshots, delegate };
  }

  private async shutdown(): Promise<void> {
    // Homebridge exits right after 'shutdown' handlers return, so every FFmpeg gets its SIGTERM
    // synchronously here (each stop below signals before its first await).
    await Promise.all([
      ...this.runtimes.map((r) => {
        r.snapshots.stop();
        return r.delegate.stopAll();
      }),
      this.tunnel?.stop(),
    ]);
  }
}
