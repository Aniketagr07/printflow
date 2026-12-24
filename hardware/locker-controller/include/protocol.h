#pragma once

/**
 * PrintFlow Locker Controller — Local Protocol Contract (M0 Foundation)
 *
 * Defines the planned message types, state enums, and payload structs for
 * authenticated local communication between the Windows PrintFlow agent and
 * the ESP32 locker controller.
 *
 * NOTE:
 * - This is a contract specification for M0. Serialization framing (e.g.,
 *   length-prefixed binary with COBS, or canonical JSON over serial/TLS)
 *   will be finalized and cross-tested against the Python agent in M1.
 * - Multi-byte fields in any future binary wire format MUST use explicit
 *   little-endian encoding and explicit bounds checking.
 */

#include <stddef.h>
#include <stdint.h>

#include "config.h"

namespace printflow::protocol {

// Magic bytes identifying a PrintFlow locker frame ("PF").
constexpr uint8_t FRAME_MAGIC_0 = 0x50;
constexpr uint8_t FRAME_MAGIC_1 = 0x46;

// ---------------------------------------------------------------------------
// Message Types
// ---------------------------------------------------------------------------
enum class MessageType : uint8_t {
    INVALID = 0x00,

    // Lock control (Agent -> Controller, Controller -> Agent)
    LOCK_UNLOCK_CMD = 0x10,
    LOCK_STATUS_RESP = 0x11,

    // Sensor events (Controller -> Agent)
    DOOR_STATE_EVENT = 0x20,
    QR_SCAN_EVENT = 0x21,

    // Diagnostics & liveness (Controller -> Agent)
    HEALTH_HEARTBEAT = 0x30,

    // Emergency procedures (Agent -> Controller, Controller -> Agent)
    EMERGENCY_UNLOCK_CMD = 0x40,
    EMERGENCY_UNLOCK_ACK = 0x41,

    // Generic protocol acknowledgments
    ACK = 0xF0,
    NACK = 0xF1,
};

// ---------------------------------------------------------------------------
// Error & Status Enumerations
// ---------------------------------------------------------------------------
enum class ErrorCode : uint8_t {
    NONE = 0x00,
    INVALID_FRAME = 0x01,
    UNSUPPORTED_VERSION = 0x02,
    AUTH_FAILED = 0x03,
    REPLAY_DETECTED = 0x04,
    LOCKED_OUT = 0x05,
    INVALID_COMPARTMENT = 0x06,
    ACTUATOR_DISABLED = 0x07,  // Expected response in M0 stub mode
    COOLDOWN_ACTIVE = 0x08,
    BUSY = 0x09,
    TIMEOUT = 0x0A,
    HARDWARE_FAULT = 0x0B,
    UNKNOWN_COMMAND = 0x0C,
};

enum class LockState : uint8_t {
    UNKNOWN = 0,
    LOCKED = 1,
    UNLOCKED = 2,
    JAMMED = 3,
    FAULT = 4,
};

enum class DoorState : uint8_t {
    UNKNOWN = 0,
    CLOSED = 1,
    OPEN = 2,
    FORCED_OPEN = 3,    // Door opened without a valid prior unlock command
    SENSOR_FAULT = 4,   // Disconnected or implausible sensor reading
};

enum class EmergencyReason : uint8_t {
    OPERATOR_OVERRIDE = 1,
    POWER_FAULT = 2,
    FIRE_SAFETY_RELEASE = 3,
    STUCK_DOOR_ASSIST = 4,
    MAINTENANCE = 5,
};

// ---------------------------------------------------------------------------
// Framing & Authentication Metadata (Planned Wire Format)
// ---------------------------------------------------------------------------
struct FrameHeader {
    uint8_t magic[2];        // FRAME_MAGIC_0, FRAME_MAGIC_1
    uint8_t version;         // printflow::config::PROTOCOL_VERSION
    MessageType type;        // Payload message type
    uint8_t flags;           // Reserved (bit 0: auth trailer present, bit 1: ack required)
    uint32_t sequence;       // Monotonic frame sequence number
    uint16_t payload_len;    // Length of payload bytes following header
};

struct AuthTrailer {
    uint64_t timestamp_ms;                                      // Sender monotonic/UTC timestamp
    uint8_t nonce[config::NONCE_LENGTH_BYTES];                  // Unique nonce per message
    uint8_t hmac_sha256[config::HMAC_KEY_LENGTH_BYTES];         // Tag over header + payload + ts + nonce
};

// ---------------------------------------------------------------------------
// Message Payloads
// ---------------------------------------------------------------------------

// Agent -> Controller: request a pulse-limited unlock for one compartment.
struct LockUnlockCmd {
    uint32_t request_id;
    uint8_t compartment_id;
    uint16_t pulse_duration_ms;  // Clamped server/device-side to LOCK_PULSE_MAX_MS
    uint8_t order_id_hash[16];   // Truncated reference hash for audit logging
};

// Controller -> Agent: response to LOCK_UNLOCK_CMD or status query.
struct LockStatusResp {
    uint32_t request_id;
    uint8_t compartment_id;
    LockState lock_state;
    DoorState door_state;
    ErrorCode error_code;
};

// Controller -> Agent: asynchronous door-state transition event.
struct DoorStateEvent {
    uint8_t compartment_id;
    DoorState current_state;
    DoorState previous_state;
    uint32_t open_duration_ms;  // Non-zero when reporting open-too-long or close duration
    uint64_t timestamp_ms;
};

// Controller -> Agent: QR code scanned by compartment/kiosk reader.
struct QrScanEvent {
    uint8_t compartment_id;  // 0xFF if scanner is shared across compartments
    uint8_t scanner_id;
    uint16_t payload_len;
    uint8_t payload[config::MAX_QR_PAYLOAD_BYTES];
    uint64_t timestamp_ms;
};

// Controller -> Agent: periodic device liveness and health snapshot.
struct HealthHeartbeat {
    uint32_t uptime_ms;
    uint32_t free_heap_bytes;
    uint8_t compartment_count;
    uint8_t lock_fault_mask;     // Bit i = compartment i lock fault
    uint8_t door_open_mask;      // Bit i = compartment i door currently open
    uint8_t sensor_fault_mask;   // Bit i = compartment i sensor fault
    uint8_t tamper_active;       // 1 if enclosure tamper switch triggered
    int16_t temperature_c_x10;   // Optional board/enclosure temp (e.g., 254 = 25.4 C; -32768 = N/A)
    uint8_t stub_mode;           // 1 when running M0 safe stub firmware
    ErrorCode last_error;
};

// Agent -> Controller: emergency unlock command requiring elevated authorization.
struct EmergencyUnlockCmd {
    uint32_t request_id;
    uint8_t compartment_id;          // Single compartment or config::COMPARTMENT_ID_ALL
    EmergencyReason reason;
    uint8_t operator_token_hash[32]; // Hash of authorizing operator credential for audit trail
};

// Controller -> Agent: result of emergency unlock request.
struct EmergencyUnlockAck {
    uint32_t request_id;
    uint8_t compartment_id;
    uint8_t executed;      // 1 if hardware release executed, 0 otherwise (always 0 in stub mode)
    LockState lock_state;
    ErrorCode error_code;
};

}  // namespace printflow::protocol
