import { DeviceAuthFailed, DeviceAuthRequired, DeviceBusy, MissingClientCredentials } from 'dahua-instaon-p2p';

import type { Profile } from '../config/config.js';

const CLOUD = { instaon: 'InstaOn', easy4ip: 'Easy4ip' } as const;
const NETWORK = /\b(EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EADDRNOTAVAIL)\b/;

/**
 * Turns a failed connection into one sentence a user can act on: which step failed (this
 * computer's network, the cloud, the client identity, the DVR being online, its login, its free
 * sessions) and what to check.
 */
export function explainConnectError(err: unknown, profile: Profile): string {
  const e = err as Error & { code?: unknown };
  const message = e?.message ?? String(err);
  const cloud = CLOUD[profile];
  if (err instanceof MissingClientCredentials) {
    return `Please enter the ${cloud} client username and key.`;
  }
  if (err instanceof DeviceAuthFailed || err instanceof DeviceAuthRequired || /rejected the username or password/.test(message)) {
    return 'The DVR rejected the username or password. Please check them (they are the DVR\'s own login, as in the vendor\'s app).';
  }
  if (err instanceof DeviceBusy) {
    return 'The DVR has no free P2P session right now (it allows only a few). Please close other apps viewing it, or wait a minute and try again.';
  }
  if (NETWORK.test(message) || NETWORK.test(String(e?.code ?? ''))) {
    return `This computer can't reach the ${cloud} cloud (${message}). Please check its internet connection.`;
  }
  if (e?.code === 401 || /unauthori[sz]ed/i.test(message)) {
    return profile === 'instaon'
      ? 'The InstaOn cloud rejected the client username or key. Please check them.'
      : 'The Easy4ip cloud rejected the client identity.';
  }
  if (/\/(probe|info)\/device\/\S+: 404|\/online\/p2psrv\/\S+: 404/.test(message)) {
    return `The ${cloud} cloud doesn't know this serial number. Please check it (in the vendor's app, device details).`;
  }
  if (/not online in the cloud/.test(message)) {
    return `The ${cloud} cloud doesn't see this DVR online. Please check the serial number, and that the DVR is connected to the internet.`;
  }
  if (/timeout waiting for/.test(message)) {
    return `The ${cloud} cloud didn't answer. It may be down, or a firewall may be blocking UDP to it. Please try again later.`;
  }
  return `Could not connect: ${message}`;
}
