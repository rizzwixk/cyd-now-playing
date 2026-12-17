#pragma once

#include <stdint.h>
#include <stddef.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <freertos/queue.h>

#define TITLE_LEN  160
#define ARTIST_LEN 128
#define ALBUM_LEN  128
#define LYRIC_LEN  192
#define ZONE_LEN   16

// Shared between the network task (writer) and the UI task (reader).
// Always access under stateLock()/stateUnlock().
struct SharedState {
  // Connectivity / app state (written by net task)
  bool appConnected = false;
  char id[24] = "";
  char name[40] = "";

  // Now playing
  bool hasTrack = false;
  char title[TITLE_LEN] = "";
  char artist[ARTIST_LEN] = "";
  char album[ALBUM_LEN] = "";
  bool playing = false;
  uint32_t posMs = 0;
  uint32_t durMs = 0;
  uint32_t artSeq = 0;
  bool artValid = false;

  // Lyrics window (previous, current, next), supplied by the desktop app.
  char lyricPrev[LYRIC_LEN] = "";
  char lyricCur[LYRIC_LEN] = "";
  char lyricNext[LYRIC_LEN] = "";
  uint32_t lyricsRev = 0;

  // UI -> net requests / notifications
  bool artWanted = false;   // UI asks the app to resend art for artSeq
  bool artFailed = false;   // net tells the UI the last art transfer failed
  uint32_t artFailedSeq = 0;
  uint32_t artAttempt = 0;  // bumped by net each time an art transfer starts
  uint8_t brightness = 150;
  uint8_t portrait = 0;     // 0 = landscape (320x240), 1 = portrait (240x320)
};

extern SharedState g_state;
extern SemaphoreHandle_t g_mutex;

static inline void stateLock()   { xSemaphoreTake(g_mutex, portMAX_DELAY); }
static inline void stateUnlock() { xSemaphoreGive(g_mutex); }

// UI -> net: touch / button events
struct TouchEvent {
  char zone[ZONE_LEN];
};
extern QueueHandle_t g_eventQueue;

// net -> UI: decoded album art rows (data is malloc'd, receiver frees it)
struct ArtChunk {
  uint32_t seq;
  uint16_t row;
  uint16_t rows;
  uint16_t* data;
};
extern QueueHandle_t g_artQueue;
