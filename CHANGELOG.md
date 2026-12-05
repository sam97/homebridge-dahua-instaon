# Changelog

## 0.1.0 (unreleased)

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
