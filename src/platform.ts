import { existsSync } from 'node:fs';
import path from 'node:path';

import { captureKeyframe } from 'dahua-instaon-p2p';
import bundledFfmpeg from 'ffmpeg-for-homebridge';
import type { API, DoorbellController, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

import { chooseAudioCodec, probeAudioEncoders, type LiveAudioCodec } from './camera/audio.js';
import { CameraStreamingDelegate } from './camera/streamingDelegate.js';
import { SnapshotCache } from './camera/snapshot.js';
import { DvrSource, UrlSource, type StreamSource } from './camera/source.js';
import type { CameraConfig, PluginConfig } from './config/config.js';
import { parseConfig, usesDvr } from './config/config.js';
import type { Credentials } from './config/credentials.js';
import { credentialsOf, missingCredentials } from './config/credentials.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { homeKitName, planAutoCameras } from './discovery/auto.js';
import { readDvr, type ChannelInfo } from './discovery/dvrHttp.js';
import { RingServer, type RingReply } from './doorbell/trigger.js';
import { TunnelLease } from './tunnel/lease.js';
import { LibraryTunnel } from './tunnel/tunnel.js';

interface CameraRuntime {
  name: string;
  channel: number;
  snapshots: SnapshotCache;
  delegate: CameraStreamingDelegate;
  /** Set when the camera is shown as a video doorbell. */
  doorbell?: DoorbellController;
  lastRing: number;
}

const MANUFACTURER = { instaon: 'CP Plus / InstaOn', easy4ip: 'Dahua / Easy4ip' } as const;
const RETRY_DISCOVERY_MS = 15 * 60_000;
const DVR_HTTP_PORT = 80;
/** A doorbell rung again within this time counts as the same ring. */
const RING_COOLDOWN_MS = 5000;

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
  private readonly runtimes = new Map<string, CameraRuntime>();
  private tunnel?: LibraryTunnel;
  private ringServer?: RingServer;
  private stopping = false;
  /** The codec for live-view sound, decided once at startup (null: no sound). */
  private liveAudio: LiveAudioCodec | null = null;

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
    if (this.config.audio) {
      const choice = chooseAudioCodec(this.config.audioCodec, await probeAudioEncoders(this.config.ffmpegPath));
      this.liveAudio = choice.codec;
      if (choice.note) {
        this.log.warn(`Sound in live view: ${choice.note}.`);
      }
      if (choice.codec) {
        this.log.info(`Sound in live view is on (${choice.codec === 'opus' ? 'Opus' : 'AAC-ELD'}).`);
      }
    }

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

    await this.startRingTrigger();

    if (this.config.cameraMode === 'all') {
      this.launchAll(credentials);
      return;
    }

    const wanted = new Set<string>();
    this.config.cameras.forEach((camera, index) => {
      const uuid = this.uuidFor(camera.channel);
      wanted.add(uuid);
      const source: StreamSource = camera.source
        ? new UrlSource(camera.source)
        : new DvrSource(this.tunnel!, credentials, camera.channel);
      this.runtimes.set(uuid, this.setupCamera(camera, uuid, source, { index, count: this.config.cameras.length }));
    });

    const stale = [...this.cached.entries()].filter(([uuid]) => !wanted.has(uuid)).map(([, acc]) => acc);
    if (stale.length) {
      this.log.info(`Removing ${stale.length} camera(s) no longer in the config: ${stale.map((a) => a.displayName).join(', ')}`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
  }

  /** Listens for rings on 127.0.0.1 when a camera is a doorbell. A port in use only costs the trigger. */
  private async startRingTrigger(): Promise<void> {
    const channels = this.config.doorbellChannels;
    if (!channels.length) {
      return;
    }
    if (this.config.cameraMode === 'pick') {
      const missing = channels.filter((ch) => !this.config.cameras.some((c) => c.channel === ch));
      if (missing.length) {
        this.log.warn(`Doorbell channel(s) ${missing.join(', ')} are not among the picked cameras, so they can't ring.`);
      }
    }
    this.ringServer = new RingServer(this.log, this.config.doorbellPort, (ch) => this.ring(ch), () => this.doorbells()
      .map((r) => ({ channel: r.channel, name: r.name })));
    try {
      const port = await this.ringServer.start();
      this.log.info(`Doorbell ring trigger at http://127.0.0.1:${port}/ring (channel(s) ${channels.join(', ')}).`);
    } catch (err) {
      this.ringServer = undefined;
      this.log.error(`Doorbell ring trigger could not start on port ${this.config.doorbellPort}: ` +
        `${(err as Error).message}. The cameras work; please choose another doorbell port.`);
    }
  }

  private doorbells(): CameraRuntime[] {
    return [...this.runtimes.values()].filter((r) => r.doorbell).sort((a, b) => a.channel - b.channel);
  }

  /** Rings a doorbell: a fresh snapshot is started first, so the notification's picture shows the moment. */
  private ring(channel: number | undefined): RingReply {
    const bells = this.doorbells();
    let bell: CameraRuntime | undefined;
    if (channel === undefined) {
      if (bells.length !== 1) {
        return bells.length
          ? { status: 400, body: { ok: false, error: `${bells.length} doorbells: please add ?channel=N` } }
          : { status: 404, body: { ok: false, error: 'no doorbell camera is set up (yet)' } };
      }
      bell = bells[0];
    } else {
      bell = bells.find((r) => r.channel === channel);
      if (!bell) {
        return { status: 404, body: { ok: false, error: `no doorbell camera on channel ${channel}` } };
      }
    }

    const now = Date.now();
    const reply = { ok: true, channel: bell.channel, camera: bell.name };
    if (now - bell.lastRing < RING_COOLDOWN_MS) {
      return { status: 200, body: { ...reply, ignored: `rang ${Math.round((now - bell.lastRing) / 1000)} s ago` } };
    }
    bell.lastRing = now;
    bell.snapshots.fresh();
    bell.doorbell!.ringDoorbell();
    this.log.info(`[${bell.name} (ch ${bell.channel})] Doorbell rang`);
    return { status: 200, body: reply };
  }

  /** The UUID scheme is kept from homebridge-instaon, so cameras keep their HomeKit identity. */
  private uuidFor(channel: number): string {
    return this.api.hap.uuid.generate(`instaon:${this.config.serial}:${channel}`);
  }

  /**
   * 'All cameras': shows the cameras found before at once (from Homebridge's accessory cache),
   * then asks the DVR for its list over the same session and adds what is new.
   */
  private launchAll(credentials: Credentials): void {
    const fromSource = [...this.cached.values()].filter((a) => a.context.source || !Number.isInteger(a.context.channel));
    if (fromSource.length) {
      this.log.info(`Removing ${fromSource.length} camera(s) that don't come from the DVR: ${fromSource.map((a) => a.displayName).join(', ')}`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, fromSource);
      fromSource.forEach((a) => this.cached.delete(a.UUID));
    }
    const known = [...this.cached.values()].sort((a, b) => a.context.channel - b.context.channel);
    known.forEach((acc, index) => {
      const camera = { name: acc.displayName, channel: acc.context.channel as number };
      this.runtimes.set(acc.UUID, this.setupCamera(camera, acc.UUID,
        new DvrSource(this.tunnel!, credentials, camera.channel), { index, count: known.length }));
    });
    void this.discoverAll(credentials);
  }

  private async discoverAll(credentials: Credentials): Promise<void> {
    const tunnel = this.tunnel!;
    const login = { username: credentials.username, password: credentials.password };
    while (!this.stopping && tunnel.state !== 'stopped') {
      if (!(await tunnel.waitReady(10 * 60_000))) {
        continue;
      }
      try {
        const { model, channels } = await readDvr(() => tunnel.connect(DVR_HTTP_PORT), login);
        const knownChannels = [...this.cached.values()].map((a) => a.context.channel as number);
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
          this.runtimes.set(uuid, this.setupCamera(camera, uuid, new DvrSource(tunnel, credentials, c.channel),
            { index: this.runtimes.size, count }));
        }
        for (const channel of plan.remove) {
          await this.removeCamera(this.uuidFor(channel), 'switched off on the DVR');
        }
        const shown = channels.filter((c) => c.enabled !== false).length;
        this.log.info(`The DVR${model ? ` (${model})` : ''} has ${channels.length} channel(s), ${shown} with a camera: ` +
          `${add.length} added, ${plan.remove.length} removed, ${this.runtimes.size} shown.`);
        return;
      } catch (err) {
        this.log.warn(`Could not read the DVR's camera list (${(err as Error).message}). ` +
          `Keeping the cameras already shown; trying again in ${RETRY_DISCOVERY_MS / 60_000} min.`);
        await new Promise((r) => setTimeout(r, RETRY_DISCOVERY_MS).unref());
      }
    }
  }

  private async removeCamera(uuid: string, why: string): Promise<void> {
    const accessory = this.cached.get(uuid);
    const runtime = this.runtimes.get(uuid);
    runtime?.snapshots.stop();
    await runtime?.delegate.stopAll();
    this.runtimes.delete(uuid);
    if (accessory) {
      this.log.info(`Removing camera ${accessory.displayName} (${why})`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cached.delete(uuid);
    }
  }

  /** Checks the configuration. Returns the credentials, or undefined (after logging why) if not ready to start. */
  private preflight(): Credentials | undefined {
    const c = this.config;
    const problems: string[] = [];
    if (c.cameraMode === 'pick') {
      if (c.cameras.length === 0) {
        problems.push('no cameras picked (please pick at least one, or choose "All cameras on the DVR")');
      }
      const channels = c.cameras.map((cam) => cam.channel);
      if (new Set(channels).size !== channels.length) {
        problems.push('each camera needs a distinct channel');
      }
    }
    if (c.encoder === 'h264_vaapi' && !existsSync(c.vaapiDevice)) {
      problems.push(`vaapiDevice not found: ${c.vaapiDevice} (please set the encoder to libx264)`);
    }
    if (path.isAbsolute(c.ffmpegPath) && !existsSync(c.ffmpegPath)) {
      problems.push(`ffmpegPath not found: ${c.ffmpegPath}`);
    }

    const credentials = credentialsOf(c);
    if (usesDvr(c)) {
      if (!/^\w{8,}$/.test(c.serial)) {
        problems.push('"serial" is missing or invalid');
      }
      for (const m of missingCredentials(c, credentials)) {
        problems.push(`${m} is missing: please enter it in the plugin's settings` +
          (c.retired.includes('secretsDir') ? ' (the secretsDir folder is no longer read)' : ''));
      }
    }

    if (problems.length) {
      for (const p of problems) {
        this.log.error(`Configuration problem: ${p}`);
      }
      this.log.error('Not starting. Please fix the configuration above and restart Homebridge.');
      return undefined;
    }
    return credentials;
  }

  private setupCamera(camera: CameraConfig, uuid: string, source: StreamSource, stagger: { index: number; count: number }): CameraRuntime {
    const label = `${camera.name} (ch ${camera.channel})`;
    // Per camera: live view and snapshot grabs take turns.
    const lease = new TunnelLease();
    const snapshots = new SnapshotCache(this.log, label, this.config, source, lease, stagger);
    const delegate = new CameraStreamingDelegate(this.api, this.log, label, this.config, source, lease, snapshots, this.liveAudio);

    const options = {
      cameraStreamCount: 1, // one live view per camera (it shares the lease with snapshots)
      delegate,
      streamingOptions: delegate.streamingOptions(),
    };
    // HAP moves a camera to a doorbell and back in place: the pairing and the camera stay.
    const isDoorbell = this.config.doorbellChannels.includes(camera.channel);
    const doorbell = isDoorbell ? new this.api.hap.DoorbellController(options) : undefined;
    const controller = doorbell ?? new this.api.hap.CameraController(options);
    delegate.controller = controller;

    let accessory = this.cached.get(uuid);
    const isNew = !accessory;
    if (!accessory) {
      const { Categories } = this.api.hap;
      accessory = new this.api.platformAccessory(camera.name, uuid, isDoorbell ? Categories.VIDEO_DOORBELL : Categories.CAMERA);
    }
    accessory.context.channel = camera.channel;
    accessory.context.source = Boolean(camera.source);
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
      this.log.info(`Adding ${isDoorbell ? 'doorbell' : 'camera'} ${label}`);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cached.set(uuid, accessory);
    } else {
      this.log.info(`Restoring ${isDoorbell ? 'doorbell' : 'camera'} ${label}`);
      this.api.updatePlatformAccessories([accessory]);
    }

    return { name: camera.name, channel: camera.channel, snapshots, delegate, doorbell, lastRing: 0 };
  }

  private async shutdown(): Promise<void> {
    this.stopping = true;
    // Homebridge exits right after 'shutdown' handlers return, so every FFmpeg gets its SIGTERM
    // synchronously here (each stop below signals before its first await).
    await Promise.all([
      ...[...this.runtimes.values()].map((r) => {
        r.snapshots.stop();
        return r.delegate.stopAll();
      }),
      this.tunnel?.stop(),
      this.ringServer?.stop(),
    ]);
  }
}
