import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { PluginConfig } from './config.js';

export interface Credentials {
  /** Device login. */
  username: string;
  password: string;
  /** InstaOn client identity. */
  clientUsername: string;
  clientUserkey: string;
}

type Reader = (file: string) => string;

function readJson(read: Reader, file: string): Record<string, unknown> {
  try {
    return JSON.parse(read(file)) as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw new Error(`could not read ${file}: ${(err as Error).message}`, { cause: err });
  }
}

/**
 * The credentials, from the config fields, with any blank field filled from `secretsDir`
 * (instaon-client.json: client_username, client_userkey; rtsp-auth.json: username, password).
 * Values only ever go to the library and into FFmpeg's RTSP URL: never log them.
 */
export function loadCredentials(config: PluginConfig, read: Reader = (f) => readFileSync(f, 'utf8')): Credentials {
  const c: Credentials = {
    username: config.username,
    password: config.password,
    clientUsername: config.clientUsername,
    clientUserkey: config.clientUserkey,
  };
  if (config.secretsDir) {
    const client = readJson(read, path.join(config.secretsDir, 'instaon-client.json'));
    const login = readJson(read, path.join(config.secretsDir, 'rtsp-auth.json'));
    c.clientUsername ||= String(client.client_username ?? '');
    c.clientUserkey ||= String(client.client_userkey ?? '');
    c.username ||= String(login.username ?? '');
    c.password ||= String(login.password ?? '');
  }
  return c;
}

/** What is missing for the cameras that go through the DVR. */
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
