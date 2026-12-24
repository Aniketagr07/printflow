#pragma once

/**
 * PrintFlow Locker Controller — Configuration Constants (M0 Foundation)
 *
 * WARNING: ALL PIN ASSIGNMENTS, TIMINGS, AND SECURITY CONSTANTS BELOW ARE
 * UNVERIFIED PLACEHOLDERS.
 *
 * - GPIO values are intentionally set to -1 (unassigned) so that no real
 *   ESP32 pin can be driven accidentally during M0 bring-up.
 * - Do NOT substitute real GPIOs or secrets directly into source control.
 *   Provision real device keys and calibrated hardware maps during M1/M2
 *   bench commissioning.
 */

#include <stdint.h>

// ---------------------------------------------------------------------------
// Safety & Build-Mode Guards
// ---------------------------------------------------------------------------
#ifndef PRINTFLOW_STUB_MODE
#define PRINTFLOW_STUB_MODE 1
#endif

#ifndef PRINTFLOW_ENABLE_ACTUATORS
#define PRINTFLOW_ENABLE_ACTUATORS 0
#endif

#if (PRINTFLOW_STUB_MODE == 1) && (PRINTFLOW_ENABLE_ACTUATORS != 0)
#error "Unsafe configuration: PRINTFLOW_ENABLE_ACTUATORS must be 0 when PRINTFLOW_STUB_MODE is 1."
#endif

// ---------------------------------------------------------------------------
// Versioning & Capacity
// ---------------------------------------------------------------------------
namespace printflow::config {

constexpr uint8_t PROTOCOL_VERSION = 1;  // Must match protocol.h framing
constexpr const char* FIRMWARE_VERSION = "0.1.0-m0-stub";
constexpr const char* DEVICE_ROLE = "locker-controller";

constexpr uint8_t MAX_COMPARTMENTS = 4;  // UNVERIFIED PLACEHOLDER
constexpr uint8_t COMPARTMENT_ID_ALL = 0xFF;

// ---------------------------------------------------------------------------
// Pin Assignment Placeholders (UNVERIFIED — DO NOT ENERGIZE HARDWARE)
// All pins default to -1 (disabled/unassigned).
// ---------------------------------------------------------------------------
constexpr int PIN_LOCK_RELAY[MAX_COMPARTMENTS] = {
    -1,  // Compartment 0 lock driver output (UNVERIFIED PLACEHOLDER)
    -1,  // Compartment 1 lock driver output (UNVERIFIED PLACEHOLDER)
    -1,  // Compartment 2 lock driver output (UNVERIFIED PLACEHOLDER)
    -1,  // Compartment 3 lock driver output (UNVERIFIED PLACEHOLDER)
};

constexpr int PIN_DOOR_SENSOR[MAX_COMPARTMENTS] = {
    -1,  // Compartment 0 reed/microswitch input (UNVERIFIED PLACEHOLDER)
    -1,  // Compartment 1 reed/microswitch input (UNVERIFIED PLACEHOLDER)
    -1,  // Compartment 2 reed/microswitch input (UNVERIFIED PLACEHOLDER)
    -1,  // Compartment 3 reed/microswitch input (UNVERIFIED PLACEHOLDER)
};

constexpr int PIN_QR_UART_RX = -1;       // UNVERIFIED PLACEHOLDER
constexpr int PIN_QR_UART_TX = -1;       // UNVERIFIED PLACEHOLDER
constexpr int PIN_STATUS_LED = -1;       // UNVERIFIED PLACEHOLDER
constexpr int PIN_TAMPER_SWITCH = -1;    // UNVERIFIED PLACEHOLDER (enclosure tamper)
constexpr int PIN_EMERGENCY_INPUT = -1;  // UNVERIFIED PLACEHOLDER (physical override sense)

// ---------------------------------------------------------------------------
// Serial / Transport Configuration (UNVERIFIED PLACEHOLDERS)
// ---------------------------------------------------------------------------
constexpr uint32_t UART_BAUD_AGENT = 115200;       // Local link to Windows PrintFlow agent
constexpr uint32_t UART_BAUD_QR_SCANNER = 9600;    // Common default for UART QR modules

// ---------------------------------------------------------------------------
// Timeouts & Intervals (milliseconds — UNVERIFIED PLACEHOLDERS)
// ---------------------------------------------------------------------------
constexpr uint32_t LOCK_PULSE_DEFAULT_MS = 500;    // Typical solenoid unlock pulse (verify datasheet!)
constexpr uint32_t LOCK_PULSE_MAX_MS = 3000;       // Hard thermal ceiling to prevent coil burnout
constexpr uint32_t LOCK_COOLDOWN_MS = 5000;        // Minimum duty-cycle rest between pulses
constexpr uint32_t DOOR_DEBOUNCE_MS = 50;          // Contact debounce window
constexpr uint32_t DOOR_OPEN_ALERT_MS = 30000;     // Alert if compartment left open > 30 s
constexpr uint32_t QR_DEBOUNCE_MS = 1500;          // Suppress duplicate reads of same QR code
constexpr uint32_t HEARTBEAT_INTERVAL_MS = 5000;   // Periodic health report interval
constexpr uint32_t COMMAND_TIMEOUT_MS = 2000;      // Max time to complete/ack a command
constexpr uint32_t WATCHDOG_TIMEOUT_MS = 15000;    // Hardware WDT timeout (M1+ enablement)

// ---------------------------------------------------------------------------
// Security Constant Placeholders (UNVERIFIED — NO REAL SECRETS HERE)
// ---------------------------------------------------------------------------
constexpr size_t HMAC_KEY_LENGTH_BYTES = 32;       // HMAC-SHA256 shared key length
constexpr size_t NONCE_LENGTH_BYTES = 16;          // Per-message random/monotonic nonce
constexpr size_t MAX_FRAME_SIZE_BYTES = 512;       // Reject oversized frames immediately
constexpr size_t MAX_QR_PAYLOAD_BYTES = 128;       // Bounded QR token buffer
constexpr uint32_t MAX_CLOCK_SKEW_MS = 30000;      // Replay protection timestamp tolerance
constexpr uint8_t MAX_AUTH_FAILURES = 5;           // Failed auth attempts before lockout
constexpr uint32_t AUTH_LOCKOUT_MS = 60000;        // Temporary lockout duration after threshold

}  // namespace printflow::config
