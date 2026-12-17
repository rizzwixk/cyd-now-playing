#include <Arduino.h>
#include <SPI.h>
#include <TFT_eSPI.h>
#include <XPT2046_Touchscreen.h>
#include <Preferences.h>

#include "config.h"
#include "state.h"
#include "ui.h"

// ---------------------------------------------------------------------------
// Globals (UI task only)
// ---------------------------------------------------------------------------
static TFT_eSPI tft;
static XPT2046_Touchscreen ts(XPT2046_CS, XPT2046_IRQ);
static SPIClass touchSpi(VSPI);

static uint16_t cBg, cPanel, cText, cMuted, cDim, cAccent, cBarBg;

// This CYD panel renders RGB565 values as their photographic negative, and its
// inversion command has no visible effect. Pre-invert each color so the panel
// displays the intended palette.
static uint16_t displayColor(uint8_t r, uint8_t g, uint8_t b) {
  return tft.color565(255 - r, 255 - g, 255 - b);
}

// Inverting all 16 bits of an RGB565 value inverts each 5/6/5 channel, which is
// the same pre-inversion needed for raw album-art pixels.
static uint16_t displayPixel(uint16_t pixel) {
  return (uint16_t)~pixel;
}

enum class Screen : uint8_t { Boot, Idle, Empty, Track };

static Screen curScreen = Screen::Boot;

// ---------------------------------------------------------------------------
// Responsive layout: landscape 320x240 and portrait 240x320
// ---------------------------------------------------------------------------
static constexpr int PORTRAIT_ART_W = 200;
static constexpr int PORTRAIT_ART_H = 200;

struct Layout {
  int w, h;
  // Boot / Idle / Empty screens
  int namePillY;
  int bootTitleY, bootSubtitleY, bootBarX, bootBarY, bootBarW, bootCaptionY;
  int statusIconY, statusTitleFont, statusTitleY, statusLine1Y, statusLine2Y;
  int footerDotY, footerIdY;
  // Track screen
  int artX, artY, artW, artH;  // artW/artH are on-screen; the cache is ART_W x ART_H
  int auraX, auraY, auraW, auraH, auraXFadePx, auraYFadePx;
  int auraSigma0, auraSigma1, auraSigma2;
  int barX, barY, barW, barH;
  int chromeY, chromeH, titleY, artistY;
  // Lyrics
  int lyricCx, lyricMaxW, lyricMinLeft, lyricMaxRight;
  int lyricLabelTop, lyricTop, lyricHeight;
  int lyricFont2Lines, lyricFont1Lines;
  bool lyricsInAurora;
  bool ambientAura;  // true: full-screen ambient aura, no lyrics, scaled art
  // Touch zones
  int touchRowY, touchPrevEnd, touchPlayEnd;
};

static constexpr Layout LANDSCAPE = {
  320, 240,
  18,
  81, 138, 100, 161, 120, 183,
  67, 4, 108, 136, 154,
  196, 216,
  ART_X, ART_Y, ART_W, ART_H,
  8, 6, 304, 177, 52, 26, 15, 18, 14,
  14, 186, 292, 5,
  204, 31, 212, 229,
  239, 134, 166, 311,
  31, 44, 124,
  7, 10,
  true,
  false,
  182, 106, 214,
};

// Portrait 240x320: a full-screen ambient aura (album palette) sits behind
// everything. A larger 200x200 cover is centered near the top; there are no
// lyrics. Progress, times, title, and artist overlay the aura below the cover.
static constexpr Layout PORTRAIT = {
  240, 320,
  16,
  116, 168, 60, 196, 120, 222,
  98, 2, 146, 176, 194,
  266, 288,
  (240 - PORTRAIT_ART_W) / 2, 26, PORTRAIT_ART_W, PORTRAIT_ART_H,
  0, 0, 240, 320, 0, 0, 64, 66, 62,
  16, 240, 208, 5,
  0, 0, 274, 294,
  0, 0, 0, 0,
  0, 0, 0,
  0, 0,
  false,
  true,
  232, 80, 160,
};

static const Layout* L = &LANDSCAPE;
static bool appliedPortrait = false;
static bool layoutDirty = false;

static void selectLayout(bool portrait) {
  L = portrait ? &PORTRAIT : &LANDSCAPE;
}

// What is currently drawn on the Track screen (to avoid needless redraws)
static char drawnTitle[TITLE_LEN];
static char drawnArtist[ARTIST_LEN];
static char drawnAlbum[ALBUM_LEN];
static char drawnName[40];
static bool drawnPlaying = false;
static bool drawnArtValid = false;

// The device keeps the current cover so pausing can fade it to grayscale and
// resuming can fade the original colors back in without retransferring art.
static uint16_t* artworkCache = nullptr;
static uint16_t* previousArtworkCache = nullptr;
static uint16_t grayArtRows[(size_t)ART_CHUNK_ROWS * ART_W];
// Strip buffer used to push bands of the portrait ambient aura.
static constexpr int AURA_STRIP_ROWS = 8;
static constexpr int AURA_STRIP_MAX_W = 240;
static uint16_t auraStrip[(size_t)AURA_STRIP_MAX_W * AURA_STRIP_ROWS];
static uint32_t artCacheSeq = 0;
static uint16_t artCacheRows = 0;
static bool artOldSourceAvailable = false;
static uint8_t artOldDisplayTone = 0;
static bool artFadeActive = false;
static uint32_t artFadeStartMs = 0;
static uint32_t artFadeLastDrawMs = 0;
static uint8_t artFadeLastAlpha = 255;
static constexpr uint32_t ART_FADE_DURATION_MS = 480;
static constexpr uint32_t ART_FADE_FRAME_MS = 45;
static float artTone = 0.0f;
static uint8_t artToneDrawn = 0;
static bool artToneInitialized = false;
static bool artToneWasMoving = false;
static uint32_t artToneLastUpdateMs = 0;
static uint32_t artToneLastDrawMs = 0;
static constexpr uint32_t ART_TONE_FRAME_MS = 45;
static constexpr float ART_TONE_DURATION_MS = 280.0f;

// Progress ticker
static uint32_t progBasePos = 0;
static uint32_t progBaseAt = 0;
static uint32_t progDur = 0;
static bool progPlaying = false;
static uint32_t progLastDrawAt = 0;

// Art handshake bookkeeping
static uint32_t lastArtAttempt = 0;
static uint32_t rejectArtSeq = 0;

static uint8_t appliedBrightness = DEFAULT_BRIGHTNESS;
static bool uiReady = false;

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------
static void ellipsize(const char* src, char* dst, size_t cap, int maxW) {
  strlcpy(dst, src ? src : "", cap);
  if (tft.textWidth(dst) <= maxW) return;
  size_t n = strlen(dst);
  char tmp[256];
  while (n > 1) {
    n--;
    size_t k = n < sizeof(tmp) - 3 ? n : sizeof(tmp) - 3;
    memcpy(tmp, dst, k);
    tmp[k] = 0;
    strcat(tmp, "..");
    if (tft.textWidth(tmp) <= maxW) {
      strlcpy(dst, tmp, cap);
      return;
    }
  }
  strlcpy(dst, "..", cap);
}

static void fmtTime(uint32_t ms, char* out, size_t cap) {
  uint32_t s = ms / 1000;
  uint32_t h = s / 3600;
  uint32_t m = (s / 60) % 60;
  uint32_t sec = s % 60;
  if (h > 0) {
    snprintf(out, cap, "%u:%02u:%02u", (unsigned)h, (unsigned)m, (unsigned)sec);
  } else {
    snprintf(out, cap, "%u:%02u", (unsigned)m, (unsigned)sec);
  }
}

static void centerText(const char* s, int y, uint8_t font, uint16_t fg, uint16_t bg) {
  tft.setTextDatum(MC_DATUM);
  tft.setTextFont(font);
  tft.setTextSize(1);
  tft.setTextColor(fg, bg);
  tft.drawString(s, L->w / 2, y);
  tft.setTextDatum(TL_DATUM);
}

// ---------------------------------------------------------------------------
// Screen painters
// ---------------------------------------------------------------------------
static void drawBoot() {
  tft.fillScreen(cBg);
  centerText("CYD", L->bootTitleY, 4, cText, cBg);
  centerText("Now-Playing Display", L->bootSubtitleY, 2, cMuted, cBg);
  tft.fillRoundRect(L->bootBarX, L->bootBarY, L->bootBarW, 6, 3, cBarBg);
  tft.fillRoundRect(L->bootBarX, L->bootBarY, 48, 6, 3, cAccent);
  centerText("Starting display", L->bootCaptionY, 1, cDim, cBg);
}

static void drawNamePill(const char* name) {
  char source[64];
  char tmp[64];
  strlcpy(source, (name && name[0]) ? name : "CYD Display", sizeof(source));
  tft.setTextFont(1);
  tft.setTextSize(1);
  ellipsize(source, tmp, sizeof(tmp), L->w - 70);
  tft.setTextColor(cMuted, cBg);
  tft.setTextDatum(MC_DATUM);
  tft.drawString(tmp, L->w / 2, L->namePillY);
  tft.setTextDatum(TL_DATUM);
}

static void drawUsbIcon(int cx, int cy) {
  tft.drawFastVLine(cx, cy - 5, 14, cText);
  tft.fillTriangle(cx - 4, cy - 5, cx + 4, cy - 5, cx, cy - 11, cText);
  tft.fillCircle(cx, cy + 11, 2, cText);
  tft.drawLine(cx, cy + 1, cx - 8, cy - 3, cMuted);
  tft.fillCircle(cx - 9, cy - 3, 2, cText);
  tft.drawLine(cx, cy - 3, cx + 8, cy - 7, cMuted);
  tft.fillRect(cx + 6, cy - 12, 5, 6, cText);
}

static void drawPlayIcon(int cx, int cy) {
  tft.fillTriangle(cx - 6, cy - 11, cx - 6, cy + 11, cx + 11, cy, cText);
}

static void drawFooterStatus(const SharedState& m, bool connected) {
  const char* status = connected ? "USB connected" : "USB not connected";
  tft.setTextFont(2);
  tft.setTextSize(1);
  tft.setTextColor(connected ? cText : cMuted, cBg);
  int textW = tft.textWidth(status);
  tft.fillCircle(L->w / 2 - textW / 2 - 4, L->footerDotY, 3, connected ? cAccent : cDim);
  tft.setTextDatum(MC_DATUM);
  tft.drawString(status, L->w / 2 + 7, L->footerDotY);

  char idLine[64];
  if (m.id[0]) {
    snprintf(idLine, sizeof(idLine), "ID  %s", m.id);
  } else {
    strlcpy(idLine, "ID pending", sizeof(idLine));
  }
  tft.setTextFont(1);
  tft.setTextColor(cDim, cBg);
  tft.drawString(idLine, L->w / 2, L->footerIdY);
  tft.setTextDatum(TL_DATUM);
}

static void drawWaiting(const SharedState& m) {
  tft.fillScreen(cBg);
  drawNamePill(m.name);
  drawUsbIcon(L->w / 2, L->statusIconY);
  centerText("Waiting for app", L->statusTitleY, L->statusTitleFont, cText, cBg);
  centerText("Open CYD Control, then choose", L->statusLine1Y, 2, cMuted, cBg);
  centerText("Connect USB for this display.", L->statusLine2Y, 2, cDim, cBg);
  drawFooterStatus(m, false);
}

