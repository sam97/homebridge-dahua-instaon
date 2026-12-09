# homebridge-dahua-instaon

> **Work in progress.** This plugin isn't published yet. Please check back soon.

A Homebridge plugin for CP Plus (InstaOn) and Dahua (Easy4ip) DVRs and NVRs that you reach
through the vendor's P2P cloud. It connects to your DVR with a **built-in P2P tunnel** (the
[dahua-instaon-p2p](https://github.com/sam97/dahua-instaon-p2p) library), so you don't need port
forwarding, a VPN or a separate service. Your cameras come into HomeKit with snapshots and live
view, **H.265 (HEVC) cameras included**: the plugin converts them to the H.264 that HomeKit needs.

> ⚠️ **Disclaimer:** This project is **not affiliated with, endorsed by, or associated with CP Plus,
> Aditya Infotech Ltd., Zhejiang Dahua Technology Co., Ltd. or Intelbras S.A.** in any way. Their
> names and trademarks are used only for identification. It is an independent, community-driven
> project for personal use, and it connects only to **your own devices**, with your own
> credentials.

## What you get
- **One P2P session for all your cameras.** DVRs allow only a few sessions (a CP Plus DVR allows
  4), so every camera of a DVR shares one. It reconnects by itself with backoff after a network drop.
- **Direct P2P with relay fallback.** Video normally flows straight between Homebridge and the DVR,
  with the cloud relay as a fallback when a direct path isn't possible.
- **Snapshots** from the main stream, cached and refreshed in the background; while you watch, they
  come from the live view at no extra cost.
- **Live view** from the sub stream for small views and the main stream (up to 1080p) for full
  screen.
- **Sound in live view** (optional): the cameras' microphones in the Home app, as AAC-ELD with the
  bundled FFmpeg or Opus with most system builds.
- **Hardware encoding** with VAAPI (Intel/AMD) or V4L2 (Raspberry Pi, experimental), or software
  libx264.
- **Your own sources:** any camera can use an RTSP or HTTP URL instead of the DVR, for example from
  go2rtc.
- **Several DVRs** in one plugin, each with its own session and cameras, even on different clouds.

## Requirements
- Homebridge 1.8 or 2.x, on Node.js 22, 24 or 26.
- Your DVR's serial number and login.
- For **CP Plus / InstaOn**: an InstaOn **client username and key**. The InstaOn cloud needs a client
  identity, which **you supply yourself**: this plugin doesn't include or distribute one.
  Dahua / Easy4ip devices need no client key.
- FFmpeg: a build is installed with the plugin (`ffmpeg-for-homebridge`). If it isn't there (for
  example when npm is set not to run install scripts), the plugin uses `ffmpeg` from the system. For
  VAAPI, please install your system's FFmpeg (e.g. `apt install ffmpeg`), which the plugin then uses.

## Setup
1. Install the plugin from the Homebridge UI (search for *Dahua InstaOn*), or with
   `npm install -g homebridge-dahua-instaon`.
2. In the plugin's settings, choose the cloud and enter the DVR's serial, its username and
   password, and for InstaOn the client username and key. Press **Connect** to check them: it
   tells you which step fails, if one does, and lists the DVR's cameras with a snapshot of each.
3. Under **Cameras**, keep **All cameras on the DVR** (the default: every camera is added, named
   as on the DVR, and new ones are added at startup), or choose **Only the cameras I pick** and
   tick them, or add one by hand by its channel number on the DVR (starting at 1). Then **Save**.
4. Please run the plugin as a **child bridge** (Homebridge UI → the plugin → *Bridge Settings*). It
   keeps the cameras apart from your other accessories, so a camera problem can't affect them.
5. Restart Homebridge, and add the cameras in the Home app.

To add another DVR, press **Add another DVR** in the settings, and set it up the same way.

A minimal config:
```json
{
  "platform": "InstaOnDVR",
  "name": "InstaOn DVR",
  "clientUsername": "<InstaOn client username>",
  "clientUserkey": "<InstaOn client key>",
  "dvrs": [
    { "serial": "<your DVR serial>", "username": "admin", "password": "<DVR password>" }
  ]
}
```
That adds every camera on the DVR. To show only some, add `"cameraMode": "pick"` and a list to
the DVR: `"cameras": [{ "name": "Front Gate", "channel": 1 }, { "name": "Parking", "channel": 2 }]`.

### Several DVRs
Each DVR in `dvrs` has its own `serial`, login, `profile`, `mode`, `cameraMode`, `cameras` and
`tunnelPort`, and a `name` for the log. The encoder, sound and snapshot settings are shared, and so
is the InstaOn client identity: it belongs to the app, so one serves every InstaOn DVR.
```json
"dvrs": [
  { "name": "Home", "serial": "<home DVR serial>", "username": "admin", "password": "<home DVR password>" },
  { "name": "Office", "profile": "easy4ip", "serial": "<office DVR serial>", "username": "admin", "password": "<office DVR password>" }
]
```
Each DVR has its own P2P session, so one that is offline, or has a problem in its settings,
doesn't stop the others. Cameras keep their identity in HomeKit when DVRs are added or removed.

