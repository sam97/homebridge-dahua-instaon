import { captureKeyframe } from 'dahua-instaon-p2p';
import type { API, Logging, PlatformAccessory } from 'homebridge';

import type { LiveAudioCodec } from '../camera/audio.js';
import { CameraStreamingDelegate } from '../camera/streamingDelegate.js';
import { SnapshotCache } from '../camera/snapshot.js';
import { DvrSource, UrlSource, type StreamSource } from '../camera/source.js';
import type { CameraConfig, DvrConfig, PluginConfig } from '../config/config.js';
import { usesDvr } from '../config/config.js';
import type { Credentials } from '../config/credentials.js';
import { PLATFORM_NAME, PLUGIN_NAME } from '../settings.js';
import { homeKitName, planAutoCameras } from '../discovery/auto.js';
import { readDvr, type ChannelInfo } from '../discovery/dvrHttp.js';
import { TunnelLease } from '../tunnel/lease.js';
import { LibraryTunnel } from '../tunnel/tunnel.js';

interface CameraRuntime {
  snapshots: SnapshotCache;
  delegate: CameraStreamingDelegate;
}

/** What a DVR shares with the others: the platform's settings and Homebridge's accessory cache. */
export interface DvrHost {
  readonly log: Logging;
  readonly api: API;
  readonly config: PluginConfig;
  /** The codec for live-view sound, decided once at startup (null: no sound). */
  readonly liveAudio: LiveAudioCodec | null;
  /** Every cached accessory of the plugin, whichever DVR it belongs to. */
  readonly cached: Map<string, PlatformAccessory>;
}

const MANUFACTURER = { instaon: 'CP Plus / InstaOn', easy4ip: 'Dahua / Easy4ip' } as const;
const RETRY_DISCOVERY_MS = 15 * 60_000;
const DVR_HTTP_PORT = 80;

/**
 * One DVR: one P2P session (the library's tunnel), shared by its cameras: each RTSP client gets
 * its own connection inside it. On top, an H.265 -> H.264 HomeKit camera per channel.
 *
 * One session matters: the DVR serves at most 4 P2P sessions, and a dropped one keeps its slot
 * for up to ~1.5 min, so a session per camera would lock the DVR out after a restart.
 */
export class Dvr {
  private readonly runtimes = new Map<string, CameraRuntime>();
  private tunnel?: LibraryTunnel;
  private stopping = false;

  /** `several`: there is more than one DVR, so its log lines and camera labels name it. */
  constructor(
    private readonly host: DvrHost,
    readonly settings: DvrConfig,
    private readonly credentials: Credentials,
    private readonly several: boolean,
  ) {}

  /** The UUID scheme is kept from homebridge-instaon, so cameras keep their HomeKit identity. */
  uuidFor(channel: number): string {
    return this.host.api.hap.uuid.generate(`instaon:${this.settings.serial}:${channel}`);
  }

  /** True for a cached accessory that is one of this DVR's channels. */
  owns(accessory: PlatformAccessory): boolean {
    const channel = accessory.context.channel;
    return Number.isInteger(channel) && this.uuidFor(channel) === accessory.UUID;
  }

  /**
   * Opens the session and shows the cameras. Resolves with the UUIDs of the accessories this DVR
   * keeps: the platform removes cached ones that no DVR keeps.
   */
  async start(): Promise<Set<string>> {
    const s = this.settings;
    if (usesDvr(s)) {
      this.tunnel = new LibraryTunnel(this.host.log, s.name, {
        serial: s.serial,
        profile: s.profile,
        mode: s.mode,
        ...this.credentials,
        port: s.tunnelPort,
        debug: this.host.config.debugTunnel,
      });
      await this.tunnel.start();
    }

    if (s.cameraMode === 'all') {
      return this.startAll();
    }
    const kept = new Set<string>();
    s.cameras.forEach((camera, index) => {
      const uuid = this.uuidFor(camera.channel);
      kept.add(uuid);
      const source: StreamSource = camera.source
        ? new UrlSource(camera.source)
        : new DvrSource(this.tunnel!, this.credentials, camera.channel);
      this.runtimes.set(uuid, this.setupCamera(camera, uuid, source, { index, count: s.cameras.length }));
    });
    return kept;
  }

  /**
   * 'All cameras': shows this DVR's cameras found before at once (from Homebridge's accessory
   * cache), then asks the DVR for its list over the same session and adds what is new.
   * A cached camera with a source URL isn't kept: in this mode every camera comes from the DVR.
   */
  private startAll(): Set<string> {
    const known = [...this.host.cached.values()]
      .filter((a) => this.owns(a) && !a.context.source)
      .sort((a, b) => a.context.channel - b.context.channel);
    known.forEach((acc, index) => {
      const camera = { name: acc.displayName, channel: acc.context.channel as number };
      this.runtimes.set(acc.UUID, this.setupCamera(camera, acc.UUID,
        new DvrSource(this.tunnel!, this.credentials, camera.channel), { index, count: known.length }));
    });
    void this.discoverAll();
    return new Set(known.map((a) => a.UUID));
  }