static void drawEmpty(const SharedState& m) {
  tft.fillScreen(cBg);
  drawNamePill(m.name);
  drawPlayIcon(L->w / 2, L->statusIconY);
  centerText("Nothing playing", L->statusTitleY, L->statusTitleFont, cText, cBg);
  centerText("Play a track in Spotify.", L->statusLine1Y, 2, cMuted, cBg);
  centerText("Your display will update here.", L->statusLine2Y, 2, cDim, cBg);
  drawFooterStatus(m, true);
}

static void drawProgress(uint32_t pos, uint32_t dur) {
  tft.fillRoundRect(L->barX, L->barY, L->barW, L->barH, L->barH / 2, cBarBg);
  if (dur > 0) {
    if (pos > dur) pos = dur;
    int w = (int)((uint64_t)pos * L->barW / dur);
    if (w > 0 && w < L->barH) w = L->barH;
    if (w > 0) tft.fillRoundRect(L->barX, L->barY, w, L->barH, L->barH / 2, cAccent);
  }
  // Clear and redraw only the time row below the bar.
  const int timeY = L->barY + L->barH + 3;
  tft.fillRect(L->barX, L->barY + L->barH + 1, L->barW, timeY - (L->barY + L->barH + 1) + 8, cBg);
  char a[16], b[16];
  fmtTime(pos, a, sizeof(a));
  fmtTime(dur, b, sizeof(b));
  tft.setTextFont(1);
  tft.setTextSize(1);
  tft.setTextColor(cMuted, cBg);
  tft.setTextDatum(TL_DATUM);
  tft.drawString(a, L->barX, timeY);
  tft.setTextDatum(TR_DATUM);
  tft.drawString(b, L->barX + L->barW, timeY);
  tft.setTextDatum(TL_DATUM);
}

static void drawArtPlaceholder(bool noArt) {
  tft.fillRoundRect(L->artX, L->artY, ART_W, ART_H, 10, cPanel);
  tft.setTextDatum(MC_DATUM);
  tft.setTextFont(2);
  tft.setTextSize(1);
  tft.setTextColor(cDim, cPanel);
  tft.drawString(noArt ? "No artwork" : "Loading art...", L->artX + ART_W / 2, L->artY + ART_H / 2);
  tft.setTextDatum(TL_DATUM);
}

static uint16_t grayscaleArtPixel(uint16_t cachedPixel) {
  if (cachedPixel == cBg) return cBg;
  const uint16_t raw = (uint16_t)~cachedPixel;
  const int r5 = (raw >> 11) & 0x1F;
  const int g6 = (raw >> 5) & 0x3F;
  const int b5 = raw & 0x1F;
  const int r8 = (r5 << 3) | (r5 >> 2);
  const int g8 = (g6 << 2) | (g6 >> 4);
  const int b8 = (b5 << 3) | (b5 >> 2);
  int lum = (r8 * 77 + g8 * 150 + b8 * 29) >> 8;
  lum = (lum * 220) >> 8;
  const uint16_t grayRaw = (uint16_t)(((lum & 0xF8) << 8) |
                                      ((lum & 0xFC) << 3) | (lum >> 3));
  return displayPixel(grayRaw);
}

static inline uint16_t tonedArtPixel(uint16_t cachedPixel, uint8_t tone) {
  if (tone == 0) return cachedPixel;
  if (tone == 255) return grayscaleArtPixel(cachedPixel);
  if (cachedPixel == cBg) return cBg;
  const uint16_t raw = (uint16_t)~cachedPixel;
  const int r5 = (raw >> 11) & 0x1F;
  const int g6 = (raw >> 5) & 0x3F;
  const int b5 = raw & 0x1F;
  const int r8 = (r5 << 3) | (r5 >> 2);
  const int g8 = (g6 << 2) | (g6 >> 4);
  const int b8 = (b5 << 3) | (b5 >> 2);
  const int lum = (((r8 * 77 + g8 * 150 + b8 * 29) >> 8) * 220) >> 8;
  const int inverse = 255 - (int)tone;
  const int rr = (r8 * inverse + lum * tone + 127) / 255;
  const int gg = (g8 * inverse + lum * tone + 127) / 255;
  const int bb = (b8 * inverse + lum * tone + 127) / 255;
  const uint16_t out = (uint16_t)(((rr & 0xF8) << 8) | ((gg & 0xFC) << 3) | (bb >> 3));
  return displayPixel(out);
}

static inline uint16_t blendArtPixels(uint16_t from, uint16_t to, uint8_t alpha) {
  if (alpha == 0) return from;
  if (alpha == 255) return to;
  const int inverse = 255 - (int)alpha;
  const int fr = (from >> 11) & 0x1F;
  const int fg = (from >> 5) & 0x3F;
  const int fb = from & 0x1F;
  const int tr = (to >> 11) & 0x1F;
  const int tg = (to >> 5) & 0x3F;
  const int tb = to & 0x1F;
  const int r = (fr * inverse + tr * alpha + 127) / 255;
  const int g = (fg * inverse + tg * alpha + 127) / 255;
  const int b = (fb * inverse + tb * alpha + 127) / 255;
  return (uint16_t)((r << 11) | (g << 5) | b);
}

// ---------------------------------------------------------------------------
// Portrait cover: the 150x150 artwork cache is upscaled (nearest) to 200x200
// on the way to the panel. Source index tables keep the tone and fold
// animations cheap.
// ---------------------------------------------------------------------------
static constexpr int SCALED_ART_MAX = 200;
static constexpr int ART_STRIP_ROWS = 4;
static_assert(PORTRAIT.artW == SCALED_ART_MAX && PORTRAIT.artH == SCALED_ART_MAX &&
              SCALED_ART_MAX % ART_STRIP_ROWS == 0, "unexpected portrait cover size");
static uint16_t scaledArtStrip[(size_t)SCALED_ART_MAX * ART_STRIP_ROWS];
static uint8_t scaledSrcX[SCALED_ART_MAX];
static uint8_t scaledSrcY[SCALED_ART_MAX];
static bool scaledTablesReady = false;

static void ensureScaledArtTables() {
  if (scaledTablesReady) return;
  for (int i = 0; i < SCALED_ART_MAX; ++i) {
    scaledSrcX[i] = (uint8_t)((i * ART_W) / SCALED_ART_MAX);
    scaledSrcY[i] = (uint8_t)((i * ART_H) / SCALED_ART_MAX);
  }
  scaledTablesReady = true;
}

static void renderScaledArtTone(uint8_t tone) {
  ensureScaledArtTables();
  const int aw = L->artW;
  const int ah = L->artH;
  int destRows = (int)((uint32_t)artCacheRows * (uint32_t)ah / ART_H);
  if (destRows > ah) destRows = ah;
  for (int row = 0; row < destRows; row += ART_STRIP_ROWS) {
    const int rows = (destRows - row) < ART_STRIP_ROWS ? (destRows - row) : ART_STRIP_ROWS;
    uint16_t* dst = scaledArtStrip;
    for (int ry = 0; ry < rows; ++ry) {
      const uint16_t* src = artworkCache + (size_t)scaledSrcY[row + ry] * ART_W;
      for (int dx = 0; dx < aw; ++dx) {
        const uint16_t p = src[scaledSrcX[dx]];
        *dst++ = tone == 0 ? p : tonedArtPixel(p, tone);
      }
    }
    tft.pushImage(L->artX, L->artY + row, aw, rows, scaledArtStrip);
  }
}

// Portrait version of the record-sleeve fold used when the cover changes.
static void renderScaledCoverSwitchFrame(uint8_t alpha, uint8_t newTone) {
  if (!artworkCache || artCacheRows < ART_H) return;
  ensureScaledArtTables();
  const float p = (float)alpha / 255.0f;
  const bool showingNew = p >= 0.5f;
  const float pi = 3.14159265f;
  const float fold = showingNew ? cosf((1.0f - p) * pi) : cosf(p * pi);
  const float brightness = 1.0f - 0.55f * fabsf(sinf(p * pi));
  const uint8_t brightnessAlpha = (uint8_t)(brightness * 255.0f + 0.5f);
  const int scaledWidth = (int)(ART_W * fold + 0.5f);
  const int left = (ART_W - scaledWidth) / 2;
  const int right = left + scaledWidth;

  int foldSrc[ART_W];
  for (int sx = 0; sx < ART_W; ++sx) {
    int sourceX = -1;
    if (scaledWidth > 0 && fold > 0.001f && sx >= left && sx < right) {
      sourceX = (int)((float)(sx - left) / fold);
      if (sourceX < 0) sourceX = 0;
      if (sourceX >= ART_W) sourceX = ART_W - 1;
    }
    foldSrc[sx] = sourceX;
  }

  const int aw = L->artW;
  const int ah = L->artH;
  for (int row = 0; row < ah; row += ART_STRIP_ROWS) {
    uint16_t* dst = scaledArtStrip;
    for (int ry = 0; ry < ART_STRIP_ROWS; ++ry) {
      const int sy = scaledSrcY[row + ry];
      for (int dx = 0; dx < aw; ++dx) {
        const int sourceX = foldSrc[scaledSrcX[dx]];
        uint16_t pixel = cBg;
        if (sourceX >= 0) {
          if (showingNew) {
            pixel = tonedArtPixel(artworkCache[(size_t)sy * ART_W + sourceX], newTone);
            pixel = blendArtPixels(cBg, pixel, brightnessAlpha);
          } else if (artOldSourceAvailable && previousArtworkCache) {
            pixel = tonedArtPixel(previousArtworkCache[(size_t)sy * ART_W + sourceX], artOldDisplayTone);
            pixel = blendArtPixels(pixel, cBg, (uint8_t)(255 - brightnessAlpha));
          }
        }
        *dst++ = pixel;
      }
    }
    tft.pushImage(L->artX, L->artY + row, aw, ART_STRIP_ROWS, scaledArtStrip);
  }
}

// Draw one frame of the color-to-grayscale artwork transition. Tone is 0 for
// the original cover and 255 for the dimmed grayscale pause state.
static void renderArtTone(uint8_t tone) {
  if (!artworkCache || artCacheRows == 0) return;
  if (L->ambientAura) {
    renderScaledArtTone(tone);
    return;
  }
  if (tone == 0) {
    tft.pushImage(L->artX, L->artY, ART_W, artCacheRows, artworkCache);
    return;
  }
  for (uint16_t row = 0; row < artCacheRows; row += ART_CHUNK_ROWS) {
    uint16_t rows = artCacheRows - row;
    if (rows > ART_CHUNK_ROWS) rows = ART_CHUNK_ROWS;
    const uint16_t* src = artworkCache + (size_t)row * ART_W;
    const size_t count = (size_t)ART_W * rows;
    for (size_t i = 0; i < count; ++i) grayArtRows[i] = tonedArtPixel(src[i], tone);
    tft.pushImage(L->artX, L->artY + row, ART_W, rows, grayArtRows);
  }
}

