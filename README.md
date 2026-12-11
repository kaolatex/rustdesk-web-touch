# RustDesk Touch — Universal Web Client

Universal RustDesk Web Client optimized for touch devices (**iPad / Tablet / Mobile**) on Safari & modern mobile browsers, ready to deploy to **Cloudflare Pages**.

## Features

- **Universal Connection Hub**: Minimalist monochrome UI with Remote ID, Password, collapsible Custom Server / Relay Key (`rs-ny.rustdesk.com` default), and `localStorage` Recent Connections (Saved Hosts) for one-click reconnect.
- **Dual Mouse Mode**:
  - **Virtual Trackpad (default)**: Relative `dx, dy` cursor movement anywhere on screen with an always-visible virtual cursor, 1-finger tap (Left Click), 2-finger tap (Right Click), 2-finger vertical drag (Scroll Wheel), and double-tap-and-drag (Drag & Drop / text selection).
  - **Direct Touch Mode**: Direct coordinate tap/drag.
- **Dual Keyboard System**:
  - **Native iPadOS / Android Keyboard**: Hidden `<input>` bridge (`16px` font-size to prevent iOS Safari zoom) capturing `input`, `compositionend` (Thai/English/IME), and special keys.
  - **Virtual Shortcut & Full Windows Keyboard Overlay**: `Esc`, `Tab`, `Ctrl`, `Alt`, `Win`, `Shift`, `F1–F12`, 4-way Arrow keys, and one-tap Windows shortcuts (`Ctrl+C`, `Ctrl+V`, `Ctrl+Z`, `Ctrl+A`, `Alt+Tab`, `Win+D`, `Alt+F4`, `Ctrl+Alt+Del`).
- **Floating Control Dock**: Draggable compact toolbar with Mouse Mode toggle, dedicated Left/Right click buttons, Native Keyboard, Shortcut/Fn Bar, Fit/Fill/1:1 scaling, and Disconnect.
- **Interactive Touch Sandbox**: Built-in simulated 1920×1080 remote desktop to test all touch gestures and keyboard inputs immediately.
- **Cloudflare Pages Ready**: Includes `public/_headers` with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` for WASM / `SharedArrayBuffer` support on Safari iPadOS.

## Local Development

```bash
npm install
npm run dev
```

## Build & Deploy to Cloudflare Pages

```bash
npm run build
npx wrangler pages deploy dist --project-name rustdesk-web-touch
```

Or connect this GitHub repository directly in the **Cloudflare Dashboard → Workers & Pages → Create → Pages**:
- **Build command**: `npm run build`
- **Build output directory**: `dist`
