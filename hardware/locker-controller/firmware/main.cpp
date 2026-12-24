/**
 * PrintFlow Locker Controller — Safe Stub Firmware (M0 Foundation)
 *
 * SAFETY NOTICE:
 * - This firmware does NOT configure any GPIO outputs and does NOT energize
 *   any locks, solenoids, or relays.
 * - It exists solely to establish a clean ESP32 PlatformIO build baseline,
 *   validate the protocol structs, and emit periodic stub health heartbeats
 *   over Serial for future Windows agent integration testing.
 */

#include <Arduino.h>

#include "config.h"
#include "protocol.h"

static_assert(
    PRINTFLOW_STUB_MODE == 1,
    "M0 firmware is restricted to stub mode. Do not deploy unverified hardware actuation."
);
static_assert(
    PRINTFLOW_ENABLE_ACTUATORS == 0,
    "Actuators must remain disabled (0) in M0 stub firmware."
);

namespace {

using printflow::config::FIRMWARE_VERSION;
using printflow::config::HEARTBEAT_INTERVAL_MS;
using printflow::config::MAX_COMPARTMENTS;
using printflow::config::PROTOCOL_VERSION;
using printflow::config::UART_BAUD_AGENT;
using printflow::protocol::ErrorCode;
using printflow::protocol::HealthHeartbeat;
using printflow::protocol::MessageType;

uint32_t g_last_heartbeat_ms = 0;
uint32_t g_sequence = 0;

/**
 * Emit a stub health heartbeat as single-line JSON over the agent serial link.
 * Real framing + HMAC-SHA256 authentication will replace this in M1+.
 */
void emitStubHeartbeat() {
    HealthHeartbeat hb{};
    hb.uptime_ms = millis();
    hb.free_heap_bytes = ESP.getFreeHeap();
    hb.compartment_count = MAX_COMPARTMENTS;
    hb.lock_fault_mask = 0;
    hb.door_open_mask = 0;
    hb.sensor_fault_mask = 0;
    hb.tamper_active = 0;
    hb.temperature_c_x10 = -32768;  // N/A in M0 stub
    hb.stub_mode = PRINTFLOW_STUB_MODE;
    hb.last_error = ErrorCode::NONE;

    Serial.print("{\"type\":\"HEALTH_HEARTBEAT\"");
    Serial.print(",\"seq\":");
    Serial.print(g_sequence++);
    Serial.print(",\"proto\":");
    Serial.print(PROTOCOL_VERSION);
    Serial.print(",\"fw\":\"");
    Serial.print(FIRMWARE_VERSION);
    Serial.print("\",\"uptime_ms\":");
    Serial.print(hb.uptime_ms);
    Serial.print(",\"free_heap\":");
    Serial.print(hb.free_heap_bytes);
    Serial.print(",\"compartments\":");
    Serial.print(hb.compartment_count);
    Serial.print(",\"stub_mode\":");
    Serial.print(hb.stub_mode);
    Serial.print(",\"actuators_enabled\":false");
    Serial.println("}");
}

/**
 * Placeholder command dispatcher for planned protocol messages.
 * In M0 stub mode, no command is ever allowed to drive hardware.
 */
void dispatchStubCommand(MessageType msg_type) {
    switch (msg_type) {
        case MessageType::LOCK_UNLOCK_CMD:
        case MessageType::EMERGENCY_UNLOCK_CMD:
            // Stub response: explicitly refuse actuation.
            Serial.println(
                "{\"type\":\"NACK\",\"error\":\"ACTUATOR_DISABLED\","
                "\"detail\":\"M0 stub mode: no locks energized\"}"
            );
            break;
        case MessageType::HEALTH_HEARTBEAT:
            emitStubHeartbeat();
            break;
        default:
            Serial.println(
                "{\"type\":\"NACK\",\"error\":\"UNKNOWN_COMMAND\","
                "\"detail\":\"Unimplemented in M0 stub\"}"
            );
            break;
    }
}

}  // namespace

void setup() {
    // Initialize ONLY the USB/UART console for diagnostics.
    // NO lock, relay, solenoid, or sensor GPIOs are touched in M0.
    Serial.begin(UART_BAUD_AGENT);
    delay(200);

    Serial.println();
    Serial.println("========================================");
    Serial.println("PrintFlow Locker Controller (M0 STUB)");
    Serial.print("Firmware : ");
    Serial.println(FIRMWARE_VERSION);
    Serial.print("Protocol : v");
    Serial.println(PROTOCOL_VERSION);
    Serial.print("Compartm.: ");
    Serial.println(MAX_COMPARTMENTS);
    Serial.println("Actuators: DISABLED (safe stub mode)");
    Serial.println("========================================");

    g_last_heartbeat_ms = millis();
    emitStubHeartbeat();
}

void loop() {
    const uint32_t now = millis();

    // Periodic stub heartbeat (safe: Serial output only).
    if (static_cast<uint32_t>(now - g_last_heartbeat_ms) >= HEARTBEAT_INTERVAL_MS) {
        g_last_heartbeat_ms = now;
        emitStubHeartbeat();
    }

    // Minimal placeholder serial check: drain bytes and emit stub NACK for
    // future protocol framing integration. Never drives any GPIO.
    if (Serial.available() > 0) {
        while (Serial.available() > 0) {
            (void)Serial.read();
        }
        dispatchStubCommand(MessageType::INVALID);
    }

    delay(10);
}
