# PrintFlow Locker Controller (`hardware/locker-controller/`)

ESP32-based hardware controller foundation for PrintFlow secure pickup
compartments.

> **M0 Status:** Safe stub foundation only. All GPIO pin assignments are `-1`
> (unassigned), `PRINTFLOW_STUB_MODE=1`, and `PRINTFLOW_ENABLE_ACTUATORS=0`.
> This firmware compiles cleanly for `esp32dev` and emits periodic serial
> heartbeats without energizing any electrical outputs.

> **CRITICAL PHYSICAL SECURITY NOTICE:**
> A printer's standard output tray is **NOT** a secure compartment.
> Printed documents left in an open output tray can be taken, swapped, or read
> by anyone near the machine. Secure pickup requires **dedicated physical
> enclosure engineering**: a rigid, lockable cabinet with tamper-resistant
> hinges, a properly baffled paper-delivery chute separating the printer exit
> from external hands, an enclosed lock/latch mechanism, and electrical
> isolation between printer mains AC and low-voltage locker electronics.

---

## Directory Layout

```text
hardware/locker-controller/
├── platformio.ini          # ESP32 (esp32dev / Arduino) config in safe stub mode
├── include/
│   ├── config.h            # Unverified placeholder pins, timings & security constants
│   └── protocol.h          # Planned message types, enums & payload structs
├── firmware/
│   └── main.cpp            # Safe stub firmware (no GPIO actuation)
├── tests/
│   └── test_protocol.md    # Planned HIL & bench verification test plan
└── README.md               # This file
```

---

## Planned Responsibilities

1. **Electronic Lock Control**
   - Drive per-compartment solenoid or electromagnetic locks via properly rated
     MOSFET/relay driver stages with inductive flyback suppression.
   - Enforce strict maximum unlock pulse duration (`LOCK_PULSE_MAX_MS`) and
     cooldown rest period (`LOCK_COOLDOWN_MS`) to prevent coil overheating.
   - Guarantee no spurious unlock pulse during ESP32 reset, brownout, or boot.

2. **Compartment ID Management**
   - Address individual compartments (`0 .. MAX_COMPARTMENTS - 1`) with an
     explicit broadcast ID (`0xFF`) reserved exclusively for authorized
     emergency unlock procedures.
   - Reject out-of-range compartment IDs with `INVALID_COMPARTMENT`.

3. **Door Open/Closed Detection**
   - Read per-compartment reed switches, microswitches, or Hall-effect sensors
     with contact debouncing (`DOOR_DEBOUNCE_MS`).
   - Emit asynchronous `DOOR_STATE_EVENT` messages for open, closed,
     open-too-long (`DOOR_OPEN_ALERT_MS`), `FORCED_OPEN` (opened without a valid
     prior unlock command), and `SENSOR_FAULT` conditions.

4. **QR Scanner Communication**
   - Interface with a dedicated UART/USB-CDC QR scanner module.
   - Bound incoming payload length (`MAX_QR_PAYLOAD_BYTES`), debounce repeat
     scans (`QR_DEBOUNCE_MS`), and forward `QR_SCAN_EVENT` messages to the
     Windows PrintFlow agent.

5. **Authenticated Local Communication (Windows Agent <-> ESP32)**
   - Communicate over a local serial/USB link (or future mutually authenticated
     local transport) using a versioned framed protocol (`include/protocol.h`).
   - Protect every control command with HMAC-SHA256 authentication, per-message
     nonces, timestamp skew validation (`MAX_CLOCK_SKEW_MS`), and temporary
     lockout after repeated failures (`MAX_AUTH_FAILURES` / `AUTH_LOCKOUT_MS`).
   - Never store real device keys or production secrets in source control.

6. **Hardware Health Reporting**
   - Periodically emit `HEALTH_HEARTBEAT` telemetry containing uptime, free
     heap, fault bitmasks (lock faults, open doors, sensor faults), enclosure
     tamper status, optional temperature, stub-mode flag, and last error code.
   - Pair with a hardware watchdog timer in M1+ builds.

7. **Emergency Unlock Procedure**
   - Support software-initiated `EMERGENCY_UNLOCK_CMD` requiring an elevated
     operator authorization token hash and mandatory reason code
     (`OPERATOR_OVERRIDE`, `POWER_FAULT`, `FIRE_SAFETY_RELEASE`,
     `STUCK_DOOR_ASSIST`, `MAINTENANCE`), returning `EMERGENCY_UNLOCK_ACK`.
   - Maintain a **physical mechanical key override** (independent of firmware
     and power) accessible only to authorized shop operators or emergency
     responders.
   - Log every emergency unlock event in the PrintFlow audit trail.

---

## Power-Failure Behavior: Fail-Safe vs Fail-Secure

Lock hardware selection MUST match site safety and security requirements:

| Aspect | Fail-Secure (Locked on power loss) | Fail-Safe (Unlocked on power loss) |
|--------|------------------------------------|------------------------------------|
| **State without power** | Remains latched / locked | Releases / unlocks automatically |
| **Document security** | High — prevents theft during outages | Low — contents become accessible on power cut |
| **Best fit** | Standard unattended print-pickup compartments **with** mechanical key override (or UPS backup) | Life-safety/egress doors or locations where fire code mandates release on power loss |
| **Recovery requirement** | Authorized shop operator key override or UPS/battery backup | Auto-locks when power returns; agent must reconcile door/order state |

> **PrintFlow Recommendation:** For individual **paper pickup compartments**
> (non-human-occupancy enclosures), **fail-secure** locks paired with a
> mechanical master key override and optional small UPS for the controller/agent
> prevent opportunistic theft during brief power outages. Verify compliance
> with local building and fire-safety regulations before installation.

---

## Physical & Electrical Safety Requirements

- **Enclosure:** Rigid metal or heavy-duty composite cabinet; concealed or
  tamper-resistant hinges; baffled output chute preventing direct hand reach
  into the printer tray.
- **Electrical Isolation:** Strictly separate low-voltage DC locker control
  wiring (e.g., 5 V logic / 12 V locks) from printer mains AC power.
- **Overcurrent & Flyback Protection:** Inline fuse or polyfuse on every lock
  supply rail; flyback diode or TVS diode across every inductive lock coil to
  protect driver MOSFETs and prevent MCU resets.
- **Thermal Protection:** Enforce `LOCK_PULSE_MAX_MS` and `LOCK_COOLDOWN_MS`
  in firmware so stuck software cannot energize a solenoid continuously.
- **Tamper Detection:** Optional service-panel tamper switch wired to
  `PIN_TAMPER_SWITCH` to alert operators if the electronics bay is opened.
- **ESD & Strain Relief:** Proper cable routing, strain relief on moving door
  harnesses, and ESD protection on exposed scanner bezels.

---

## Build & Verification (M0 Stub)

With [PlatformIO](https://platformio.org/) installed:

```bash
cd hardware/locker-controller
pio run -e esp32dev
```

Compile-time safety guards in `include/config.h` and `firmware/main.cpp`
intentionally fail the build if `PRINTFLOW_ENABLE_ACTUATORS` is set to non-zero
while `PRINTFLOW_STUB_MODE` is `1`.

See [`tests/test_protocol.md`](tests/test_protocol.md) for the full planned
bench and hardware-in-the-loop verification matrix (T-01 through T-10).
