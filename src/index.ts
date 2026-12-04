// Plugin entry point: Homebridge loads this module and calls its default export once.
import type { API } from 'homebridge';

import { DvrPlatform } from './platform.js';
import { PLATFORM_NAME } from './settings.js';

export default function register(api: API): void {
  api.registerPlatform(PLATFORM_NAME, DvrPlatform);
}
