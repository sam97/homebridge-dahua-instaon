# Changelog

## 0.3.1 (2026-12-09)

- **Fixed: saving 0.3.0's settings page left the old DVR settings behind.** The Homebridge UI keeps
  keys a settings page removes, so after the move into `dvrs` the DVR's old top-level settings
  stayed, and at the next start the plugin saw the same DVR twice (its cameras kept working, with
  a configuration error in the log). Now, with DVRs in `dvrs`, top-level DVR settings are ignored
  and listed in the log as no longer used, and the settings page removes them when you save.

## 0.3.0 (2026-12-09)

- **Several DVRs.** DVRs are listed in `dvrs` (settings page: **Add another DVR**), each with its
  own P2P session, cloud, login and cameras. The encoder, sound and snapshot settings and the
  InstaOn client identity are shared. A DVR that can't start doesn't stop the others.
  A 0.1/0.2 config, with its DVR at the top level, still works; the settings page moves it into
  `dvrs` when saved (0.2.0 can't read that, so please don't downgrade after saving).
- **Settings page:** the InstaOn client identity has its own card, shown while a DVR uses
  InstaOn; the connection type and tunnel port moved from *Advanced* to each DVR's *Connection
  options*.
- **Settings page: a placeholder for a missing camera picture.** A camera icon with "Press Connect"
  (cameras added by hand) or "No picture" (with the reason on hover), instead of a blank box.
- **Fixed: cameras with an HTTP source URL.** FFmpeg was always given the RTSP transport option,
  which it refuses for an HTTP input, so their snapshots and live view failed.

## 0.2.0 (2026-12-06)

- **A simpler settings page.** Connection first (cloud, serial, login, client identity), then the
  cameras and an Advanced section, both folded. Number boxes instead of sliders.
- **Connect** checks the settings and says which step fails, if one does (this computer's network,
  the cloud, the client identity, the serial, the DVR's login, its free sessions), then lists the
  DVR's cameras with a snapshot of each.
- **All cameras on the DVR** (new default): every camera is added at startup, named as on the DVR,
  over the plugin's own session. It only adds: a failed check never removes a camera, and a camera
  goes only when the DVR reports its channel switched off. Analog DVRs get the channels that give a
  picture. Configs that list cameras keep exactly those (**Only the cameras I pick**).
- **Snapshot refreshes are spread out** across cameras instead of all at once.
- **Sound in live view** (off by default): each camera's microphone in the Home app, as AAC-ELD
  where FFmpeg has libfdk_aac (the bundled build) or else Opus (most system builds, including the
  one used for VAAPI). A stream without audio is noticed once and live view carries on without
  sound. Settings: `audio`, and under Advanced `audioCodec` and `audioGain` (a boost for quiet
  microphones). **Connect** marks the cameras whose stream has sound, and names those without when
  sound is on.

## 0.1.0 (2026-12-05)

First public release, built on the [dahua-instaon-p2p](https://github.com/sam97/dahua-instaon-p2p)
library.

- **No extra software.** The P2P tunnel runs inside the plugin: no Python, no separate service.
  All cameras share one session to the DVR, directly or through the cloud relay.
- **HEVC DVRs in HomeKit.** FFmpeg turns the DVR's H.265 into H.264, with libx264 (default),
  VAAPI (Intel/AMD on Linux) or the Raspberry Pi's encoder (experimental).
- **Find cameras.** A button in the plugin's settings lists the DVR's channels with a snapshot of
  each, to tick and name. Cameras can still be added by hand.
- **Snapshots** from a cached sub-stream frame, and **live view** in HD or SD.
- **Per-camera source URL.** Any RTSP or HTTP stream instead of the DVR.
- **All settings in the Homebridge UI,** credentials included.