// Flip through covers like record sleeves: the old cover turns edge-on around
// its vertical center, then the new cover unfolds from edge-on to full size.
static void renderCoverSwitchFrame(uint8_t alpha, uint8_t newTone) {
  if (L->ambientAura) {
    renderScaledCoverSwitchFrame(alpha, newTone);
    return;
  }
  if (!artworkCache || artCacheRows < ART_H) return;
  const float p = (float)alpha / 255.0f;
  const bool showingNew = p >= 0.5f;
  const float pi = 3.14159265f;
  const float fold = showingNew ? cosf((1.0f - p) * pi) : cosf(p * pi);
  const float brightness = 1.0f - 0.55f * fabsf(sinf(p * pi));
  const uint8_t brightnessAlpha = (uint8_t)(brightness * 255.0f + 0.5f);
  const int scaledWidth = (int)(ART_W * fold + 0.5f);
  const int left = (ART_W - scaledWidth) / 2;
  const int right = left + scaledWidth;

  for (uint16_t row = 0; row < ART_H; row += ART_CHUNK_ROWS) {
    const size_t count = (size_t)ART_W * ART_CHUNK_ROWS;
    for (size_t i = 0; i < count; ++i) {
      const int x = (int)(i % ART_W);
      const int y = (int)row + (int)(i / ART_W);
      int sourceX = -1;
      if (scaledWidth > 0 && fold > 0.001f && x >= left && x < right) {
        sourceX = (int)((float)(x - left) / fold);
        if (sourceX < 0) sourceX = 0;
        if (sourceX >= ART_W) sourceX = ART_W - 1;
      }
      uint16_t pixel = cBg;
      if (sourceX >= 0) {
        if (showingNew) {
          pixel = tonedArtPixel(artworkCache[(size_t)y * ART_W + sourceX], newTone);
          pixel = blendArtPixels(cBg, pixel, brightnessAlpha);
        } else if (artOldSourceAvailable && previousArtworkCache) {
          pixel = tonedArtPixel(previousArtworkCache[(size_t)y * ART_W + sourceX], artOldDisplayTone);
          pixel = blendArtPixels(pixel, cBg, (uint8_t)(255 - brightnessAlpha));
        }
      }
      grayArtRows[i] = pixel;
    }
    tft.pushImage(L->artX, L->artY + row, ART_W, ART_CHUNK_ROWS, grayArtRows);
  }
}

static void startArtFade(bool playing, uint32_t now) {
  const uint8_t tone = playing ? 0 : 255;
  artFadeActive = true;
  artFadeStartMs = now;
  artFadeLastDrawMs = now;
  artFadeLastAlpha = 0;
  artTone = (float)tone;
  artToneDrawn = tone;
  artToneInitialized = true;
  artToneWasMoving = false;
  artToneLastUpdateMs = now;
  artToneLastDrawMs = now;
  renderCoverSwitchFrame(0, tone);
}

static void updateArtFade(bool onTrack, bool playing, uint32_t now) {
  if (!onTrack) {
    artFadeActive = false;
    return;
  }
  if (!artFadeActive || !artworkCache || artCacheRows < ART_H) return;
  const uint32_t elapsed = now - artFadeStartMs;
  const uint8_t tone = playing ? 0 : 255;
  if (elapsed >= ART_FADE_DURATION_MS) {
    renderCoverSwitchFrame(255, tone);
    artFadeLastAlpha = 255;
    artFadeActive = false;
    artOldSourceAvailable = false;
    artTone = (float)tone;
    artToneDrawn = tone;
    artToneInitialized = true;
    artToneWasMoving = false;
    return;
  }
  if (now - artFadeLastDrawMs < ART_FADE_FRAME_MS) return;
  const uint8_t alpha = (uint8_t)((elapsed * 255) / ART_FADE_DURATION_MS);
  if (alpha == artFadeLastAlpha) return;
  renderCoverSwitchFrame(alpha, tone);
  artFadeLastAlpha = alpha;
  artFadeLastDrawMs = now;
  artTone = (float)tone;
  artToneDrawn = tone;
}

static void updateArtTone(bool onTrack, bool playing, uint32_t now) {
  if (!onTrack || artFadeActive || !artworkCache || artCacheRows < ART_H || !artToneInitialized) return;
  const float target = playing ? 0.0f : 255.0f;
  if (artTone == target) {
    artToneWasMoving = false;
    return;
  }
  if (!artToneWasMoving) {
    artToneWasMoving = true;
    artToneLastUpdateMs = now;
    artToneLastDrawMs = now - ART_TONE_FRAME_MS;
  }
  const uint32_t dt = now - artToneLastUpdateMs;
  if (dt == 0) return;
  artToneLastUpdateMs = now;
  const float step = (float)(dt > 90 ? 90 : dt) * (255.0f / ART_TONE_DURATION_MS);
  if (artTone < target) {
    artTone += step;
    if (artTone > target) artTone = target;
  } else {
    artTone -= step;
    if (artTone < target) artTone = target;
  }
  const bool reached = artTone == target;
  if (reached || now - artToneLastDrawMs >= ART_TONE_FRAME_MS) {
    const uint8_t tone = (uint8_t)(artTone + 0.5f);
    if (tone != artToneDrawn || reached) {
      renderArtTone(tone);
      artToneDrawn = tone;
      artToneLastDrawMs = now;
    }
  }
}

static bool prepareNewArtwork(uint32_t seq) {
  const bool keepOldDisplayed = artFadeActive || artOldSourceAvailable ||
                                (artworkCache && artCacheRows >= ART_H);
  if (artFadeActive) {
    if (previousArtworkCache && artworkCache) {
      uint16_t* incoming = previousArtworkCache;
      previousArtworkCache = artworkCache;
      artworkCache = incoming;
      artOldSourceAvailable = true;
      artOldDisplayTone = (uint8_t)(artTone + 0.5f);
    } else {
      artOldSourceAvailable = false;
    }
    artFadeActive = false;
  } else if (artOldSourceAvailable && previousArtworkCache) {
    // A prior incoming transfer was interrupted; its old preview is still in
    // previousArtworkCache and the current target buffer can be reused.
  } else if (artworkCache && artCacheRows >= ART_H && previousArtworkCache) {
    uint16_t* incoming = previousArtworkCache;
    previousArtworkCache = artworkCache;
    artworkCache = incoming;
    artOldSourceAvailable = true;
    artOldDisplayTone = (uint8_t)(artTone + 0.5f);
  } else {
    artOldSourceAvailable = false;
  }
  artCacheSeq = seq;
  artCacheRows = 0;
  artToneInitialized = false;
  artToneWasMoving = false;
  return keepOldDisplayed;
}

// Draws the compact track details below the progress bar and time labels.
static void drawChrome(const SharedState& m) {
  char tmp[128];
  tft.fillRect(L->barX, L->chromeY, L->barW, L->chromeH, cBg);

  if (m.title[0]) {
    ellipsize(m.title, tmp, sizeof(tmp), L->barW);
  } else {
    strlcpy(tmp, "Untitled track", sizeof(tmp));
  }
  tft.setTextFont(2);
  tft.setTextSize(1);
  tft.setTextColor(cText, cBg);
  tft.setTextDatum(MC_DATUM);
  tft.drawString(tmp, L->w / 2, L->titleY);

  ellipsize(m.artist, tmp, sizeof(tmp), L->barW);
  tft.setTextFont(1);
  tft.setTextColor(cMuted, cBg);
  tft.drawString(tmp, L->w / 2, L->artistY);
  tft.setTextDatum(TL_DATUM);
}

// ---------------------------------------------------------------------------
// Lyrics column
// ---------------------------------------------------------------------------
static constexpr int LYRIC_RENDER_MAX = 11;
static constexpr int LYRIC_GAP = 6;
// Widest lyric column across layouts (portrait: 240 - 2 * 16 = 208 px).
static constexpr int LYRIC_MASK_MAX_W = 208;
static constexpr int LYRIC_MASK_BYTES = (LYRIC_MASK_MAX_W * 16 + 7) / 8;

struct LyricRenderLine {
  char text[LYRIC_LEN];
  int16_t left;
  int16_t top;
  int16_t width;
  uint8_t font;
  uint8_t height;
  uint16_t color;
  uint8_t mask[LYRIC_MASK_BYTES];
};

static LyricRenderLine lyricLines[LYRIC_RENDER_MAX];
static LyricRenderLine previousLyricLines[LYRIC_RENDER_MAX];
static int lyricLineCount = 0;
static int previousLyricLineCount = 0;
static uint32_t lyricLayoutRev = 0;
static bool lyricLayoutValid = false;
static bool lyricIsPlaceholder = false;
static bool lyricMotionActive = false;
static uint32_t lyricMotionStartMs = 0;
static uint32_t lyricMotionDurationMs = 440;
static int lyricScrollDistance = 0;

static void lyricLineRect(const LyricRenderLine& line, int& x, int& y, int& w, int& h) {
  x = (int)line.left - 3;
  y = (int)line.top - 1;
  w = (int)line.width + 6;
  h = (int)line.height + 2;
}

static void clearLyricLayoutRects() {
  for (int i = 0; i < lyricLineCount; ++i) {
    int x, y, w, h;
    lyricLineRect(lyricLines[i], x, y, w, h);
    tft.fillRect(x, y, w, h, cBg);
  }
}

static void drawLyricLayout() {
  for (int i = 0; i < lyricLineCount; ++i) {
    const LyricRenderLine& line = lyricLines[i];
    tft.setTextFont(line.font);
    tft.setTextSize(1);
    tft.setTextColor(line.color);
    tft.setTextDatum(TL_DATUM);
    tft.drawString(line.text, line.left, line.top);
  }
  tft.setTextDatum(TL_DATUM);
}

// Rasterize the glyphs once into per-line masks. During animation these masks
// are blended into the aurora frame before a single SPI transfer, which gives
// transparent text without erasing or redrawing it on every animation frame.
static TFT_eSprite glyphSprite(&tft);
static bool glyphSpriteReady = false;

static bool ensureGlyphSprite() {
  if (glyphSpriteReady) return glyphSprite.created();
  glyphSpriteReady = true;
  glyphSprite.setColorDepth(8);
  glyphSprite.createSprite(LYRIC_MASK_MAX_W + 4, 16);
  return glyphSprite.created();
}

static void rasterizeLyricMasks() {
  if (!ensureGlyphSprite()) return;
  for (int i = 0; i < lyricLineCount; ++i) {
    LyricRenderLine& line = lyricLines[i];
    memset(line.mask, 0, sizeof(line.mask));
    glyphSprite.fillSprite(TFT_BLACK);
    glyphSprite.setTextFont(line.font);
    glyphSprite.setTextSize(1);
    glyphSprite.setTextColor(TFT_WHITE);
    glyphSprite.setTextDatum(TL_DATUM);
    glyphSprite.drawString(line.text, 0, 0);
    for (int y = 0; y < line.height; ++y) {
      for (int x = 0; x < line.width; ++x) {
        const int bit = y * line.width + x;
        if (bit < LYRIC_MASK_BYTES * 8 && glyphSprite.readPixel(x, y) != 0) {
          line.mask[bit >> 3] |= (uint8_t)(1u << (bit & 7));
        }
      }
    }
  }
}

static void storeWrappedLyricLine(const char* text, uint8_t font, uint16_t color,
                                  int maxNewLines, int startCount, bool& overflow) {
  if (lyricLineCount >= LYRIC_RENDER_MAX || lyricLineCount - startCount >= maxNewLines) {
    overflow = true;
    return;
  }
  const int w = tft.textWidth(text);
  int left = L->lyricCx - w / 2;
  if (left < L->lyricMinLeft) left = L->lyricMinLeft;
  if (left + w > L->lyricMaxRight) left = L->lyricMaxRight - w;
  LyricRenderLine& line = lyricLines[lyricLineCount++];
  strlcpy(line.text, text, sizeof(line.text));
  line.left = (int16_t)left;
  line.top = 0;
  line.width = (int16_t)w;
  line.font = font;
  line.height = font == 2 ? 16 : 8;
  line.color = color;
}

