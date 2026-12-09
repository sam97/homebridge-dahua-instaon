// The settings page's server side. The Homebridge UI starts it while the plugin's settings are
// open, and the page calls it to find the DVR's cameras.
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';
import bundledFfmpeg from 'ffmpeg-for-homebridge';

import { parseConfig } from '../dist/config/config.js';
import { discoverCameras } from '../dist/discovery/discover.js';

class SettingsServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    this.busy = false;
    this.onRequest('/connect', (body) => this.discover(body));
    this.onRequest('/discover', (body) => this.discover(body)); // the 0.1.0 page's name
    this.ready();
  }

  /**
   * body: the plugin's config block as currently shown on the page (saved or not), with the DVR
   * to connect to at the top level (the page sends one DVR at a time).
   */
  async discover(body) {
    if (this.busy) {
      throw new RequestError('Already looking for cameras, please wait.', {});
    }
    this.busy = true;
    try {
      const config = parseConfig({ ...(body ?? {}), dvrs: undefined }, bundledFfmpeg);
      return await discoverCameras(config.dvrs[0], config.ffmpegPath);
    } catch (err) {
      throw new RequestError(err instanceof Error ? err.message : String(err), {});
    } finally {
      this.busy = false;
    }
  }
}

new SettingsServer();
