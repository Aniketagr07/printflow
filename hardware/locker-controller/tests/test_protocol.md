# Hardware-in-the-Loop & Bench Verification Test Plan (M0 -> M3)

This document defines the planned verification suite for the PrintFlow ESP32
locker controller before any deployment into a real self-service print kiosk.

> **Safety Gate:** No solenoid, maglock, or relay may be energized until
> prerequisites and dummy-load tests (**T-01** through **T-04a**) pass on a
> current-limited bench power supply.

## 1. Prerequisites & Bench Safety Equipment

- Current-limited DC bench power supply (matched to lock coil voltage, e.g. 12 V DC, current limit set slightly above rated coil draw).
- Inline fuse / polyfuse matching rated load + wire gauge.
- Dummy loads / indicator LEDs + series resistors for initial lock-channel testing.
- Logic analyzer or oscilloscope to verify pulse duration and flyback clamping.
- Multimeter for continuity, polarity, ground isolation, and rail ripple checks.
- Physical reed switches / microswitches representing each compartment door.
- USB-UART QR scanner module configured for `UART_BAUD_QR_SCANNER`.
- Windows host running the PrintFlow agent test harness (M1+).

---

## 2. Planned Test Matrix

### T-01: Stub Firmware Build & Boot Verification
- **Stage:** M0
- **Precondition:** ESP32 dev board connected via USB only (no external loads or lock wiring).
- **Steps:**
  1. Run `pio run -e esp32dev` in `hardware/locker-controller/`.
  2. Flash firmware and open serial monitor at `115200` baud.
  3. Confirm boot banner reports `STUB MODE` and `Actuators: DISABLED`.
  4. Observe serial output for 30 seconds.
- **Expected Result:** Clean compile with zero warnings/errors; periodic `HEALTH_HEARTBEAT` emitted every `HEARTBEAT_INTERVAL_MS` with `stub_mode: 1` and `actuators_enabled: false`. No GPIO pin toggles.

### T-02: Framing, Versioning & Malformed Packet Handling
- **Stage:** M1
- **Precondition:** Framed protocol parser enabled in bench firmware.
- **Steps:**
  1. Send frame with invalid magic bytes.
  2. Send frame with unsupported `version` (e.g., `version = 99`).
  3. Send truncated frame and oversized frame (`> MAX_FRAME_SIZE_BYTES`).
  4. Send valid frame with unknown `MessageType`.
- **Expected Result:** Controller rejects every invalid frame without crashing or leaking memory, returning appropriate `ErrorCode` (`INVALID_FRAME`, `UNSUPPORTED_VERSION`, `UNKNOWN_COMMAND`).

### T-03: Authentication, Replay Protection & Lockout
- **Stage:** M1
- **Precondition:** Test HMAC key provisioned to both test harness and bench ESP32 (never committed to git).
- **Steps:**
  1. Send `LOCK_UNLOCK_CMD` with invalid HMAC signature.
  2. Capture a valid signed command and replay it identically.
  3. Send a valid signed command with timestamp skewed beyond `MAX_CLOCK_SKEW_MS`.
  4. Send `MAX_AUTH_FAILURES` consecutive invalid commands.
- **Expected Result:** Controller returns `AUTH_FAILED` / `REPLAY_DETECTED`, refuses actuation, and enters temporary lockout (`LOCKED_OUT`) for `AUTH_LOCKOUT_MS`.

### T-04: Lock Control Pulse Timing & Thermal Duty-Cycle Limits
- **Stage:** M2 (T-04a: LED/dummy load; T-04b: actual solenoid/maglock)
- **Precondition:** Verified driver stage with flyback diode (or TVS) across inductive load.
- **Steps:**
  1. Command unlock with `pulse_duration_ms = 500`. Measure pulse width on scope.
  2. Command unlock with `pulse_duration_ms = 30000` (exceeding `LOCK_PULSE_MAX_MS`).
  3. Issue two back-to-back unlock commands inside `LOCK_COOLDOWN_MS`.
  4. Verify inductive flyback clamp spike on oscilloscope at turn-off.
- **Expected Result:** Pulse matches requested duration within ±5%; excessive requests are clamped to `LOCK_PULSE_MAX_MS`; rapid repeat returns `COOLDOWN_ACTIVE`; voltage spike safely clamped with no ESP32 brownout or reset.