// Word-wrap the complete string, breaking overlong words rather than
// truncating them. Returns the number of lines produced, or -1 on overflow.
static int appendWrappedLyrics(const char* text, uint8_t font, uint16_t color, int maxNewLines) {
  if (!text || !text[0]) return 0;
  tft.setTextFont(font);
  tft.setTextSize(1);
  const int startCount = lyricLineCount;
  bool overflow = false;
  char line[LYRIC_LEN] = "";
  char candidate[LYRIC_LEN + 2];
  int lineLen = 0;
  const char* p = text;

  while (*p) {
    while (*p == ' ') ++p;
    if (!*p) break;
    const char* word = p;
    while (*p && *p != ' ') ++p;
    int wordLen = (int)(p - word);

    if (lineLen > 0) {
      memcpy(candidate, line, lineLen);
      candidate[lineLen] = ' ';
      memcpy(candidate + lineLen + 1, word, wordLen);
      candidate[lineLen + 1 + wordLen] = 0;
      if (tft.textWidth(candidate) <= L->lyricMaxW) {
        lineLen = lineLen + 1 + wordLen;
        memcpy(line, candidate, lineLen);
        line[lineLen] = 0;
        continue;
      }
      storeWrappedLyricLine(line, font, color, maxNewLines, startCount, overflow);
      lineLen = 0;
      line[0] = 0;
    }

    while (wordLen > 0) {
      int take = wordLen;
      while (take > 1) {
        memcpy(candidate, word, take);
        candidate[take] = 0;
        if (tft.textWidth(candidate) <= L->lyricMaxW) break;
        --take;
      }
      if (take == wordLen) {
        memcpy(line, word, wordLen);
        lineLen = wordLen;
        line[lineLen] = 0;
        wordLen = 0;
      } else {
        memcpy(line, word, take);
        line[take] = 0;
        storeWrappedLyricLine(line, font, color, maxNewLines, startCount, overflow);
        lineLen = 0;
        line[0] = 0;
        word += take;
        wordLen -= take;
      }
    }
  }
  if (lineLen > 0) {
    storeWrappedLyricLine(line, font, color, maxNewLines, startCount, overflow);
  }
  return overflow ? -1 : lyricLineCount - startCount;
}

static void addLyricLabel() {
  tft.setTextFont(1);
  tft.setTextSize(1);
  const int w = tft.textWidth("LYRICS");
  LyricRenderLine& line = lyricLines[lyricLineCount++];
  strlcpy(line.text, "LYRICS", sizeof(line.text));
  line.left = (int16_t)(L->lyricCx - w / 2);
  line.top = (int16_t)L->lyricLabelTop;
  line.width = (int16_t)w;
  line.font = 1;
  line.height = 8;
  line.color = cDim;
}

static void buildLyricLayout(const SharedState& m) {
  lyricLineCount = 0;
  addLyricLabel();

  const char* phrase = m.lyricCur[0] ? m.lyricCur : (m.lyricNext[0] ? m.lyricNext : "Finding lyrics...");
  lyricIsPlaceholder = !m.lyricCur[0];
  const int contentStart = lyricLineCount;
  int contentCount = appendWrappedLyrics(phrase, 2, m.lyricCur[0] ? cText : cMuted, L->lyricFont2Lines);
  int lineStep = 18;
  if (contentCount < 0) {
    lyricLineCount = contentStart;
    contentCount = appendWrappedLyrics(phrase, 1, cText, L->lyricFont1Lines);
    if (contentCount < 0) contentCount = 0;
    lineStep = 10;
  }
  const int totalHeight = contentCount * lineStep;
  int top = L->lyricTop + (L->lyricHeight - totalHeight) / 2;
  for (int i = 0; i < contentCount; ++i) {
    lyricLines[contentStart + i].top = (int16_t)top;
    top += lineStep;
  }

  lyricLayoutRev = m.lyricsRev;
  lyricLayoutValid = true;
}

// ---------------------------------------------------------------------------
// Aurora backdrop (visible around the centered cover while music is playing)
// ---------------------------------------------------------------------------
// One buffer serves both layouts: each backdrop writes exactly
// auraW * auraH - ART_W * ART_H pixels (the 150x150 cover window is skipped).
// Landscape (304x177) is the larger of the two.
static constexpr size_t AURA_MAX_PIXELS = (size_t)LANDSCAPE.auraW * LANDSCAPE.auraH -
                                          (size_t)ART_W * ART_H;
static constexpr int AURA_MAX_W = 304;
static constexpr int AURA_MAX_H = 177;
static constexpr int AURA_MAX_FALLOFF = 66;
static_assert((size_t)LANDSCAPE.auraW * LANDSCAPE.auraH - (size_t)ART_W * ART_H <= AURA_MAX_PIXELS,
              "landscape backdrop exceeds buffer");
static_assert(LANDSCAPE.auraW <= AURA_MAX_W && LANDSCAPE.auraH <= AURA_MAX_H,
              "landscape backdrop exceeds tables");
static_assert(PORTRAIT.auraW <= AURA_MAX_W, "portrait aura exceeds tables");
static_assert(LANDSCAPE.auraSigma2 <= AURA_MAX_FALLOFF &&
              PORTRAIT.auraSigma0 <= AURA_MAX_FALLOFF &&
              PORTRAIT.auraSigma1 <= AURA_MAX_FALLOFF &&
              PORTRAIT.auraSigma2 <= AURA_MAX_FALLOFF,
              "aura falloff exceeds table");

static uint16_t auraFrame[AURA_MAX_PIXELS];
static uint8_t auraXFade[AURA_MAX_W];
static uint8_t auraYFade[AURA_MAX_H];
static int16_t auraCenter[3][AURA_MAX_W];
static uint8_t auraGain[3][AURA_MAX_W];
static uint8_t auraFalloff[3][AURA_MAX_FALLOFF];
static bool auraTablesReady = false;
static bool auraShown = false;
static float auraPhase = 0.0f;
static uint32_t auraLastFrameMs = 0;
static constexpr uint32_t AURORA_FRAME_MS = 30;
static uint8_t auroraR[3] = {180, 180, 180};
static uint8_t auroraG[3] = {180, 180, 180};
static uint8_t auroraB[3] = {180, 180, 180};

// Cover-art palette sampling (every fifth pixel gives a 30x30 palette source).
static constexpr int PALETTE_STEP = 5;
static constexpr int PALETTE_SIDE = ART_W / PALETTE_STEP;
static constexpr int PALETTE_SAMPLES = PALETTE_SIDE * PALETTE_SIDE;
static uint8_t paletteSamples[PALETTE_SAMPLES][3];
static uint16_t paletteSampleCount = 0;
static uint32_t paletteSampleSeq = 0;
static uint32_t paletteBuiltSeq = 0;

static bool ensureLyricLayout(const SharedState& m, bool clearOld, bool animateChange) {
  if (lyricLayoutValid && lyricLayoutRev == m.lyricsRev) return false;
  if (clearOld && lyricLayoutValid) clearLyricLayoutRects();

  const bool hasPrevious = animateChange && lyricLayoutValid && !lyricIsPlaceholder && lyricLineCount > 1;
  int oldHeight = 0;
  if (hasPrevious) {
    previousLyricLineCount = lyricLineCount;
    memcpy(previousLyricLines, lyricLines, sizeof(lyricLines));
    const LyricRenderLine& first = previousLyricLines[1];
    const LyricRenderLine& last = previousLyricLines[previousLyricLineCount - 1];
    oldHeight = last.top + last.height - first.top;
  } else {
    previousLyricLineCount = 0;
  }

  buildLyricLayout(m);
  if (L->lyricsInAurora) rasterizeLyricMasks();
  if (hasPrevious && lyricLayoutValid && !lyricIsPlaceholder && lyricLineCount > 1) {
    const LyricRenderLine& first = lyricLines[1];
    const LyricRenderLine& last = lyricLines[lyricLineCount - 1];
    const int newHeight = last.top + last.height - first.top;
    const int tallest = oldHeight > newHeight ? oldHeight : newHeight;
    lyricScrollDistance = (L->lyricHeight + tallest + 1) / 2;
    lyricMotionDurationMs = (uint32_t)(340 + (lyricScrollDistance * 26) / 10);
    lyricMotionStartMs = millis();
    lyricMotionActive = true;
  } else {
    lyricMotionActive = false;
    lyricScrollDistance = 0;
  }
  return true;
}

static uint8_t byteClamp(int v) {
  return (uint8_t)(v < 0 ? 0 : (v > 255 ? 255 : v));
}

static inline uint8_t expand5(uint16_t v) {
  return (uint8_t)((v << 3) | (v >> 2));
}

static inline uint8_t expand6(uint16_t v) {
  return (uint8_t)((v << 2) | (v >> 4));
}

static int paletteSquaredDistance(const uint8_t* sample, int r, int g, int b) {
  const int dr = (int)sample[0] - r;
  const int dg = (int)sample[1] - g;
  const int db = (int)sample[2] - b;
  return dr * dr + dg * dg + db * db;
}

static int paletteSampleQuality(const uint8_t* sample) {
  int hi = sample[0];
  int lo = sample[0];
  if (sample[1] > hi) hi = sample[1];
  if (sample[1] < lo) lo = sample[1];
  if (sample[2] > hi) hi = sample[2];
  if (sample[2] < lo) lo = sample[2];
  return hi + 2 * (hi - lo);
}

static void setNeutralAuroraPalette() {
  for (int k = 0; k < 3; ++k) {
    auroraR[k] = 180;
    auroraG[k] = 180;
    auroraB[k] = 180;
  }
}

static void resetAuroraPalette() {
  setNeutralAuroraPalette();
  paletteSampleCount = 0;
  paletteSampleSeq = 0;
  paletteBuiltSeq = 0;
}

