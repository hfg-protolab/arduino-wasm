// PlatformIO project layout: a header from include/ and two private libraries from lib/.
#include <Arduino.h>
#include "config.h"
#include <Blinker.h>
#include <Pulse.h>

void setup() {
    pinMode(LED_PIN, OUTPUT);
    Wire.begin();
}

void loop() {
    blinkOnce(LED_PIN);
    delay(pulseWidth(BLINK_MS));
}
