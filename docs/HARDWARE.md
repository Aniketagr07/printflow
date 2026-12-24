# PrintFlow Hardware & Locker Controller Architecture

**Status:** Hardware Architecture Specification (M0 Stub Only)  
**Firmware Location:** `hardware/locker-controller/`

> **CRITICAL PHYSICAL SECURITY NOTICE:**  
> **A printer's normal open output tray is NOT automatically a secure compartment.**  
> Paper exiting an unprotected tray can be seen or taken by anyone standing near the machine. True self-service pickup confidentiality requires a **purpose-built physical enclosure** (sheet-metal/acrylic chute directly from the printer exit into a locked, sensor-monitored compartment) with anti-fishing baffles, tamper-resistant hinges, and controlled access engineering.

---

## 1. Hardware System Overview

```mermaid
flowchart LR
    subgraph PC["Shop PC (Windows Agent)"]
        AGENT["PrintFlow Agent (agent/printflow-agent)"]
    end

    subgraph MCU["ESP32 Locker Controller"]
        ESP["ESP32 Firmware (hardware/locker-controller)"]
        AUTH["Frame Auth & Nonce Check"]
        CTRL["Lock Driver & Sensor FSM"]
    end

    subgraph Enclosure["Secured Compartment Enclosure"]
        LOCK["Solenoid / Electronic Strike Lock"]
        DOOR["Magnetic Reed / Micro-Switch Sensor"]
        LED["Compartment Status LED"]
        QR["QR / Barcode Scanner (USB/UART)"]
    end

    subgraph Manual["Emergency Access"]
        KEY["Physical Key / Mechanical Override"]
    end

    AGENT <-->|"Authenticated USB-Serial / Local TLS"| ESP
    ESP --- AUTH --- CTRL
    CTRL -->|"Relay / MOSFET Driver (Flyback Diode)"| LOCK
    DOOR -->|"Debounced Digital Input"| CTRL
    CTRL --> LED
    QR -->|"Scanned Token Payload"| AGENT
    KEY -.->|"Mechanical Bypass"| LOCK
```

---

## 2. Responsibilities & Interfaces

### 2.1 Windows Agent <-> ESP32 Communication
- **Transport Options:** USB-Serial (UART at fixed baud rate with framing + CRC) for single-node setups, or isolated local LAN with mutually authenticated TLS.
- **Message Protocol (planned in `hardware/locker-controller/include/protocol.h`):**
  - `HEARTBEAT` / `HEALTH_REPORT`: uptime, firmware version, supply voltage status, active faults.
  - `GET_COMPARTMENTS`: list compartment IDs, `door_state`, and `lock_state`.
  - `UNLOCK_COMMAND`: `command_id`, `compartment_id`, `expires_at_ms`, `nonce`, HMAC-SHA256 tag.
  - `DOOR_EVENT` / `LOCK_EVENT`: state transitions (`CLOSED`, `OPEN`, `LOCKED`, `UNLOCKED`, `JAMMED`, `TAMPER`).
  - `EMERGENCY_UNLOCK_EVENT`: reported whenever mechanical or override unlock is detected.
- **Security:** Firmware verifies HMAC/nonce and refuses expired or replayed unlock frames. **M0 firmware is a safe stub** and does not energize any GPIO/locks.

### 2.2 Dedicated Compartment per Printer
- In the baseline physical design, **each printer feeds one dedicated secure compartment** (`printers.dedicated_compartment_id`).
- This avoids manual sorting by staff and prevents pages from different students from colliding inside a single tray.
- A compartment is only marked `AVAILABLE` after the previous job is collected and the door sensor confirms `CLOSED` + `LOCKED` (or after staff clears an expired order).

### 2.3 Electronic Locks & Drivers
- Locks (12V/24V DC solenoid or motorized deadbolt) must **never** be driven directly from ESP32 GPIO pins.
- Use opto-isolated relays or logic-level MOSFET drivers with flyback diodes, current limiting, and separate power rails.
- Energize solenoid locks only for a short pulse window (e.g., 3–5 seconds) to prevent coil overheating.

### 2.4 Door Sensors
- Each compartment includes a magnetic reed switch or micro-switch to detect `OPEN` vs `CLOSED` independently of lock actuation.
- Software applies debouncing (e.g., 50–150 ms) before emitting `DOOR_OPENED` / `DOOR_CLOSED`.
- A compartment left open beyond its threshold triggers a `DOOR_LEFT_OPEN` alert in `hardware_events`.

### 2.5 QR Scanner Integration
- Fixed-mount 2D QR scanner connected to the Windows PC (USB HID/serial) or routed via ESP32 UART.
- Scanner reads only the opaque high-entropy collection token and passes it to the agent for **server-side validation**; the scanner never unlocks hardware directly.

---

## 3. Power-Failure Behavior (Fail-Safe vs. Fail-Secure)

| Mode | Behavior on Power Loss | Trade-Offs | Recommended Usage |
|---|---|---|---|
| **Fail-Secure** (Locked when unpowered) | Door remains physically locked during outage | Protects student documents from theft; requires backup battery or manual key for retrieval | **Primary choice** for print pickup lockers |
| **Fail-Safe** (Unlocked when unpowered) | Door unlocks immediately during outage | Zero entrapment risk, easier emergency access; exposes all waiting documents | Only where building safety code strictly mandates |

**Recommendation:** Use **fail-secure** compartments for document confidentiality paired with:
1. Optional small UPS keeping the Windows PC + ESP32 + locks online briefly during brief brownouts.
2. Mandatory mechanical key override accessible to authorized shop staff.

---

## 4. Emergency Physical Access
- Every locked compartment enclosure must include a **physical mechanical key override** or recessed manual release mechanism accessible only to shop operators.
- When an emergency override opens a door without an `UNLOCK_COMMAND`, the door sensor triggers an `EMERGENCY_UNLOCK` / `TAMPER_ALERT` event (`severity = CRITICAL`) recorded in `hardware_events`.
- Staff must log the override reason in the operator console before returning the compartment to `AVAILABLE`.

---

## 5. Electrical & Physical Safety Checklist (Before First Energization)
- [ ] Verify exact GPIO pin mapping against final ESP32 board revision (M0 `config.h` values are **unverified placeholders**).
- [ ] Fuse the external lock power rail appropriately.
- [ ] Install flyback diodes across all inductive solenoid coils.
- [ ] Deburr enclosure edges and shield moving printer mechanisms from user fingers.
- [ ] Run bench verification plan in `hardware/locker-controller/tests/test_protocol.md` prior to installing with a live printer.