// Find three representative cover colors and brighten them just enough to stay
// legible as thin lines on the dark player background.
static void buildAuroraPalette(uint32_t seq) {
  int center[3][3] = {{0, 0, 0}, {0, 0, 0}, {0, 0, 0}};
  int valid = 0;
  int bestIdx = -1;
  int bestScore = -1;

  for (int i = 0; i < PALETTE_SAMPLES; ++i) {
    const uint8_t* s = paletteSamples[i];
    int hi = s[0];
    int lo = s[0];
    if (s[1] > hi) hi = s[1];
    if (s[1] < lo) lo = s[1];
    if (s[2] > hi) hi = s[2];
    if (s[2] < lo) lo = s[2];
    if (hi < 16 && hi - lo < 12) continue;
    ++valid;
    const int q = paletteSampleQuality(s);
    if (q > bestScore) {
      bestScore = q;
      bestIdx = i;
    }
  }

  if (valid < 8 || bestIdx < 0) {
    setNeutralAuroraPalette();
    paletteBuiltSeq = seq;
    return;
  }

  center[0][0] = paletteSamples[bestIdx][0];
  center[0][1] = paletteSamples[bestIdx][1];
  center[0][2] = paletteSamples[bestIdx][2];

  // Farthest-point starts keep the three line colors visually distinct while
  // still favoring bright, colorful pixels over near-black cover regions.
  for (int k = 1; k < 3; ++k) {
    int farthest = -1;
    long long farthestScore = -1;
    for (int i = 0; i < PALETTE_SAMPLES; ++i) {
      const uint8_t* s = paletteSamples[i];
      int hi = s[0];
      int lo = s[0];
      if (s[1] > hi) hi = s[1];
      if (s[1] < lo) lo = s[1];
      if (s[2] > hi) hi = s[2];
      if (s[2] < lo) lo = s[2];
      if (hi < 16 && hi - lo < 12) continue;
      int nearest = 1000000;
      for (int j = 0; j < k; ++j) {
        const int d = paletteSquaredDistance(s, center[j][0], center[j][1], center[j][2]);
        if (d < nearest) nearest = d;
      }
      const long long score = (long long)nearest * (paletteSampleQuality(s) + 1);
      if (score > farthestScore) {
        farthestScore = score;
        farthest = i;
      }
    }
    if (farthest >= 0) {
      center[k][0] = paletteSamples[farthest][0];
      center[k][1] = paletteSamples[farthest][1];
      center[k][2] = paletteSamples[farthest][2];
    }
  }

  for (int iter = 0; iter < 8; ++iter) {
    int sumR[3] = {0, 0, 0};
    int sumG[3] = {0, 0, 0};
    int sumB[3] = {0, 0, 0};
    int count[3] = {0, 0, 0};
    for (int i = 0; i < PALETTE_SAMPLES; ++i) {
      const uint8_t* s = paletteSamples[i];
      int hi = s[0];
      int lo = s[0];
      if (s[1] > hi) hi = s[1];
      if (s[1] < lo) lo = s[1];
      if (s[2] > hi) hi = s[2];
      if (s[2] < lo) lo = s[2];
      if (hi < 16 && hi - lo < 12) continue;
      int nearest = 0;
      int nearestD = 1000000;
      for (int k = 0; k < 3; ++k) {
        const int d = paletteSquaredDistance(s, center[k][0], center[k][1], center[k][2]);
        if (d < nearestD) {
          nearestD = d;
          nearest = k;
        }
      }
      sumR[nearest] += s[0];
      sumG[nearest] += s[1];
      sumB[nearest] += s[2];
      ++count[nearest];
    }
    for (int k = 0; k < 3; ++k) {
      if (count[k] == 0) continue;
      center[k][0] = (sumR[k] + count[k] / 2) / count[k];
      center[k][1] = (sumG[k] + count[k] / 2) / count[k];
      center[k][2] = (sumB[k] + count[k] / 2) / count[k];
    }
  }

  for (int k = 0; k < 3; ++k) {
    int r = center[k][0];
    int g = center[k][1];
    int b = center[k][2];
    int hi = r > g ? r : g;
    if (b > hi) hi = b;
    if (hi < 225) {
      if (hi < 8) {
        r = g = b = 180;
      } else {
        const int scale = (225 * 256 + hi - 1) / hi;
        r = (r * scale + 128) >> 8;
        g = (g * scale + 128) >> 8;
        b = (b * scale + 128) >> 8;
      }
    }
    auroraR[k] = byteClamp(r);
    auroraG[k] = byteClamp(g);
    auroraB[k] = byteClamp(b);
  }
  paletteBuiltSeq = seq;
}

static void initAuroraTables() {
  const int sigma[3] = {L->auraSigma0, L->auraSigma1, L->auraSigma2};
  for (int k = 0; k < 3; ++k) {
    for (int d = 0; d < AURA_MAX_FALLOFF; ++d) {
      auraFalloff[k][d] = 0;
      if (d < sigma[k]) {
        int v = ((sigma[k] - d) * 255) / sigma[k];
        auraFalloff[k][d] = (uint8_t)((v * v) >> 8);
      }
    }
  }
  if (!L->ambientAura) {
    for (int x = 0; x < L->auraW; ++x) {
      int edge = x < L->auraW - 1 - x ? x : L->auraW - 1 - x;
      int fade = (edge * 255) / L->auraXFadePx;
      auraXFade[x] = (uint8_t)(fade > 255 ? 255 : fade);
    }
    for (int y = 0; y < L->auraH; ++y) {
      int edge = y < L->auraH - 1 - y ? y : L->auraH - 1 - y;
      int fade = (edge * 255) / L->auraYFadePx;
      auraYFade[y] = (uint8_t)(fade > 255 ? 255 : fade);
    }
  }
  auraTablesReady = true;
}

static void updateAuroraTables(float phase) {
  if (L->ambientAura) {
    // Portrait ambient aura: three broad, softly glowing colour bands that
    // drift across the full screen using the album's sampled palette.
    for (int x = 0; x < L->auraW; ++x) {
      const float fx = (float)x;
      auraCenter[0][x] = (int16_t)(70.0f + 34.0f * sinf(fx * 0.030f + phase) +
                                   14.0f * sinf(fx * 0.071f - phase * 0.8f + 0.5f));
      auraGain[0][x] = byteClamp((int)(60.0f + 26.0f * sinf(fx * 0.045f - phase * 1.1f)));

      auraCenter[1][x] = (int16_t)(168.0f + 38.0f * sinf(fx * 0.024f + phase + 2.1f) +
                                   15.0f * sinf(fx * 0.060f - phase * 0.8f + 0.7f));
      auraGain[1][x] = byteClamp((int)(54.0f + 24.0f * sinf(fx * 0.052f + phase * 0.9f + 0.7f)));

      auraCenter[2][x] = (int16_t)(250.0f + 32.0f * sinf(fx * 0.027f + phase + 4.1f) +
                                   13.0f * sinf(fx * 0.066f - phase * 0.8f + 2.2f));
      auraGain[2][x] = byteClamp((int)(50.0f + 22.0f * sinf(fx * 0.040f + phase * 0.8f + 2.2f)));
    }
    return;
  }
  for (int x = 0; x < L->auraW; ++x) {
    const float fx = (float)x;
    auraCenter[0][x] = (int16_t)((int)(96.0f + 24.0f * sinf(fx * 0.038f + phase) +
                                       9.0f * sinf(fx * 0.087f - phase * 0.8f)) - L->auraY);
    auraGain[0][x] = byteClamp((int)(120.0f + 55.0f * sinf(fx * 0.060f - phase * 1.3f)));

    auraCenter[1][x] = (int16_t)((int)(105.0f + 27.0f * sinf(fx * 0.031f + phase + 2.1f) +
                                       10.0f * sinf(fx * 0.075f - phase * 0.8f + 0.7f)) - L->auraY);
    auraGain[1][x] = byteClamp((int)(95.0f + 45.0f * sinf(fx * 0.068f + phase * 1.1f + 0.7f)));

    auraCenter[2][x] = (int16_t)((int)(86.0f + 22.0f * sinf(fx * 0.044f + phase + 4.1f) +
                                       8.0f * sinf(fx * 0.080f - phase * 0.8f + 2.2f)) - L->auraY);
    auraGain[2][x] = byteClamp((int)(80.0f + 45.0f * sinf(fx * 0.052f + phase * 0.85f + 2.2f)));
  }
}

