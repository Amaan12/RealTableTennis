# Real Tennis 3D

Zero-build 3D Tennis web game powered by **Three.js**, custom **240 Hz swept-collision + Magnus-spin physics**, a **closed-loop projectile aim solver**, AI opponents (`Easy`–`Pro`), and **serverless WebRTC P2P multiplayer** with client-side prediction — hosted statically on GitHub Pages.

**Play Live:** [https://amaan12.github.io/RealTableTennis/](https://amaan12.github.io/RealTableTennis/)

---

## Features

- **Instant Solo vs AI Bot (`Easy`, `Medium`, `Hard`, `Pro`):** Loads directly into `1P vs Bot` across Hardcourt Blue, Red Clay, Championship Grass, and Pro Indoor stadiums with Daylight, Sunset, and Night lighting.
- **Pure Court Aim & Tunable `LT` Trajectory Range:**
  - **Right Stick / Mouse** sets an interpolated ground aim ring anywhere across Left/Right angles and Short/Deep depth on the opponent's court.
  - **Left Trigger (`LT`) / `Shift`** smoothly controls shot speed & net clearance along a user-tunable **LT Net Clearance (`1 → 0`)** dual-range slider (default `0.20 – 0.95 m` above the net, expandable up to `6.00 m` for sky-high lobs).
  - **Closed-Loop Ballistics:** Combines realistic air drag, court friction, and Magnus spin with calibrated projectile targeting so aimed swings land reliably on the court aim ring.
  - **Hold-to-Release Serve Toss:** Holding `RB` / `Space` / `Right Click` up to `2.0 s` charges toss height and launches cleanly on release.
- **Practice & Assist Controls:** `Serve Practice`, `Infinite Shot Practice` (live cross-court feeds with randomized spin), `No Out (Opponent Side)`, toggleable **Bounce Indicator**, and tunable **Auto-Height Limits**.
- **Serverless & Self-Hosted Multiplayer (`Online P2P`):**
  - Powered by [Trystero](https://github.com/dmotz/trystero) over WebRTC DataChannels (**Nostr** default, **MQTT**, **Torrent**) **plus a 4th `Local WS` relay** (zero-dependency Node WebSocket relay + free Cloudflare Quick Tunnel).
  - 5-character room codes, **Callsign**, one-click `?room=CODE` / `?ws=...` invite URL sharing, and auto-join on link open.
  - **Client-Side Ball Prediction & Host Reconciliation:** Both Host and Guest simulate `240 Hz` local ball collisions with `0 ms` stroke response while syncing `25 Hz` Host state snapshots (`half-RTT` forward extrapolation + smooth drift blending).
  - **Live Host → Guest Settings Sync:** Host updates to match format, stadium surface, lighting, practice toggles, bounce indicator, physics sliders, and clearance limits update live on the Guest client.
  - **NAT, Player Ping & Bandwidth Telemetry:** Live per-player ping (`ms`), packet rate (`pps`), wire bandwidth (`KB/s`), cumulative `MB`, ICE candidate type (`Direct LAN` / `STUN NAT` / `TURN Relay` / `Local WS`), plus a browser-local **ICE** drawer for custom `iceServers` JSON or TURN URLs.

---

## Controls

| Action | Gamepad | Mouse + Keyboard |
| --- | --- | --- |
| Move across court & forward/back | `Left Stick` | `W A S D` |
| Pure Court Aim (`L/R` & `Short/Deep`) | `Right Stick` | `Mouse Move` *(or `Q / E` yaw)* |
| Speed / Height (`0` High Arc → `1` Fast Net-Skim) | `Left Trigger (LT)` | `Shift` *(Hold)* |
| Digital Shot Trigger | `Right Trigger (RT)` | `Left Click` |
| Variable Serve Toss *(Hold 0–2 s & release)* | `Right Bumper (RB)` | `Space` / `Right Click` |
| Rematch / Reset | `Start / Menu` | `R` |
| Toggle Sidebar / Fullscreen | — | `Tab` / `F` |

---

## Project Structure

```text
├── index.html          # App layout, Three.js importmap, HUD & Multiplayer sidebar
├── styles.css          # Dark tournament UI theme & responsive dual-range controls
├── src/
│   ├── physics.js      # 240 Hz swept collision, Magnus spin & closed-loop aim solver
│   ├── input.js        # Gamepad/KB+M input, swing commit latch, auto-height & toss charge
│   ├── render.js       # Three.js stadium, court surfaces, ball/trail FX, aim & bounce rings
│   ├── bot.js          # Trajectory-predicting AI across Easy..Pro presets
│   ├── audio.js        # Zero-dependency Web Audio API procedural court/racket SFX
│   ├── net.js          # Trystero WebRTC P2P wrapper, STUN/TURN ICE config & NAT stats
│   └── game.js         # Match loop, ITF rules, CSP reconciliation & Host settings sync
├── .gitignore
├── package.json        # NPX launcher entry (`npx --yes github:Amaan12/RealTableTennis`)
├── relay.mjs           # Zero-dependency WebSocket room relay + Cloudflare Quick Tunnel
└── README.md
```

---

## Unlimited Wi-Fi Host Relay (`Local WS` — No Card, No Limits)

If your routers block WebRTC STUN and you don't want to use a TURN quota, select **`Local WS`** (the 4th relay in **Online P2P**), click **`Copy Command`**, and run this one command in any terminal (requires Node.js 18+):

```bash
npx --yes github:Amaan12/RealTableTennis
```

*(If running from an already cloned folder, `node relay.mjs` also works.)*

The command starts a local WebSocket relay on your PC, launches a free encrypted **Cloudflare Quick Tunnel** (`wss://...trycloudflare.com` — no account or card needed), and prints two links:
1. **Your Host Link** — click to auto-host.
2. **Friend Invite Link** — send to your friend (`https://amaan12.github.io/RealTableTennis/?relay=ws&ws=wss://...&room=...`). They just click it in any browser with zero setup.

---

## Local Development

Because Real Tennis 3D uses native ES modules (`<script type="module">`), serve the folder over a local static HTTP server rather than opening via `file://`:

```bash
python -m http.server 8000
# or
npx serve .
```

Then open `http://localhost:8000` in your browser (or two browser windows to test Host & Join locally).

---

## Notes on P2P & Mobile Data / Strict NAT

Because Real Tennis 3D runs 100% statically on GitHub Pages with no backend servers, WebRTC uses public STUN servers (`stun.cloudflare.com:3478`, `stun.l.google.com:19302`) for NAT traversal. Standard broadband/Wi-Fi connections connect directly in most cases; however, peers behind strict symmetric NAT / mobile CGNAT may require a TURN relay. Click **ICE** in the **Online P2P** panel to paste custom `iceServers` JSON or a TURN API URL (saved only in your browser's `localStorage`), or switch between **Nostr**, **MQTT**, and **Torrent** relays.

---

## License

**All Rights Reserved — Copyright © 2026 Amaan12.**

Real Tennis 3D, including all source code, game design, visuals, physics, and audio synthesis in this repository, is the exclusive property of **Amaan12**. Playing the game on the official hosted site is permitted, but no part of this repository may be copied, modified, redistributed, sublicensed, or used (commercially or non-commercially) without explicit written permission from **Amaan12**.
