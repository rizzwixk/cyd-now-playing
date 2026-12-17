// TFT_eSPI configuration for the ESP32-2432S028R "Cheap Yellow Display" (CYD)
// Based on witnessmenow/ESP32-Cheap-Yellow-Display DisplayConfig/User_Setup.h
//
// This file is force-included by platformio.ini (-DUSER_SETUP_LOADED=1 -include ...)
// so it does not have to be copied into the TFT_eSPI library folder.

#define USER_SETUP_INFO "CYD-ESP32-2432S028R"

#define ILI9341_2_DRIVER

// This panel does not respond to the ILI9341 inversion commands; the UI
// compensates for its inverted pixel response in software.

#define TFT_WIDTH  240
#define TFT_HEIGHT 320

// Display (HSPI)
#define TFT_MISO 12
#define TFT_MOSI 13
#define TFT_SCLK 14
#define TFT_CS   15
#define TFT_DC    2
#define TFT_RST  -1

// Backlight
#define TFT_BL   21
#define TFT_BACKLIGHT_ON HIGH

// Fonts
#define LOAD_GLCD
#define LOAD_FONT2
#define LOAD_FONT4
#define LOAD_FONT6
#define LOAD_FONT7
#define LOAD_FONT8
#define LOAD_GFXFF
#define SMOOTH_FONT

// SPI clock
#define SPI_FREQUENCY       55000000
#define SPI_READ_FREQUENCY  20000000
#define SPI_TOUCH_FREQUENCY  2500000

// TFT on HSPI; the touch controller is driven separately on VSPI pins.
#define USE_HSPI_PORT
