# CYD Control

CYD Control is a Spotify now-playing display for the **ESP32-2432S028R "Cheap Yellow Display" (CYD)**.

A small Windows desktop app reads what is playing in Spotify and sends it to the display over a USB cable. The display shows the track, album art, progress, and synced lyrics, and you can tap the screen to control playback. The display does not need Wi-Fi.

## Images

The desktop app:

![CYD Control desktop app](docs/app.png)

What shows on the display:

| Landscape (320×240) | Portrait (240×320) |
| --- | --- |
| ![Landscape display](docs/display-landscape.png) | ![Portrait display](docs/display-portrait.png) |

- **Landscape**: album art, synced lyrics, progress, title, and artist.
- **Portrait**: a larger cover with a full-screen colour aura taken from the album, progress, title, and artist (no lyrics).

## Install

### 1. Install the desktop app

Download `CYD-Control-Setup-1.0.0.exe` from [Releases](../../releases) and run it. It installs for your Windows account only (no admin rights needed) and adds Desktop and Start menu shortcuts. The installer is not code-signed, so Windows may show a SmartScreen warning. Click **More info → Run anyway**.

### 2. Flash the display (first time only)

The firmware is in this repository (`src/`, `include/`, `platformio.ini`). Build and upload it with PlatformIO:

```powershell
python -m platformio run -t upload --upload-port COM6
```

Change `COM6` to the display's serial port.

### 3. Connect Spotify

1. Open **CYD Control** and click **Settings**.
2. Create a Spotify app at [developer.spotify.com](https://developer.spotify.com/dashboard) and add the Redirect URI shown in Settings (default `http://127.0.0.1:8888/callback`).
3. Paste its **Client ID** into Settings and click **Log in with Spotify**.
4. Plug in the display with a USB data cable, click **Connect**, and choose the CH340 serial port.
5. Play a song in Spotify.

On Windows you can also set **Settings → Now-playing source** to **This PC** to read playback from the Spotify desktop app on the same PC. This needs no Spotify login and is not affected by Spotify Web API rate limits. Volume control still uses the Web API.

If the app cannot open the serial port, another program (for example NZXT CAM or a serial monitor) may have it open. Close it and click **Connect** again.

## Display controls

- Tap the album art or the bottom centre to play/pause.
- Tap the bottom left or right to skip tracks, or swipe across the display.
- The BOOT button also toggles play/pause.

## Development

```powershell
cd app
npm install
npm start      # run the desktop app
npm test       # protocol and artwork tests
npm run dist   # build the Windows installer into app/dist
```

Firmware build: `python -m platformio run -e cyd`
Firmware upload: `python -m platformio run -e cyd -t upload --upload-port COM6`

The USB serial protocol is documented in [PROTOCOL.md](PROTOCOL.md).

## License

Licensed under the [Apache License, Version 2.0](LICENSE).

