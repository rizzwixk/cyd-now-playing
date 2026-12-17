#include <Arduino.h>
#include "config.h"
#include "state.h"

#include "net.h"
#include "ui.h"

SharedState g_state;
SemaphoreHandle_t g_mutex = nullptr;
QueueHandle_t g_eventQueue = nullptr;
QueueHandle_t g_artQueue = nullptr;

static void netTask(void*) {
  netSetup();
  for (;;) {
    netLoop();
    vTaskDelay(pdMS_TO_TICKS(2));
  }
}

static void uiTask(void*) {
  uiSetup();
  for (;;) {
    uiLoop();
    vTaskDelay(pdMS_TO_TICKS(10));
  }
}

void setup() {
  delay(150);

  g_mutex = xSemaphoreCreateMutex();
  g_eventQueue = xQueueCreate(8, sizeof(TouchEvent));
  g_artQueue = xQueueCreate(4, sizeof(ArtChunk));

  // USB serial transport and UI run independently on their pinned cores.
  xTaskCreatePinnedToCore(netTask, "net", 16384, nullptr, 1, nullptr, 0);
  xTaskCreatePinnedToCore(uiTask, "ui", 8192, nullptr, 2, nullptr, 1);
}

void loop() {
  // All work happens in the two pinned tasks above.
  delay(1000);
}
