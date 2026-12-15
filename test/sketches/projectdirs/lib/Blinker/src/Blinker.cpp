#include <Arduino.h>
#include "Blinker.h"
void blinkOnce(int pin) {
    digitalWrite(pin, HIGH);
    delay(10);
    digitalWrite(pin, LOW);
}