### T-05: Door State Sensor Debounce, Open-Too-Long & Forced-Open Detection
- **Stage:** M2
- **Precondition:** Door reed/microswitch wired to test compartment input.
- **Steps:**
  1. Toggle switch rapidly (< `DOOR_DEBOUNCE_MS`) to simulate bounce.
  2. Unlock normally, open door, hold open past `DOOR_OPEN_ALERT_MS`, then close.
  3. Open door switch *without* issuing a prior `LOCK_UNLOCK_CMD`.
  4. Disconnect sensor wire to simulate open-circuit fault.
- **Expected Result:** Bounce glitches suppressed; open-too-long event fires promptly; unauthorized opening reports `DoorState::FORCED_OPEN`; disconnected sensor reports `SENSOR_FAULT` or fault mask bit.

### T-06: QR Scanner UART Capture & Debounce
- **Stage:** M2
- **Precondition:** QR scanner module connected to assigned UART pins.
- **Steps:**
  1. Scan a valid PrintFlow test QR token once.
  2. Hold the same QR code in front of the scanner for 3 seconds.
  3. Scan an oversized/garbage payload exceeding `MAX_QR_PAYLOAD_BYTES`.
- **Expected Result:** Single `QR_SCAN_EVENT` emitted on initial read; duplicate reads suppressed within `QR_DEBOUNCE_MS`; oversized payloads safely truncated or rejected without buffer overflow.

### T-07: Health Heartbeat & Watchdog Recovery
- **Stage:** M2
- **Precondition:** Hardware watchdog timer enabled.
- **Steps:**
  1. Monitor heartbeats under normal idle load and active unlock/scan cycles.
  2. Induce a simulated firmware hang (test build only).
  3. Verify ESP32 resets cleanly and locks remain in safe default state on reboot.
- **Expected Result:** Stable `free_heap_bytes` (no leaks); watchdog resets MCU within `WATCHDOG_TIMEOUT_MS`; no unintended unlock pulse during reset or boot-up.

### T-08: Emergency Unlock Procedure & Audit Logging
- **Stage:** M3
- **Precondition:** Full enclosure prototype with authorized emergency token.
- **Steps:**
  1. Issue `EMERGENCY_UNLOCK_CMD` with invalid operator credential hash.
  2. Issue valid `EMERGENCY_UNLOCK_CMD` for a single compartment.
  3. Issue valid `EMERGENCY_UNLOCK_CMD` with `COMPARTMENT_ID_ALL`.
  4. Test physical mechanical key override while controller is powered and unpowered.
- **Expected Result:** Invalid requests rejected; valid requests execute and return `EMERGENCY_UNLOCK_ACK` with audit metadata; physical override opens enclosure independently of firmware.

### T-09: Power-Failure Behavior (Fail-Safe vs Fail-Secure)
- **Stage:** M3
- **Precondition:** Decision recorded for kiosk deployment mode (see README).
- **Steps:**
  1. Cut mains/DC supply while compartment is locked.
  2. Cut mains/DC supply mid-unlock pulse.
  3. Restore power and observe lock state + boot telemetry.
  4. Perform brownout ramp test (slowly lower supply voltage).
- **Expected Result:** Lock transitions strictly to the chosen physical mode (fail-secure remains latched with key/battery recovery; fail-safe releases cleanly). No erratic chatter during brownout; MCU recovers cleanly with valid state reporting.

### T-10: Physical Enclosure & Electrical Safety Inspection
- **Stage:** M3
- **Steps:**
  1. Confirm standard printer output tray is enclosed inside a rigid lockable cabinet (not exposed).
  2. Inspect hinges, fasteners, and latch plates for tamper resistance.
  3. Verify low-voltage DC separation from printer mains AC wiring.
  4. Confirm strain relief, fusing, thermal clearance, and no pinched wires.
  5. Confirm tamper switch triggers when service panel is opened.
- **Expected Result:** Passes physical safety sign-off checklist prior to any student-facing pilot.

---

## 3. Sign-Off Record

| Test ID | Stage | Status | Date | Engineer | Notes |
|---------|-------|--------|------|----------|-------|
| T-01 | M0 | Pending | — | — | Stub build baseline |
| T-02 | M1 | Pending | — | — | Framing & parser |
| T-03 | M1 | Pending | — | — | Auth & replay protection |
| T-04 | M2 | Pending | — | — | Pulse & duty cycle |
| T-05 | M2 | Pending | — | — | Door sensors & forced-open |
| T-06 | M2 | Pending | — | — | QR UART & debounce |
| T-07 | M2 | Pending | — | — | Heartbeat & WDT |
| T-08 | M3 | Pending | — | — | Emergency unlock |
| T-09 | M3 | Pending | — | — | Power-failure behavior |
| T-10 | M3 | Pending | — | — | Physical/electrical safety |