// Soft full-screen colour wash for portrait mode, built from the same album
// palette as the landscape ribbons. Three wide bands drift slowly behind all
// foreground content; intensity stays low enough for white text to read.
static inline uint16_t ambientAuraPixel(int lx, int ly) {
  int r = 0;
  int g = 0;
  int b = 0;
  const int sigma[3] = {L->auraSigma0, L->auraSigma1, L->auraSigma2};
  for (int k = 0; k < 3; ++k) {
    int d = ly - auraCenter[k][lx];
    if (d < 0) d = -d;
    if (d < sigma[k]) {
      const int intensity = (auraFalloff[k][d] * auraGain[k][lx]) >> 8;
      r += (intensity * auroraR[k]) >> 8;
      g += (intensity * auroraG[k]) >> 8;
      b += (intensity * auroraB[k]) >> 8;
    }
  }
  r += 8;
  g += 8;
  b += 8;
  if (r > 255) r = 255;
  if (g > 255) g = 255;
  if (b > 255) b = 255;
  const uint16_t raw = (uint16_t)(((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3));
  return displayPixel(raw);
}

static inline uint16_t auroraPixel(int lx, int ly) {
  const int mask = (auraXFade[lx] * auraYFade[ly]) >> 8;
  if (mask == 0) return cBg;

  int r = 0;
  int g = 0;
  int b = 0;
  for (int k = 0; k < 3; ++k) {
    int d = ly - auraCenter[k][lx];
    if (d < 0) d = -d;
    if (d < 19 && auraFalloff[k][d]) {
      const int intensity = (auraFalloff[k][d] * auraGain[k][lx]) >> 8;
      r += (intensity * auroraR[k]) >> 8;
      g += (intensity * auroraG[k]) >> 8;
      b += (intensity * auroraB[k]) >> 8;
    }
  }

  r = (r * mask >> 8) + 8;
  g = (g * mask >> 8) + 8;
  b = (b * mask >> 8) + 8;
  if (r > 255) r = 255;
  if (g > 255) g = 255;
  if (b > 255) b = 255;
  const uint16_t raw = (uint16_t)(((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3));
  return displayPixel(raw);
}

static void drawAuroraFrame(float phase, const SharedState& m) {
  if (L->lyricsInAurora) ensureLyricLayout(m, false, true);
  int newOffsetY = 0;
  int oldOffsetY = 0;
  bool showOldLines = false;
  if (L->lyricsInAurora && lyricMotionActive) {
    const uint32_t motionElapsed = millis() - lyricMotionStartMs;
    if (motionElapsed >= lyricMotionDurationMs) {
      lyricMotionActive = false;
    } else {
      const float p = (float)motionElapsed / (float)lyricMotionDurationMs;
      const float eased = p * p * (3.0f - 2.0f * p);
      newOffsetY = -(int)((1.0f - eased) * lyricScrollDistance + 0.5f);
      oldOffsetY = (int)(eased * lyricScrollDistance + 0.5f);
      showOldLines = previousLyricLineCount > 1;
    }
  }
  if (!auraTablesReady) initAuroraTables();
  updateAuroraTables(phase);

  const int W = L->auraW;
  const int H = L->auraH;
  const int topH = L->artY - L->auraY;
  const int midH = ART_H;
  const int leftW = L->artX - L->auraX;
  const int rightStart = L->artX + ART_W - L->auraX;
  const int rightW = W - rightStart;
  const int bottomH = H - topH - midH;
  const size_t topPixels = (size_t)W * topH;
  const size_t leftPixels = (size_t)leftW * midH;
  const size_t rightPixels = (size_t)rightW * midH;

  size_t idx = 0;
  for (int ly = 0; ly < topH; ++ly) {
    for (int lx = 0; lx < W; ++lx) auraFrame[idx++] = auroraPixel(lx, ly);
  }
  for (int ly = topH; ly < topH + midH; ++ly) {
    for (int lx = 0; lx < leftW; ++lx) auraFrame[idx++] = auroraPixel(lx, ly);
  }
  for (int ly = topH; ly < topH + midH; ++ly) {
    const int screenY = L->auraY + ly;
    const LyricRenderLine* activeLine = nullptr;
    int activeDrawTop = 0;
    // Only the landscape layout paints lyrics into the moving backdrop; in
    // portrait they sit on the plain background below it.
    if (L->lyricsInAurora) {
      if (lyricLineCount > 0 && screenY >= lyricLines[0].top &&
          screenY < lyricLines[0].top + lyricLines[0].height) {
        activeLine = &lyricLines[0];
        activeDrawTop = lyricLines[0].top;
      } else if (screenY >= L->lyricTop && screenY < L->lyricTop + L->lyricHeight) {
        if (showOldLines) {
          for (int i = 1; i < previousLyricLineCount; ++i) {
            const LyricRenderLine& line = previousLyricLines[i];
            const int drawTop = line.top + oldOffsetY;
            if (screenY >= drawTop && screenY < drawTop + line.height) {
              activeLine = &line;
              activeDrawTop = drawTop;
              break;
            }
          }
        }
        if (!activeLine) {
          for (int i = 1; i < lyricLineCount; ++i) {
            const LyricRenderLine& line = lyricLines[i];
            const int drawTop = line.top + newOffsetY;
            if (screenY >= drawTop && screenY < drawTop + line.height) {
              activeLine = &line;
              activeDrawTop = drawTop;
              break;
            }
          }
        }
      }
    }
    for (int lx = rightStart; lx < W; ++lx) {
      uint16_t px = auroraPixel(lx, ly);
      if (activeLine) {
        const int screenX = L->auraX + lx;
        if (screenX >= activeLine->left && screenX < activeLine->left + activeLine->width) {
          const int bit = (screenY - activeDrawTop) * activeLine->width + (screenX - activeLine->left);
          if (bit >= 0 && bit < LYRIC_MASK_BYTES * 8 &&
              (activeLine->mask[bit >> 3] & (uint8_t)(1u << (bit & 7)))) {
            px = activeLine->color;
          }
        }
      }
      auraFrame[idx++] = px;
    }
  }
  for (int ly = topH + midH; ly < H; ++ly) {
    for (int lx = 0; lx < W; ++lx) auraFrame[idx++] = auroraPixel(lx, ly);
  }

  tft.pushImage(L->auraX, L->auraY, W, topH, auraFrame);
  tft.pushImage(L->auraX, L->auraY + topH, leftW, midH, auraFrame + topPixels);
  tft.pushImage(L->artX + ART_W, L->auraY + topH, rightW, midH,
                auraFrame + topPixels + leftPixels);
  tft.pushImage(L->auraX, L->auraY + topH + midH, W, bottomH,
                auraFrame + topPixels + leftPixels + rightPixels);
}

static void clearAurora() {
  const int topH = L->artY - L->auraY;
  const int midH = ART_H;
  const int leftW = L->artX - L->auraX;
  const int rightW = L->auraW - (L->artX + ART_W - L->auraX);
  const int bottomH = L->auraH - topH - midH;
  tft.fillRect(L->auraX, L->auraY, L->auraW, topH, cBg);
  tft.fillRect(L->auraX, L->auraY + topH, leftW, midH, cBg);
  tft.fillRect(L->artX + ART_W, L->auraY + topH, rightW, midH, cBg);
  tft.fillRect(L->auraX, L->auraY + topH + midH, L->auraW, bottomH, cBg);
}

static void updateAurora(bool onTrack, const SharedState& m, uint32_t now) {
  if (!onTrack) {
    if (auraShown) {
      // Other screens repaint the whole display.
      auraShown = false;
    }
    auraPhase = 0.0f;
    lyricMotionActive = false;
    return;
  }

  if (!m.playing) {
    const bool wasShown = auraShown;
    if (auraShown) {
      clearAurora();
      auraShown = false;
    }
    const bool layoutChanged = ensureLyricLayout(m, true, false);
    if (wasShown || layoutChanged) drawLyricLayout();
    auraPhase = 0.0f;
    lyricMotionActive = false;
    return;
  }

  if (!L->lyricsInAurora) {
    // Lyrics below the backdrop are plain text: swap them as soon as the
    // lyric window changes instead of blending them into the aurora frames.
    if (ensureLyricLayout(m, true, false)) drawLyricLayout();
  }

  if (!auraShown) {
    auraShown = true;
    auraPhase = 0.0f;
    auraLastFrameMs = now;
    drawAuroraFrame(auraPhase, m);
    return;
  }

  uint32_t elapsed = now - auraLastFrameMs;
  if (elapsed < AURORA_FRAME_MS) {
    if (!lyricLayoutValid || m.lyricsRev != lyricLayoutRev) drawAuroraFrame(auraPhase, m);
    return;
  }
  if (elapsed > 100) elapsed = 100;
  auraPhase += (float)elapsed * 0.0023f;
  if (auraPhase > 6.2831853f) auraPhase -= 6.2831853f;
  auraLastFrameMs = now;
  drawAuroraFrame(auraPhase, m);
}

static void resetProgressSync(const SharedState& m) {
  progBasePos = m.posMs;
  progBaseAt = millis();
  progPlaying = m.playing;
  progDur = m.durMs;
  progLastDrawAt = 0;
}

static uint32_t currentProgressPos() {
  uint32_t pos = progBasePos;
  if (progPlaying) pos += (uint32_t)(millis() - progBaseAt);
  if (progDur > 0 && pos > progDur) pos = progDur;
  return pos;
}

// ---------------------------------------------------------------------------
// Portrait track screen: ambient aura behind everything, larger cover, no
// lyrics. Progress, times, title, and artist are drawn with transparent
// backgrounds on top of the aura every frame while playing.
// ---------------------------------------------------------------------------
static float portraitAuraPhase = 0.0f;
static uint32_t portraitAuraLastMs = 0;
static constexpr uint32_t PORTRAIT_AURA_FRAME_MS = 32;

static void paintAmbientAuraRect(int x, int y, int w, int h) {
  if (w <= 0 || h <= 0) return;
  for (int row = 0; row < h; row += AURA_STRIP_ROWS) {
    const int rows = (h - row) < AURA_STRIP_ROWS ? (h - row) : AURA_STRIP_ROWS;
    uint16_t* dst = auraStrip;
    for (int ry = 0; ry < rows; ++ry) {
      const int ly = y + row + ry;
      for (int i = 0; i < w; ++i) *dst++ = ambientAuraPixel(x + i, ly);
    }
    tft.pushImage(x, y + row, w, rows, auraStrip);
  }
}

static void drawPortraitArtPlaceholder(bool noArt) {
  tft.fillRoundRect(L->artX, L->artY, L->artW, L->artH, 16, cPanel);
  tft.setTextDatum(MC_DATUM);
  tft.setTextFont(2);
  tft.setTextSize(1);
  tft.setTextColor(cDim, cPanel);
  tft.drawString(noArt ? "No artwork" : "Loading art...", L->artX + L->artW / 2, L->artY + L->artH / 2);
  tft.setTextDatum(TL_DATUM);
}

// Overlay masks: glyph bitmaps for the text drawn over the portrait aura.
// Aura pixels, the progress bar, and text glyphs are composited into one row
// strip and pushed in a single transfer, so the text never blinks.
static constexpr int OVERLAY_MASK_W = 212;   // matches the shared glyph sprite width
static constexpr int TIME_MASK_MAX_W = 64;
static uint8_t titleMask[(size_t)(OVERLAY_MASK_W * 16 + 7) / 8];
static uint8_t artistMask[(size_t)(OVERLAY_MASK_W * 8 + 7) / 8];
static uint8_t timeLeftMask[(size_t)(TIME_MASK_MAX_W * 8 + 7) / 8];
static uint8_t timeRightMask[(size_t)(TIME_MASK_MAX_W * 8 + 7) / 8];
static char overlayTitleText[128] = "";
static char overlayArtistText[128] = "";
static char overlayTimeLeft[16] = "";
static char overlayTimeRight[16] = "";
static int titleMaskW = 0, titleMaskLeft = 0;
static int artistMaskW = 0, artistMaskLeft = 0;
static int timeLeftW = 0, timeRightW = 0;
static int overlayFillW = 0;

static void buildGlyphMask(const char* text, uint8_t font, int maxW,
                           uint8_t* mask, size_t maskBytes, int& outW) {
  outW = 0;
  if (!text || !text[0]) return;
  if (!ensureGlyphSprite()) return;
  glyphSprite.fillSprite(TFT_BLACK);
  glyphSprite.setTextFont(font);
  glyphSprite.setTextSize(1);
  glyphSprite.setTextColor(TFT_WHITE, TFT_BLACK);
  glyphSprite.setTextDatum(TL_DATUM);
  glyphSprite.drawString(text, 0, 0);
  int w = tft.textWidth(text);
  if (w <= 0) return;
  if (w > maxW) w = maxW;
  const int h = font == 2 ? 16 : 8;
  memset(mask, 0, maskBytes);
  for (int y = 0; y < h; ++y) {
    for (int x = 0; x < w; ++x) {
      if (glyphSprite.readPixel(x, y) != 0) {
        const int bit = y * w + x;
        if ((size_t)(bit >> 3) < maskBytes) mask[bit >> 3] |= (uint8_t)(1u << (bit & 7));
      }
    }
  }
  outW = w;
}

static void updatePortraitOverlayMasks(const SharedState& m, uint32_t pos, uint32_t dur) {
  char tmp[128];
  tft.setTextSize(1);
  tft.setTextFont(2);
  if (m.title[0]) ellipsize(m.title, tmp, sizeof(tmp), L->barW);
  else strlcpy(tmp, "Untitled track", sizeof(tmp));
  if (strcmp(tmp, overlayTitleText) != 0) {
    strlcpy(overlayTitleText, tmp, sizeof(overlayTitleText));
    buildGlyphMask(tmp, 2, OVERLAY_MASK_W, titleMask, sizeof(titleMask), titleMaskW);
    titleMaskLeft = (L->w - titleMaskW) / 2;
  }

  tft.setTextFont(1);
  ellipsize(m.artist, tmp, sizeof(tmp), L->barW);
  if (strcmp(tmp, overlayArtistText) != 0) {
    strlcpy(overlayArtistText, tmp, sizeof(overlayArtistText));
    buildGlyphMask(tmp, 1, OVERLAY_MASK_W, artistMask, sizeof(artistMask), artistMaskW);
    artistMaskLeft = (L->w - artistMaskW) / 2;
  }

  char a[16], b[16];
  fmtTime(pos, a, sizeof(a));
  fmtTime(dur, b, sizeof(b));
  if (strcmp(a, overlayTimeLeft) != 0) {
    strlcpy(overlayTimeLeft, a, sizeof(overlayTimeLeft));
    buildGlyphMask(a, 1, TIME_MASK_MAX_W, timeLeftMask, sizeof(timeLeftMask), timeLeftW);
  }
  if (strcmp(b, overlayTimeRight) != 0) {
    strlcpy(overlayTimeRight, b, sizeof(overlayTimeRight));
    buildGlyphMask(b, 1, TIME_MASK_MAX_W, timeRightMask, sizeof(timeRightMask), timeRightW);
  }

  int fill = 0;
  if (dur > 0) {
    uint32_t p = pos > dur ? dur : pos;
    fill = (int)((uint64_t)p * L->barW / dur);
    if (fill > 0 && fill < L->barH) fill = L->barH;
    if (fill > L->barW) fill = L->barW;
  }
  overlayFillW = fill;
}

static inline bool maskBit(const uint8_t* mask, int bit) {
  return (mask[bit >> 3] & (uint8_t)(1u << (bit & 7))) != 0;
}

// Combine one aura pixel with the progress bar and text glyphs.
static inline uint16_t portraitOverlayPixel(int lx, int ly, uint16_t aura) {
  // Progress bar: track + filled portion, with slightly inset end rows.
  if (ly >= L->barY && ly < L->barY + L->barH) {
    const int r = ly - L->barY;
    const int inset = (r == 0 || r == L->barH - 1) ? 1 : 0;
    if (lx >= L->barX + inset && lx < L->barX + L->barW - inset) {
      const int fillEnd = L->barX + overlayFillW - (inset ? 1 : 0);
      return (overlayFillW > 0 && lx < fillEnd) ? cAccent : cBarBg;
    }
  }
  // Time labels (font 1).
  const int timeY = L->barY + L->barH + 3;
  if (ly >= timeY && ly < timeY + 8) {
    const int row = ly - timeY;
    if (timeLeftW > 0) {
      const int mx = lx - L->barX;
      if (mx >= 0 && mx < timeLeftW && maskBit(timeLeftMask, row * timeLeftW + mx)) return cMuted;
    }
    if (timeRightW > 0) {
      const int mx = lx - (L->barX + L->barW - timeRightW);
      if (mx >= 0 && mx < timeRightW && maskBit(timeRightMask, row * timeRightW + mx)) return cMuted;
    }
  }
  // Title (font 2, 16 rows, centered on titleY).
  if (titleMaskW > 0 && ly >= L->titleY - 8 && ly < L->titleY + 8) {
    const int mx = lx - titleMaskLeft;
    if (mx >= 0 && mx < titleMaskW &&
        maskBit(titleMask, (ly - (L->titleY - 8)) * titleMaskW + mx)) return cText;
  }
  // Artist (font 1, 8 rows, centered on artistY).
  if (artistMaskW > 0 && ly >= L->artistY - 4 && ly < L->artistY + 4) {
    const int mx = lx - artistMaskLeft;
    if (mx >= 0 && mx < artistMaskW &&
        maskBit(artistMask, (ly - (L->artistY - 4)) * artistMaskW + mx)) return cMuted;
  }
  return aura;
}

// Bottom region below the cover: ambient aura with progress and text baked
// into the same strip transfer.
static void paintPortraitBottomBand() {
  const int W = L->w;
  for (int y = L->artY + L->artH; y < L->h; y += AURA_STRIP_ROWS) {
    const int rows = (L->h - y) < AURA_STRIP_ROWS ? (L->h - y) : AURA_STRIP_ROWS;
    uint16_t* dst = auraStrip;
    for (int ry = 0; ry < rows; ++ry) {
      const int ly = y + ry;
      for (int lx = 0; lx < W; ++lx) {
        *dst++ = portraitOverlayPixel(lx, ly, ambientAuraPixel(lx, ly));
      }
    }
    tft.pushImage(0, y, W, rows, auraStrip);
  }
}

static void renderPortraitTrackFrame(float phase, const SharedState& m, uint32_t pos, uint32_t dur) {
  if (!auraTablesReady) initAuroraTables();
  updateAuroraTables(phase);
  updatePortraitOverlayMasks(m, pos, dur);
  const int W = L->w;
  const int ax = L->artX, ay = L->artY, aw = L->artW, ah = L->artH;
  // Aura everywhere except the cover window, so the cover stays on top.
  paintAmbientAuraRect(0, 0, W, ay);
  if (ax > 0) paintAmbientAuraRect(0, ay, ax, ah);
  if (ax + aw < W) paintAmbientAuraRect(ax + aw, ay, W - (ax + aw), ah);
  // Below the cover: aura, progress bar, and text in one push per strip.
  paintPortraitBottomBand();
}

static void updatePortraitTrack(bool onTrack, const SharedState& m, uint32_t now) {
  if (!onTrack) {
    portraitAuraLastMs = 0;
    portraitAuraPhase = 0.0f;
    return;
  }
  if (!m.playing) return;
  if (portraitAuraLastMs == 0) portraitAuraLastMs = now;
  uint32_t elapsed = now - portraitAuraLastMs;
  if (elapsed < PORTRAIT_AURA_FRAME_MS) return;
  if (elapsed > 100) elapsed = 100;
  portraitAuraLastMs = now;
  portraitAuraPhase += (float)elapsed * 0.0017f;
  if (portraitAuraPhase > 6.2831853f) portraitAuraPhase -= 6.2831853f;
  renderPortraitTrackFrame(portraitAuraPhase, m, currentProgressPos(), progDur);
}

static void drawTrackFull(const SharedState& m) {
  tft.fillScreen(cBg);
  // Keep already-received artwork rows when this is a layout-only repaint
  // (for example switching orientation mid-track) so an in-flight transfer
  // can continue and a complete cover is repainted from cache.
  const bool sameArt = artworkCache && artCacheSeq == m.artSeq && artCacheRows > 0;
  if (!sameArt) artCacheRows = 0;
  artOldSourceAvailable = false;
  artFadeActive = false;
  artToneInitialized = false;
  artToneWasMoving = false;
  artTone = 0.0f;
  artToneDrawn = 0;
  const bool completeArt = sameArt && artworkCache && artCacheRows >= ART_H;

  if (L->ambientAura) {
    // Portrait: full-screen aura, larger cover, no lyrics, overlay text.
    portraitAuraPhase = 0.0f;
    portraitAuraLastMs = 0;
    renderPortraitTrackFrame(0.0f, m, m.posMs, m.durMs);
    if (completeArt) {
      const uint8_t tone = m.playing ? 0 : 255;
      artTone = (float)tone;
      artToneDrawn = tone;
      artToneInitialized = true;
      renderArtTone(tone);
    } else {
      drawPortraitArtPlaceholder(!m.artValid);
    }
    return;
  }

  drawChrome(m);
  if (completeArt) {
    const uint8_t tone = m.playing ? 0 : 255;
    artTone = (float)tone;
    artToneDrawn = tone;
    artToneInitialized = true;
    renderArtTone(tone);
  } else {
    drawArtPlaceholder(!m.artValid);
    if (sameArt) tft.pushImage(L->artX, L->artY, ART_W, artCacheRows, artworkCache);
  }
  drawProgress(m.posMs, m.durMs);
  buildLyricLayout(m);
  if (L->lyricsInAurora) rasterizeLyricMasks();
  drawLyricLayout();
}

static void captureTrackDrawn(const SharedState& m) {
  strlcpy(drawnTitle, m.title, sizeof(drawnTitle));
  strlcpy(drawnArtist, m.artist, sizeof(drawnArtist));
  strlcpy(drawnAlbum, m.album, sizeof(drawnAlbum));
  drawnPlaying = m.playing;
  drawnArtValid = m.artValid;
}

static Screen desiredScreen(const SharedState& m) {
  if (!m.appConnected) return Screen::Idle;
  if (!m.hasTrack) return Screen::Empty;
  return Screen::Track;
}

// ---------------------------------------------------------------------------
// Touch and button input
// ---------------------------------------------------------------------------
static void rawToScreen(int rawX, int rawY, int16_t& sx, int16_t& sy) {
  float nx = (float)(rawX - TOUCH_RAW_X_MIN) / (float)(TOUCH_RAW_X_MAX - TOUCH_RAW_X_MIN);
  float ny = (float)(rawY - TOUCH_RAW_Y_MIN) / (float)(TOUCH_RAW_Y_MAX - TOUCH_RAW_Y_MIN);
  nx = constrain(nx, 0.0f, 1.0f);
  ny = constrain(ny, 0.0f, 1.0f);
#if TOUCH_SWAP_XY
  float t = nx;
  nx = ny;
  ny = t;
#endif
#if TOUCH_INVERT_X
  nx = 1.0f - nx;
#endif
#if TOUCH_INVERT_Y
  ny = 1.0f - ny;
#endif
  // Landscape (TFT rotation 1) maps the calibrated touch axes straight onto
  // screen x/y. Portrait rotates the coordinate frame with the panel: rotation
  // 0 maps to (1 - ny, nx); rotation 2 maps to (ny, 1 - nx).
  if (appliedPortrait) {
#if PORTRAIT_ROTATION == 2
    sx = (int16_t)(ny * (L->w - 1));
    sy = (int16_t)((1.0f - nx) * (L->h - 1));
#else
    sx = (int16_t)((1.0f - ny) * (L->w - 1));
    sy = (int16_t)(nx * (L->h - 1));
#endif
  } else {
    sx = (int16_t)(nx * (L->w - 1));
    sy = (int16_t)(ny * (L->h - 1));
  }
}

static void emitZone(const char* zone) {
  TouchEvent ev;
  strlcpy(ev.zone, zone, sizeof(ev.zone));
  xQueueSend(g_eventQueue, &ev, 0);
}

static const char* zoneFor(int sx, int sy) {
  if (curScreen != Screen::Track) return nullptr;
  if (sy >= L->touchRowY) {
    if (sx < L->touchPrevEnd) return "prev";
    if (sx < L->touchPlayEnd) return "playpause";
    return "next";
  }
  if (sx >= L->artX - 6 && sx < L->artX + ART_W + 6 &&
      sy >= L->artY - 8 && sy < L->artY + ART_H + 8) return "playpause";
  return nullptr;
}

static void handleTouch() {
  static bool down = false;
  static TS_Point startPoint;
  static TS_Point lastPoint;
  static uint32_t startMs = 0;

  // Poll the controller directly. Some CYD units do not produce a usable IRQ
  // edge, which left the library asleep because it gates reads on isrWake.
  ts.isrWake = true;
  bool pressed = ts.touched();
  if (pressed) {
    TS_Point p = ts.getPoint();
    if (!down) {
      down = true;
      startPoint = p;
      startMs = millis();
    }
    lastPoint = p;
  } else if (down) {
    down = false;
    uint32_t dur = millis() - startMs;
    if (dur >= 12 && dur <= 5000) {
      int16_t sx, sy;
      rawToScreen(startPoint.x, startPoint.y, sx, sy);
      int16_t ex, ey;
      rawToScreen(lastPoint.x, lastPoint.y, ex, ey);
      const int dx = (int)ex - (int)sx;
      const int dy = (int)ey - (int)sy;
      // Track skipping requires a deliberate swipe across almost the full width.
      const int fullSwipeDistance = L->w - 48;
      if (curScreen == Screen::Track && abs(dx) >= fullSwipeDistance &&
          abs(dy) * 2 <= abs(dx)) {
        emitZone(dx > 0 ? "next" : "prev");
      } else {
        const char* zone = zoneFor(sx, sy);
        if (zone) emitZone(zone);
      }
    }
  }
}

static void handleButton() {
  static bool wasDown = false;
  static uint32_t downMs = 0;
  bool down = (digitalRead(PIN_BOOT_BUTTON) == LOW);
  if (down && !wasDown) {
    wasDown = true;
    downMs = millis();
  } else if (!down && wasDown) {
    wasDown = false;
    uint32_t dur = millis() - downMs;
    if (dur >= 30 && dur <= 2000) {
      if (curScreen == Screen::Track) emitZone("playpause");
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
void uiSetup() {
  tft.init();
  // Restore the last orientation from NVS before the first paint.
  bool savedPortrait = false;
  {
    Preferences prefs;
    if (prefs.begin("cyd-ui", true)) {
      savedPortrait = prefs.getBool("portrait", false);
      prefs.end();
    }
  }
  appliedPortrait = savedPortrait;
  selectLayout(savedPortrait);
  tft.setRotation(savedPortrait ? PORTRAIT_ROTATION : 1);
  // Artwork arrives as little-endian RGB565; TFT_eSPI must swap each pixel
  // to send the high byte first over the display's SPI interface.
  tft.setSwapBytes(true);
  tft.fillScreen(TFT_BLACK);
  artworkCache = (uint16_t*)malloc((size_t)ART_W * ART_H * sizeof(uint16_t));
  previousArtworkCache = (uint16_t*)malloc((size_t)ART_W * ART_H * sizeof(uint16_t));

  cBg = displayColor(8, 8, 8);
  cPanel = displayColor(28, 28, 28);
  cText = displayColor(245, 245, 245);
  cMuted = displayColor(180, 180, 180);
  cDim = displayColor(132, 132, 132);
  cAccent = displayColor(232, 232, 232);
  cBarBg = displayColor(54, 54, 54);

  // Backlight with PWM so brightness can be controlled over the protocol.
  ledcSetup(0, 5000, 8);
  ledcAttachPin(PIN_BACKLIGHT, 0);
  ledcWrite(0, DEFAULT_BRIGHTNESS);

  pinMode(PIN_BOOT_BUTTON, INPUT_PULLUP);

  // Touch controller is on a separate VSPI bus from the TFT (the display uses
  // HSPI). Configure its pins before starting the library: SPIClass::begin()
  // ignores new pins once the bus has already been started.
  touchSpi.begin(XPT2046_CLK, XPT2046_MISO, XPT2046_MOSI, XPT2046_CS);
  ts.begin(touchSpi);
  ts.setRotation(1);  // rotation 1 in the library returns raw ADC x/y

  stateLock();
  g_state.portrait = savedPortrait ? 1 : 0;
  stateUnlock();

  drawBoot();
  curScreen = Screen::Boot;
  uiReady = true;
}

// Re-layout the UI for the requested orientation and persist it for the next
// boot. The next uiLoop pass repaints the current screen in full.
static void applyPortraitMode(bool portrait) {
  appliedPortrait = portrait;
  selectLayout(portrait);
  tft.setRotation(portrait ? PORTRAIT_ROTATION : 1);
  tft.fillScreen(cBg);
  layoutDirty = true;
  lyricLayoutValid = false;
  lyricIsPlaceholder = false;
  lyricLineCount = 0;
  previousLyricLineCount = 0;
  lyricMotionActive = false;
  auraShown = false;
  auraTablesReady = false;
  auraPhase = 0.0f;
  drawnName[0] = '\0';

  Preferences prefs;
  if (prefs.begin("cyd-ui", false)) {
    prefs.putBool("portrait", portrait);
    prefs.end();
  }
}

void uiLoop() {
  if (!uiReady) return;

  // --- snapshot shared state ---
  SharedState m;
  stateLock();
  m = g_state;
  stateUnlock();

  // --- orientation ---
  if ((m.portrait != 0) != appliedPortrait) applyPortraitMode(m.portrait != 0);

  // --- input ---
  handleTouch();
  handleButton();

  // --- backlight ---
  if (m.brightness != appliedBrightness) {
    appliedBrightness = m.brightness;
    ledcWrite(0, appliedBrightness);
  }

  // --- album art failure bookkeeping ---
  if (m.artAttempt != lastArtAttempt) {
    lastArtAttempt = m.artAttempt;
    rejectArtSeq = 0;
  }
  bool artFail = false;
  uint32_t failSeq = 0;
  stateLock();
  if (g_state.artFailed) {
    artFail = true;
    failSeq = g_state.artFailedSeq;
    g_state.artFailed = false;
  }
  stateUnlock();
  if (artFail) {
    rejectArtSeq = failSeq;
    if (curScreen == Screen::Track && failSeq == m.artSeq) {
      artCacheRows = 0;
      artFadeActive = false;
      artOldSourceAvailable = false;
      artToneInitialized = false;
      artToneWasMoving = false;
      if (L->ambientAura) drawPortraitArtPlaceholder(true);
      else drawArtPlaceholder(true);
    }
  }

  // --- screen transitions ---
  Screen want = desiredScreen(m);
  bool forceRedraw = (want != curScreen) || layoutDirty;
  if (forceRedraw) {
    curScreen = want;
    layoutDirty = false;
    switch (want) {
      case Screen::Boot:
        drawBoot();
        break;
      case Screen::Idle:
        drawWaiting(m);
        strlcpy(drawnName, m.name, sizeof(drawnName));
        break;
      case Screen::Empty:
        drawEmpty(m);
        break;
      case Screen::Track:
        // Keep the sampled aurora palette when only the layout changed.
        if (paletteBuiltSeq != m.artSeq) resetAuroraPalette();
        drawTrackFull(m);
        captureTrackDrawn(m);
        resetProgressSync(m);
        if (m.artValid && artCacheRows < ART_H) {
          // Ask the app to resend artwork if no transfer is already in flight.
          stateLock();
          g_state.artWanted = true;
          stateUnlock();
        }
        break;
      default:
        break;
    }
  } else {
    switch (curScreen) {
      case Screen::Idle:
        if (strcmp(m.name, drawnName) != 0) {
          drawWaiting(m);
          strlcpy(drawnName, m.name, sizeof(drawnName));
        }
        break;
      case Screen::Track: {
        bool metaChanged = strcmp(m.title, drawnTitle) != 0 || strcmp(m.artist, drawnArtist) != 0 ||
                           strcmp(m.album, drawnAlbum) != 0 || m.playing != drawnPlaying ||
                           m.artValid != drawnArtValid;
        bool overlayDirty = metaChanged;
        if (metaChanged) {
          const bool artPacketChanged = m.artSeq != artCacheSeq;
          bool keepOldDisplayed = false;
          if (artPacketChanged) keepOldDisplayed = prepareNewArtwork(m.artSeq);
          if (!m.artValid) {
            artCacheSeq = m.artSeq;
            artCacheRows = 0;
            artFadeActive = false;
            artOldSourceAvailable = false;
            artToneInitialized = false;
            artToneWasMoving = false;
          }
          if (L->ambientAura) {
            if (!m.artValid) drawPortraitArtPlaceholder(true);
            else if ((artPacketChanged && !keepOldDisplayed) ||
                     (!artPacketChanged && artCacheRows == 0)) drawPortraitArtPlaceholder(false);
          } else {
            drawChrome(m);
            if (!m.artValid) drawArtPlaceholder(true);
            else if ((artPacketChanged && !keepOldDisplayed) ||
                     (!artPacketChanged && artCacheRows == 0)) drawArtPlaceholder(false);
          }
          captureTrackDrawn(m);
          resetProgressSync(m);
          if (!L->ambientAura) drawProgress(currentProgressPos(), progDur);
          progLastDrawAt = millis();
        } else if (m.posMs != progBasePos || m.playing != progPlaying || m.durMs != progDur) {
          // The app sent fresh progress information; resync and redraw.
          resetProgressSync(m);
          overlayDirty = true;
          if (!L->ambientAura) drawProgress(currentProgressPos(), progDur);
          progLastDrawAt = millis();
        } else if (progPlaying && (uint32_t)(millis() - progLastDrawAt) >= 120) {
          // Portrait playback repaints the progress row with every aura frame.
          if (!L->ambientAura) drawProgress(currentProgressPos(), progDur);
          progLastDrawAt = millis();
        }
        if (overlayDirty && L->ambientAura && !m.playing) {
          // Paused portrait: repaint the aura background with the updated overlay.
          renderPortraitTrackFrame(portraitAuraPhase, m, currentProgressPos(), progDur);
        }
        break;
      }
      default:
        break;
    }
  }

  // --- draw album art rows handed over by the network task ---
  ArtChunk ch;
  while (xQueueReceive(g_artQueue, &ch, 0) == pdTRUE) {
    if (curScreen == Screen::Track && ch.seq == m.artSeq && ch.seq != rejectArtSeq) {
      const size_t count = (size_t)ART_W * ch.rows;
      if (ch.seq != paletteSampleSeq) {
        paletteSampleSeq = ch.seq;
        paletteSampleCount = 0;
        paletteBuiltSeq = 0;
        setNeutralAuroraPalette();
      }
      if (ch.seq != artCacheSeq) {
        prepareNewArtwork(ch.seq);
      }
      const bool collectPalette = paletteBuiltSeq != ch.seq;
      const size_t cacheBase = (size_t)ch.row * ART_W;
      for (size_t i = 0; i < count; ++i) {
        const int x = (int)(i % ART_W);
        const int y = (int)ch.row + (int)(i / ART_W);
        if (collectPalette && x % PALETTE_STEP == 0 && y % PALETTE_STEP == 0 &&
            paletteSampleCount < PALETTE_SAMPLES) {
          const uint16_t raw = ch.data[i];
          const int sampleIndex = (y / PALETTE_STEP) * PALETTE_SIDE + (x / PALETTE_STEP);
          paletteSamples[sampleIndex][0] = expand5((raw >> 11) & 0x1F);
          paletteSamples[sampleIndex][1] = expand6((raw >> 5) & 0x3F);
          paletteSamples[sampleIndex][2] = expand5(raw & 0x1F);
          ++paletteSampleCount;
        }
        ch.data[i] = displayPixel(ch.data[i]);
        const int radius = 10;
        int cx = x < radius ? radius - 1 : (x >= ART_W - radius ? ART_W - radius : -1);
        int cy = y < radius ? radius - 1 : (y >= ART_H - radius ? ART_H - radius : -1);
        if (cx >= 0 && cy >= 0) {
          int dx = x - cx;
          int dy = y - cy;
          if (dx * dx + dy * dy >= radius * radius) ch.data[i] = cBg;
        }
        if (artworkCache) artworkCache[cacheBase + i] = ch.data[i];
      }
      if (collectPalette && paletteSampleCount == PALETTE_SAMPLES) {
        buildAuroraPalette(ch.seq);
      }
      if (ch.row == artCacheRows && (uint32_t)ch.row + ch.rows <= ART_H) {
        artCacheRows = ch.row + ch.rows;
        // Portrait waits for the whole cover, then draws the upscaled image
        // through the fade; only the landscape layout streams rows as they land.
        if (!L->ambientAura) {
          if (!artworkCache && m.playing) {
            tft.pushImage(L->artX, L->artY + ch.row, ART_W, ch.rows, ch.data);
          } else if (!artworkCache) {
            const size_t grayCount = (size_t)ART_W * ch.rows;
            for (size_t i = 0; i < grayCount; ++i) grayArtRows[i] = grayscaleArtPixel(ch.data[i]);
            tft.pushImage(L->artX, L->artY + ch.row, ART_W, ch.rows, grayArtRows);
          }
        }
        if (artCacheRows >= ART_H) {
          const uint32_t now = millis();
          if (artworkCache) {
            startArtFade(m.playing, now);
          } else {
            artTone = m.playing ? 0.0f : 255.0f;
            artToneDrawn = (uint8_t)(artTone + 0.5f);
            artToneInitialized = true;
            artToneWasMoving = false;
            artToneLastUpdateMs = now;
            artToneLastDrawMs = now;
          }
        }
      }
    }
    free(ch.data);
  }

  // The backdrop only animates while a track is actively playing. Pausing or
  // clearing playback removes the glow and resets the animation phase.
  if (L->ambientAura) updatePortraitTrack(curScreen == Screen::Track, m, millis());
  else updateAurora(curScreen == Screen::Track, m, millis());
  updateArtTone(curScreen == Screen::Track, m.playing, millis());
  updateArtFade(curScreen == Screen::Track, m.playing, millis());
}