  private async discoverAll(): Promise<void> {
    const tunnel = this.tunnel!;
    const login = { username: this.credentials.username, password: this.credentials.password };
    while (!this.stopping && tunnel.state !== 'stopped') {
      if (!(await tunnel.waitReady(10 * 60_000))) {
        continue;
      }
      try {
        const { model, channels } = await readDvr(() => tunnel.connect(DVR_HTTP_PORT), login);
        const knownChannels = [...this.runtimes.keys()]
          .map((uuid) => this.host.cached.get(uuid)?.context.channel as number | undefined)
          .filter((c): c is number => c !== undefined);
        const plan = planAutoCameras(channels, knownChannels);
        const add: ChannelInfo[] = [...plan.add];
        for (const c of plan.probe) {
          // Analog DVRs don't say which channels have a camera: keep those that give a picture.
          const session = tunnel.session;
          if (!session) {
            break;
          }
          const ok = await captureKeyframe(session, {
            user: login.username, pass: login.password, channel: c.channel, subtype: 1, timeoutMs: 8000,
          }).then(() => true, () => false);
          if (ok) {
            add.push(c);
          }
        }
        if (this.stopping) {
          return;
        }
        const count = this.runtimes.size + add.length;
        for (const c of add) {
          const uuid = this.uuidFor(c.channel);
          const camera = { name: homeKitName(c.name, c.channel), channel: c.channel };
          this.runtimes.set(uuid, this.setupCamera(camera, uuid, new DvrSource(tunnel, this.credentials, c.channel),
            { index: this.runtimes.size, count }));
        }
        for (const channel of plan.remove) {
          await this.removeCamera(this.uuidFor(channel), 'switched off on the DVR');
        }
        const shown = channels.filter((c) => c.enabled !== false).length;
        this.host.log.info(`${this.prefix}The DVR${model ? ` (${model})` : ''} has ${channels.length} channel(s), ${shown} with a camera: ` +
          `${add.length} added, ${plan.remove.length} removed, ${this.runtimes.size} shown.`);
        return;
      } catch (err) {
        this.host.log.warn(`${this.prefix}Could not read the DVR's camera list (${(err as Error).message}). ` +
          `Keeping the cameras already shown; trying again in ${RETRY_DISCOVERY_MS / 60_000} min.`);
        await new Promise((r) => setTimeout(r, RETRY_DISCOVERY_MS).unref());
      }
    }
  }

  /** "[Office] " before this DVR's own log lines when there are several DVRs. */
  private get prefix(): string {
    return this.several ? `[${this.settings.name}] ` : '';
  }

  private async removeCamera(uuid: string, why: string): Promise<void> {
    const { api, cached, log } = this.host;
    const accessory = cached.get(uuid);
    const runtime = this.runtimes.get(uuid);
    runtime?.snapshots.stop();
    await runtime?.delegate.stopAll();
    this.runtimes.delete(uuid);
    if (accessory) {
      log.info(`Removing camera ${accessory.displayName} (${why})`);
      api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      cached.delete(uuid);
    }
  }

  private setupCamera(camera: CameraConfig, uuid: string, source: StreamSource, stagger: { index: number; count: number }): CameraRuntime {
    const { api, cached, config, log, liveAudio } = this.host;
    const label = this.several
      ? `${camera.name} (${this.settings.name} ch ${camera.channel})`
      : `${camera.name} (ch ${camera.channel})`;
    // Per camera: live view and snapshot grabs take turns.
    const lease = new TunnelLease();
    const snapshots = new SnapshotCache(log, label, config, source, lease, stagger);
    const delegate = new CameraStreamingDelegate(api, log, label, config, source, lease, snapshots, liveAudio);

    const controller = new api.hap.CameraController({
      cameraStreamCount: 1, // one live view per camera (it shares the lease with snapshots)
      delegate,
      streamingOptions: delegate.streamingOptions(),
    });
    delegate.controller = controller;

    let accessory = cached.get(uuid);
    const isNew = !accessory;
    if (!accessory) {
      accessory = new api.platformAccessory(camera.name, uuid, api.hap.Categories.CAMERA);
    }
    accessory.context.channel = camera.channel;
    accessory.context.source = Boolean(camera.source);
    if (accessory.displayName !== camera.name) {
      // A renamed camera keeps its UUID (and pairing); the Home app may keep its own name for it.
      log.info(`Renaming camera "${accessory.displayName}" to "${camera.name}"`);
      accessory.displayName = camera.name;
    }

    const { Service, Characteristic } = api.hap;
    accessory.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Name, camera.name)
      .setCharacteristic(Characteristic.Manufacturer, camera.source ? 'RTSP source' : MANUFACTURER[this.settings.profile])
      .setCharacteristic(Characteristic.Model, 'DVR channel')
      .setCharacteristic(Characteristic.SerialNumber, `${this.settings.serial || 'source'}-${camera.channel}`)
      .setCharacteristic(Characteristic.FirmwareRevision, '1.0.0');

    accessory.configureController(controller);

    if (isNew) {
      log.info(`Adding camera ${label}`);
      api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      cached.set(uuid, accessory);
    } else {
      log.info(`Restoring camera ${label}`);
      api.updatePlatformAccessories([accessory]);
    }

    return { snapshots, delegate };
  }

  /** Stops every FFmpeg (each gets its SIGTERM before the first await) and the session. */
  stop(): Promise<unknown> {
    this.stopping = true;
    return Promise.all([
      ...[...this.runtimes.values()].map((r) => {
        r.snapshots.stop();
        return r.delegate.stopAll();
      }),
      this.tunnel?.stop(),
    ]);
  }
}
