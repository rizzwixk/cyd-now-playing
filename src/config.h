#pragma once

#include <Arduino.h>

// ---------------------------------------------------------------------------
// Device / protocol configuration
// ---------------------------------------------------------------------------
#define FW_VERSION        5

// Protocol v2: COBS-encoded binary packets terminated by 0x00.
#define SERIAL_BAUD       921600
#define SERIAL_RX_BUFFER  4096
#define PROTOCOL_VERSION  2
#define PROTO_MAGIC_0     0x43
#define PROTO_MAGIC_1     0x59
#define PROTO_HEADER_SIZE 14
#define PROTO_CRC_SIZE    4
#define PROTO_MAX_PAYLOAD 1500
#define PROTO_MAX_PACKET  (PROTO_HEADER_SIZE + PROTO_MAX_PAYLOAD + PROTO_CRC_SIZE) // 1518

// Album art is always 150x150 RGB565, little-endian, 300 bytes per row.
#define ART_W 150
#define ART_H 150
#define ART_ROW_BYTES (ART_W * 2)
#define ART_EXPECTED_BYTES (ART_W * ART_H * 2)   // 45000
#define ART_CHUNK_ROWS 5                         // 1500-byte row-aligned binary frames
#define ART_CHUNK_MAX_BYTES (ART_CHUNK_ROWS * ART_ROW_BYTES) // 1500
#define ART_MAX_CHUNKS 30

// ---------------------------------------------------------------------------
// CYD hardware pins
// ---------------------------------------------------------------------------
#define PIN_BACKLIGHT 21
#define PIN_BOOT_BUTTON 0
#define DEFAULT_BRIGHTNESS 150

// Touch controller (XPT2046) - separate pins from the display
#define XPT2046_IRQ  36
#define XPT2046_MOSI 32
#define XPT2046_MISO 39
#define XPT2046_CLK  25
#define XPT2046_CS   33

// ---------------------------------------------------------------------------
// Screen layout (landscape, 320x240). Portrait geometry lives in ui.cpp.
// ---------------------------------------------------------------------------
#define SCREEN_W 320
#define SCREEN_H 240
#define ART_X    10
#define ART_Y    20
#define BAR_X    14
#define BAR_Y    186
#define BAR_W    292
#define BAR_H    5

// Portrait uses TFT rotation 0 (or 2). Change PORTRAIT_ROTATION to 2 if the
// portrait screen appears upside down on your unit; touch input follows.
#ifndef PORTRAIT_ROTATION
#define PORTRAIT_ROTATION 0
#endif

// ---------------------------------------------------------------------------
// Touch calibration.
// Raw XPT2046 values are logged on serial for every tap. If taps land in the
// wrong place, flip TOUCH_SWAP_XY / TOUCH_INVERT_* and/or adjust the raw ranges.
// The BOOT button (GPIO0) always emits a play/pause event as a fallback.
// ---------------------------------------------------------------------------
#define TOUCH_SWAP_XY  0
#define TOUCH_INVERT_X 0
#define TOUCH_INVERT_Y 0
#define TOUCH_RAW_X_MIN 200
#define TOUCH_RAW_X_MAX 3700
#define TOUCH_RAW_Y_MIN 240
#define TOUCH_RAW_Y_MAX 3800
