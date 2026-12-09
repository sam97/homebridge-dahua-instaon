import { existsSync } from 'node:fs';
import path from 'node:path';

import bundledFfmpeg from 'ffmpeg-for-homebridge';
import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

import { chooseAudioCodec, probeAudioEncoders, type LiveAudioCodec } from './camera/audio.js';
import type { DvrConfig, PluginConfig } from './config/config.js';
import { parseConfig, usesDvr } from './config/config.js';
import { credentialsOf, missingCredentials } from './config/credentials.js';
import { Dvr, type DvrHost } from './dvr/dvr.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/**
 * The plugin: one or more DVRs (each with its own P2P session and cameras, see Dvr), sharing
 * the encoder settings and Homebridge's accessory cache. A DVR that can't start doesn't stop the
 * others.
 */
export class DvrPlatform implements DynamicPlatformPlugin, DvrHost {
  readonly config: PluginConfig;
  readonly cached = new Map<string, PlatformAccessory>();
  liveAudio: LiveAudioCodec | null = null;
  private readonly dvrs: Dvr[] = [];

  constructor(
    readonly log: Logging,
    rawConfig: PlatformConfig,
    readonly api: API,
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
    const c = this.config;
    const shared = this.sharedProblems();
    if (shared.length) {
      shared.forEach((p) => this.log.error(`Configuration problem: ${p}`));
      this.log.error('Not starting. Please fix the configuration above and restart Homebridge.');
      return;
    }
    if (c.retired.length) {
      this.log.info(`These settings are no longer used and can be removed: ${c.retired.join(', ')}`);
    }
    this.log.debug(`Using FFmpeg at ${c.ffmpegPath} with ${c.encoder}`);
    if (c.audio) {
      const choice = chooseAudioCodec(c.audioCodec, await probeAudioEncoders(c.ffmpegPath));
      this.liveAudio = choice.codec;
      if (choice.note) {
        this.log.warn(`Sound in live view: ${choice.note}.`);
      }
      if (choice.codec) {
        this.log.info(`Sound in live view is on (${choice.codec === 'opus' ? 'Opus' : 'AAC-ELD'}).`);
      }
    }

    const several = c.dvrs.length > 1;
    const kept = new Set<string>();
    let failed = 0;
    for (const [i, settings] of c.dvrs.entries()) {
      const about = several ? ` (${settings.name})` : '';
      const problems = this.dvrProblems(settings, c.dvrs.slice(0, i), i === 0);
      if (problems.length) {
        problems.forEach((p) => this.log.error(`Configuration problem${about}: ${p}`));
        failed++;
        continue;
      }
      const dvr = new Dvr(this, settings, credentialsOf(settings), several);
      try {
        (await dvr.start()).forEach((uuid) => kept.add(uuid));
        this.dvrs.push(dvr);
      } catch (err) {
        this.log.error(`Could not start${about}: ${(err as Error).message}`);
        await dvr.stop();
        failed++;
      }
    }
    if (failed === c.dvrs.length) {
      this.log.error('Not starting. Please fix the configuration above and restart Homebridge.');
      return;
    }
    if (failed) {
      this.log.error(`${failed} of ${c.dvrs.length} DVRs did not start (see above); the others are running.`);
    }

    // A camera that no DVR keeps is gone from the config. While a DVR is down for a configuration
    // problem its cameras can't be told apart from those, so nothing is removed then.
    const stale = [...this.cached.values()].filter((a) => !kept.has(a.UUID));
    if (stale.length && !failed) {
      this.log.info(`Removing ${stale.length} camera(s) no longer in the config: ${stale.map((a) => a.displayName).join(', ')}`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      stale.forEach((a) => this.cached.delete(a.UUID));
    }
  }

  /** Problems with the settings every DVR shares: with any, nothing starts. */
  private sharedProblems(): string[] {
    const c = this.config;
    const problems: string[] = [];
    if (c.encoder === 'h264_vaapi' && !existsSync(c.vaapiDevice)) {
      problems.push(`vaapiDevice not found: ${c.vaapiDevice} (please set the encoder to libx264)`);
    }
    if (path.isAbsolute(c.ffmpegPath) && !existsSync(c.ffmpegPath)) {
      problems.push(`ffmpegPath not found: ${c.ffmpegPath}`);
    }
    return problems;
  }

  /** Problems with one DVR's settings (names only, never values): with any, that DVR doesn't start. */
  private dvrProblems(d: DvrConfig, earlier: DvrConfig[], first: boolean): string[] {
    const problems: string[] = [];
    if (d.cameraMode === 'pick') {
      if (d.cameras.length === 0) {
        problems.push('no cameras picked (please pick at least one, or choose "All cameras on the DVR")');
      }
      const channels = d.cameras.map((cam) => cam.channel);
      if (new Set(channels).size !== channels.length) {
        problems.push('each camera needs a distinct channel');
      }
    }
    if (usesDvr(d)) {
      if (!/^\w{8,}$/.test(d.serial)) {
        problems.push('"serial" is missing or invalid');
      }
      for (const m of missingCredentials(d, credentialsOf(d))) {
        problems.push(`${m} is missing: please enter it in the plugin's settings` +
          (first && this.config.retired.includes('secretsDir') ? ' (the secretsDir folder is no longer read)' : ''));
      }
    }
    const twin = earlier.find((e) => e.serial === d.serial);
    if (twin) {
      problems.push(d.serial
        ? `it has the same serial number as "${twin.name}": each DVR is listed once`
        : `neither it nor "${twin.name}" has a serial number: please enter each DVR's serial`);
    }
    const samePort = earlier.find((e) => d.tunnelPort !== 0 && e.tunnelPort === d.tunnelPort);
    if (samePort) {
      problems.push(`its tunnel port ${d.tunnelPort} is also "${samePort.name}"'s: please use another, or 0 for automatic`);
    }
    return problems;
  }

  private async shutdown(): Promise<void> {
    // Homebridge exits right after 'shutdown' handlers return, so every FFmpeg gets its SIGTERM
    // synchronously here (each stop signals before its first await).
    await Promise.all(this.dvrs.map((d) => d.stop()));
  }
}
