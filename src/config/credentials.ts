import type { PluginConfig } from './config.js';

export interface Credentials {
  /** Device login. */
  username: string;
  password: string;
  /** InstaOn client identity. */
  clientUsername: string;
  clientUserkey: string;
}

/**
 * The credentials, which come only from the plugin's settings in config.json.
 * They only ever go to the library and into FFmpeg's RTSP URL: never log them.
 */
export function credentialsOf(config: PluginConfig): Credentials {
  return {
    username: config.username,
    password: config.password,
    clientUsername: config.clientUsername,
    clientUserkey: config.clientUserkey,
  };
}

/** What is missing for the cameras that go through the DVR (names only, never values). */
export function missingCredentials(config: PluginConfig, c: Credentials): string[] {
  const missing: string[] = [];
  if (!c.username || !c.password) {
    missing.push('the DVR login (username and password)');
  }
  if (config.profile === 'instaon' && (!c.clientUsername || !c.clientUserkey)) {
    missing.push('the InstaOn client username and key');
  }
  return missing;
}
