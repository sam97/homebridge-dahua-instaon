import type { ChannelInfo } from './dvrHttp.js';

export interface AutoPlan {
  /** Channels to add as cameras (not yet known). */
  add: ChannelInfo[];
  /** Known channels to remove: the DVR says they are switched off. */
  remove: number[];
  /** Channels whose camera status the DVR doesn't report (analog DVRs): check for a picture first. */
  probe: ChannelInfo[];
}

/**
 * 'All cameras' mode, given what the DVR just reported and the channels already shown.
 * Only adds, except for a channel the DVR explicitly reports as switched off: a failed or partial
 * check, or a camera that is offline for a while, never removes anything (HomeKit would lose its
 * room and automations).
 */
export function planAutoCameras(channels: ChannelInfo[], known: Iterable<number>): AutoPlan {
  const have = new Set(known);
  return {
    add: channels.filter((c) => c.enabled === true && !have.has(c.channel)),
    remove: channels.filter((c) => c.enabled === false && have.has(c.channel)).map((c) => c.channel),
    probe: channels.filter((c) => c.enabled === undefined && !have.has(c.channel)),
  };
}

/** A HomeKit-safe accessory name: letters, digits and simple punctuation, starting and ending with a letter or digit. */
export function homeKitName(name: string, channel: number): string {
  const clean = name.replace(/[^\p{L}\p{N} '’.,-]+/gu, ' ').replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  return clean || `Camera ${channel}`;
}