Configs from 0.1 and 0.2 have their one DVR's settings at the top level (`serial`, `username`,
`cameras`...). Those still work, and the settings page moves them into `dvrs` when you save. Once
`dvrs` lists a DVR, top-level DVR settings are ignored.

The login and keys live only in these settings (Homebridge's `config.json`). The settings UI
shows them as password fields, but `config.json` itself is plain text, so please keep its file
permissions and backups private, as for any camera plugin.

### Settings
| Setting | Default | |
|---|---|---|
| `profile` | `instaon` | Per DVR. `instaon` (CP Plus) or `easy4ip` (Dahua, Imou, Intelbras Mibo). |
| `cameraMode` | `all` | Per DVR. `all`: every camera on the DVR, found at startup. `pick`: only the `cameras` list. A config that lists cameras without `cameraMode` keeps just those. |
| `mode` | `auto` | Per DVR. `auto` (direct, falling back to the relay), `direct` or `relay`. |
| `encoder` | `libx264` | `libx264`, `h264_vaapi` or `h264_v4l2m2m`. |
| `hdLive` | `true` | Decode the main stream for full-screen views. Please turn it off on a Raspberry Pi. |
| `audio` | `false` | Sound in live view. The DVR must have audio on for both the main and sub streams. |
| `audioCodec` | `auto` | `auto` (AAC-ELD if the FFmpeg in use has libfdk_aac, else Opus), `aac-eld` or `opus`. |
| `audioGain` | `0` | Boost for quiet microphones, in dB (0 to 30). |
| `maxBitrate` | `2500` | Highest live bitrate sent to HomeKit (kbps). |
| `cameras[].source` | | Per DVR, with `pick`: an RTSP or HTTP URL to use for this camera instead of the DVR. |
| `tunnelPort` | `0` | Per DVR. The tunnel's local port on 127.0.0.1 (0 = automatic). It is never exposed on your network. |
| `dvrs` | | The DVRs (see *Several DVRs*). The settings marked *Per DVR* go in each. |
| `ffmpegPath` | | A specific FFmpeg binary. |
| `debugTunnel` | `false` | Log the tunnel's protocol messages. Keys and passwords are always hidden. |

## Bandwidth and CPU
- **Idle:** the P2P session sends a small heartbeat every few seconds, a few MB a month.
- **Live view:** one stream from the DVR per viewer. A CP Plus 1440p HEVC main stream measured
  about 0.85 Mbps by day and about 2 Mbps at night (sensor noise); the sub stream is much lighter.
- **CPU:** decoding 1440p HEVC takes about 0.6 of a core on a laptop-class CPU. On a Raspberry Pi,
  please set `hdLive` to `false`, so live view uses the sub stream.

## Troubleshooting
- **"Unauthorized" from the cloud right after a restart:** InstaOn sometimes answers this for a
  minute or two. The plugin retries, and gives up only after an hour, with a message asking you to
  check your keys.
- **The DVR seems busy or slow to connect after restarts:** the DVR allows only a few P2P sessions
  and keeps a dropped one for up to ~90 s. Restarting Homebridge several times in a row can lock it
  out for a minute or two; please wait, and the plugin reconnects by itself.
- **No sound in live view:** turn on `audio`, then check that the DVR sends audio on both the main
  and sub streams of that channel (its encode settings), and restart Homebridge. **Connect** shows a
  🔊 next to each camera whose stream has sound. The log says which codec is used, and whether the
  FFmpeg in use can encode it; the system FFmpeg used for VAAPI usually has Opus but not AAC-ELD.
- **Live view stutters or stalls:** a saturated Wi-Fi link or uplink can starve the session.
  Please check the link before anything else.
- **When opening an issue,** please include the report from
  `npx dahua-instaon-p2p doctor <serial> --profile instaon --mode auto`: it has no secrets, and
  masks the serial and network addresses. The `debugTunnel` log helps too: it hides your logins,
  keys and the DVR's addresses, and shortens the serial, but please look it over before posting.

## Using the cameras in other apps
The library's command line can expose the DVR's RTSP on a local port, for VLC, Frigate and others:
```bash
npx dahua-instaon-p2p tunnel <serial> --profile instaon --mode auto -l 1554
```
Please note this opens **one more** of the DVR's P2P sessions (4 at most on CP Plus), alongside the
plugin's.

## Credits
- [dahua-instaon-p2p](https://github.com/sam97/dahua-instaon-p2p), a fork of
  [ludufre/dahua-p2p](https://github.com/ludufre/dahua-p2p), for the P2P tunnel.
- [khoanguyen-3fc/dh-p2p](https://github.com/khoanguyen-3fc/dh-p2p) for the protocol work it
  builds on.
- [ffmpeg-for-homebridge](https://github.com/homebridge/ffmpeg-for-homebridge) for the FFmpeg build.

## License
MIT. Please refer to [LICENSE](LICENSE).
