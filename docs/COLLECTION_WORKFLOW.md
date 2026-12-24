# PrintFlow Collection & Locker Workflow

**Status:** Planned Hardware-Assisted Workflow (M6–M7)

---

## 1. Design Principle: Dedicated Compartment per Printer

To eliminate manual sorting and protect student document privacy, each printer in the PrintFlow enclosure feeds directly into **one dedicated, locked compartment** (`printers.dedicated_compartment_id`).

- A printer will **not** be assigned a new `print_job` until its paired compartment is verified `AVAILABLE` (`door_state = CLOSED`, `lock_state = LOCKED`, empty/cleared).
- Reminder: A printer's standard open output tray is **not** a secure compartment; physical enclosure engineering is required (see [`HARDWARE.md`](HARDWARE.md)).

---

## 2. Collection Flow Diagram

```mermaid
sequenceDiagram
    actor S as Student
    participant W as Student Web
    participant A as Hono API
    participant G as Windows Agent
    participant E as ESP32 Locker

    Note over A,G: Job completes printing -> compartment OCCUPIED
    A->>A: Generate 256-bit QR token + optional PIN
    A->>A: Store SHA-256(token) & hashed PIN in collection_authorizations
    A-->>W: READY_FOR_COLLECTION + one-time QR (+ expiry)
    S->>E: Approach kiosk & scan QR at scanner
    E->>G: Deliver scanned token string
    G->>A: POST /api/v1/agent/lockers/{id}/unlock (token)
    A->>A: Verify SHA-256(token), ACTIVE, unexpired, compartment match
    A->>A: Log collection_attempts=GRANTED & mark token REDEEMED
    A-->>G: Single-use unlock command (command_id, expires_at)
    G->>E: Authenticated UNLOCK_COMMAND (HMAC + nonce)
    E-->>G: Lock released -> DOOR_OPENED
    S->>E: Retrieve printed sheets & close door
    E-->>G: DOOR_CLOSED & LOCK_LOCKED
    G->>A: POST /api/v1/agent/lockers/{id}/status
    A->>A: Mark collection COLLECTED & compartment AVAILABLE
```

---

## 3. Token & PIN Security

1. **One-Time Collection QR:**
   - Encodes a high-entropy opaque random token (256-bit CSPRNG, base64url).
   - Database stores **only** `token_hash` (`SHA-256`) in `collection_authorizations`.
   - Single-use: immediately transitions `ACTIVE` → `REDEEMED` upon successful unlock authorization.
2. **Optional Fallback Collection PIN:**
   - Used only if the student's screen is damaged or the QR scanner fails.
   - Stored exclusively as a salted Argon2id / PBKDF2 hash (`pin_hash`).
   - Protected by strict per-collection attempt limits (e.g., 5 failed attempts locks PIN entry and requires staff help).
3. **Audit Logging:**
   - Every scan/entry—valid or invalid—writes an immutable record to `collection_attempts` (`GRANTED`, `DENIED_INVALID`, `DENIED_EXPIRED`, `DENIED_USED`, `DENIED_RATE_LIMITED`, `HARDWARE_ERROR`).

---

## 4. Compartment Assignment & Unlock State Machine

| State | Meaning | Next Valid State |
|---|---|---|
| `AVAILABLE` | Empty, closed, locked, ready for next job | `ASSIGNED` |
| `ASSIGNED` | Reserved for an active leased print job | `OCCUPIED` (print done) or `AVAILABLE` (job failed pre-print) |
| `OCCUPIED` | Printed pages waiting for student | `UNLOCK_AUTHORIZED` or `HOLD_STAFF` (expired) |
| `UNLOCK_AUTHORIZED` | One-time unlock command sent to agent | `UNLOCKED` |
| `UNLOCKED` | Door physically opened (`DOOR_OPENED`) | `AVAILABLE` (after `DOOR_CLOSED` + `LOCKED`) or `FAULT` (left open) |
| `FAULT` / `DISABLED` | Lock jam, sensor mismatch, or tamper alert | `AVAILABLE` only after staff inspection |

---

## 5. Uncollected Orders & Expiry Handling

- Each collection has an `expires_at` window (configurable per shop, e.g., 24 hours).
- When expired without redemption:
  1. `collection_authorizations.status` transitions to `EXPIRED`.
  2. `collections.status` transitions to `EXPIRED` / `HOLD_STAFF`.
  3. Shop staff receive a notification to clear the compartment safely, destroy/hold uncollected sheets per shop privacy policy, and reset the compartment to `AVAILABLE`.
- A student cannot unlock an expired compartment via the old QR token; they must contact shop staff with their job reference.

---

## 6. Emergency Access & Door Sensor Anomalies

- **Door Left Open:** If `door_state` remains `OPEN` beyond the configured threshold (e.g., 60 seconds), the ESP32 emits `DOOR_LEFT_OPEN` (`WARN`), and the compartment stays unavailable for new print jobs until closed and locked.
- **Unexpected Open (Tamper / Mechanical Key):** Opening the door without a prior `UNLOCK_COMMAND` generates `EMERGENCY_UNLOCK` / `TAMPER_ALERT` (`CRITICAL`) in `hardware_events`.
- **Staff Emergency Override:** Authenticated operator overrides require a reason code, log `method = EMERGENCY_OVERRIDE` in `collection_attempts`, and keep the compartment out of rotation until manually cleared.
