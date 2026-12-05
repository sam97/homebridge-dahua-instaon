import crypto from 'node:crypto';
import type { Duplex } from 'node:stream';

/** Opens a TCP connection to the DVR's HTTP port (through the tunnel). */
export type Connect = () => Promise<Duplex>;

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export interface Login {
  username: string;
  password: string;
}

const md5 = (s: string) => crypto.createHash('md5').update(s).digest('hex');

/** One GET on its own connection ("Connection: close"); the response ends with the connection. */
export function rawGet(connect: Connect, path: string, authorization?: string, timeoutMs = 10_000): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    connect().then((sock) => {
      const chunks: Buffer[] = [];
      let settled = false;
      const done = (err?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        if (err) {
          return reject(err);
        }
        try {
          resolve(parseResponse(Buffer.concat(chunks)));
        } catch (e) {
          reject(e);
        }
      };
      const timer = setTimeout(() => done(new Error(`the DVR did not answer ${path.split('?')[0]} in time`)), timeoutMs);
      sock.on('data', (c: Buffer) => chunks.push(c));
      sock.on('end', () => done());
      sock.on('close', () => done());
      sock.on('error', (e: Error) => done(e));
      sock.write(`GET ${path} HTTP/1.1\r\nHost: dvr\r\nConnection: close\r\n` +
        (authorization ? `Authorization: ${authorization}\r\n` : '') + '\r\n');
    }, reject);
  });
}

export function parseResponse(buf: Buffer): HttpResponse {
  const end = buf.indexOf('\r\n\r\n');
  if (end < 0) {
    throw new Error('no HTTP response from the DVR');
  }
  const lines = buf.subarray(0, end).toString('latin1').split('\r\n');
  const status = Number(lines[0].split(' ')[1]);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) {
      headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
  }
  return { status, headers, body: buf.subarray(end + 4) };
}

/** The Authorization header answering a Digest challenge (RFC 7616, MD5, qop=auth). */
export function digestAuthorization(challenge: string, login: Login, path: string, cnonce = crypto.randomBytes(8).toString('hex')): string {
  const param = (k: string) => new RegExp(`${k}="?([^",]*)"?`, 'i').exec(challenge)?.[1] ?? '';
  const realm = param('realm');
  const nonce = param('nonce');
  const opaque = param('opaque');
  const qop = param('qop').split(',')[0].trim();
  const nc = '00000001';
  const ha1 = md5(`${login.username}:${realm}:${login.password}`);
  const ha2 = md5(`GET:${path}`);
  const response = qop ? md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${nonce}:${ha2}`);
  return `Digest username="${login.username}", realm="${realm}", nonce="${nonce}", uri="${path}", response="${response}"` +
    (qop ? `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"` : '') + (opaque ? `, opaque="${opaque}"` : '');
}

/** GET with the DVR's Digest login. Throws on anything but 200, with a message fit for the user. */
export async function dvrGet(connect: Connect, path: string, login: Login): Promise<string> {
  let r = await rawGet(connect, path);
  const challenge = r.headers['www-authenticate'];
  if (r.status === 401 && challenge?.toLowerCase().startsWith('digest')) {
    r = await rawGet(connect, path, digestAuthorization(challenge, login, path));
    if (r.status === 401) {
      throw new Error('the DVR rejected the username or password');
    }
  }
  if (r.status !== 200) {
    throw new Error(`the DVR answered ${path.split('?')[0]} with HTTP ${r.status}`);
  }
  return r.body.toString('utf8');
}

/** Parses Dahua's "table.X[0].Name=value" lines into a key -> value map. */
export function parseTable(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) {
      out.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
    }
  }
  return out;
}

export interface ChannelInfo {
  /** 1-based, as in RTSP and the plugin's settings. */
  channel: number;
  /** The name set on the DVR. */
  name: string;
  /** Whether an IP camera is enabled on this channel; undefined when the DVR doesn't say. */
  enabled?: boolean;
}

/**
 * The channel list from MaxRemoteInputChannels, ChannelTitle and (on NVRs) RemoteDevice.
 * Only each remote device's Enable flag is read: RemoteDevice also holds the cameras' own
 * passwords, which never leave this function.
 */
export function parseChannels(count: number, titles: string, remoteDevices?: string): ChannelInfo[] {
  const t = parseTable(titles);
  const r = remoteDevices ? parseTable(remoteDevices) : undefined;
  const channels: ChannelInfo[] = [];
  for (let i = 0; i < count; i++) {
    const name = t.get(`table.ChannelTitle[${i}].Name`) ?? '';
    const enable = r?.get(`table.RemoteDevice.uuid:System_CONFIG_NETCAMERA_INFO_${i}.Enable`);
    channels.push({
      channel: i + 1,
      name: name || `Channel ${i + 1}`,
      ...(enable === undefined ? {} : { enabled: enable === 'true' }),
    });
  }
  return channels;
}

export interface DvrInfo {
  model: string;
  channels: ChannelInfo[];
}

/**
 * Reads the DVR's model and channel list over its web API: ChannelTitle is required; the model,
 * MaxRemoteInputChannels and RemoteDevice are optional (they differ between firmwares and models).
 */
export async function readDvr(connect: Connect, login: Login): Promise<DvrInfo> {
  const optional = (path: string) => dvrGet(connect, path, login).catch(() => undefined);
  const titles = await dvrGet(connect, '/cgi-bin/configManager.cgi?action=getConfig&name=ChannelTitle', login);
  const model = parseTable((await optional('/cgi-bin/magicBox.cgi?action=getDeviceType')) ?? '').get('type') ?? '';
  const max = Number(parseTable((await optional('/cgi-bin/magicBox.cgi?action=getProductDefinition&name=MaxRemoteInputChannels')) ?? '')
    .get('table.MaxRemoteInputChannels'));
  const count = Number.isInteger(max) && max > 0 ? max : [...parseTable(titles).keys()].filter((k) => k.endsWith('.Name')).length;
  const remote = await optional('/cgi-bin/configManager.cgi?action=getConfig&name=RemoteDevice');
  return { model, channels: parseChannels(count, titles, remote) };
}
