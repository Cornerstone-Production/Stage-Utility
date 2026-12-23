# OSC integration

Sends OSC messages to LAN gear from custom-layout **OSC button** objects and
reflects device state back so buttons can show live feedback.

## How it works

OSC is connectionless UDP, so there is no live link — "connected" here means a
target is configured and active (ready to send). Zero external dependencies: the
manager uses Node's built-in `dgram` plus a hand-rolled OSC codec.

- **Targets** are a separately managed list (like wireless), each with a name,
  host and port, so the integration descriptor itself carries no config fields.
  An optional per-target subscribe/keepalive message (e.g. an X32 `/xremote`)
  can be sent on connect and repeated at an interval of 1 to 60 seconds.
- **Send:** a button POSTs to `/api/osc/send` with `{ targetId, address, args }`;
  the manager encodes and sends it over one shared UDP socket. A target that is
  switched off is sent nothing: the request fails with `osc:send — target
  "<name>" is switched off`, and an automation rule sending to it records that as its
  failure. Switching a target off also stops its subscribe keepalive. A
  keepalive that cannot be sent (no route to the host, a hostname that stops
  resolving) marks the target **error** with the reason, with one `[osc]` line
  per outage, and the next keepalive that goes out marks it connected again with
  a second line. UDP cannot tell you the device heard it: this catches a send
  that failed, not one that was lost. **Test**
  still sends its one probe to a target that is off, so an address can be checked
  before it is switched on. A new target is made switched on.

  An argument that cannot be sent as given is refused, and the request fails
  with the reason (`OSC argument 2 (i) must be from -2147483648 to 2147483647,
  not 2147483648`) rather than sending a different number: an `i` outside the
  32-bit range or with a fractional part, an `f` too large for 32 bits, and an
  `i` or `f` with no value, blank text or text that is not a number. A real `0`
  is sent.

  A target saved without `"offMeansOff": true` was saved by an older release
  and is read as switched on, so none of those goes silent; `[osc]
  osc-targets.json: switched on N target(s) an earlier release saved switched
  off: …` names them. A `settings.json` that still carries `oscTargetsSwitchedOn`
  marks a 1.29.1-beta.4 install: its switched-off targets stay off and are saved
  with the mark (`[osc] kept N target(s) switched off on 1.29.1-beta.4 off: …`),
  then the record is removed. A restored backup is read the same way, and a
  backup without `osc-targets.json` leaves the switches as they are. A view
  export without the mark adds its targets switched on (`[osc] view import:
  switched on …`, naming only those it added). Only the switch changes;
  `osc-targets.json` keeps what it has (the line repeats at each start) until
  a target is next saved.
- **Feedback:** one shared UDP socket listens on the feedback port (default
  `9000`). Incoming OSC is stored per `targetId::address` (and under a `*`
  wildcard so a button can match regardless of which target replied) and
  broadcast on the `osc:feedback` channel, throttled to ~200 ms. A button binds
  to a feedback address to reflect the device's current value.

The OSC integration has no switch of its own: it is on while any one target is.
The receive socket is open whether or not any target is, so feedback arrives as
soon as gear is pointed at the port.

If the feedback port cannot be bound — most often another process already
listening on it — every enabled target reports **error**, naming the port and
the reason, even though sending is unaffected: it uses a different socket and
keeps working. This is what tells you feedback silently stopped rather than
leaving every target reading a false "connected".

### What a received message becomes

| | |
|---|---|
| Argument 0 | stored under `targetId::address` — the key a button binds to |
| Arguments 1-7 | stored under `targetId::address#1` … `#7`. `#` cannot appear in an OSC address, so a suffix never collides with a real one |
| Argument 8 and up | dropped, with one `[osc]` warning per run |
| No arguments at all | stored as `true` — a bang |
| A null argument (`N`, or a blob) | skipped. The last real value for that slot stands |
| A packet that will not decode | dropped, with one `[osc]` line per sender address naming the cause |
| A shorter message than the last one | clears the `#N` keys the longer one left, so nothing stale reads as current |

Every value is stored twice: once under the sending target's id and once under
`*`. The `*` copy is **shared across senders**: two devices sending the same
address overwrite each other there, and a short message from one clears the
`#N` keys a longer message from the other left. Scope to a target when more
than one device sends the same address.

**Which target sent it** is decided by the source address. A target configured
with an IP matches it directly. A target configured by **hostname** is resolved
to its addresses at startup, whenever targets change, and every five minutes
after that — consoles sit on DHCP. A name that will not resolve is logged, and
that target's feedback lands under the wildcard alone, indistinguishable from
any other sender.

A packet carries no port, so **two enabled targets on one address cannot be told
apart**: an X32 entry for sending plus a second entry for its `/xremote`
subscribe, or QLab and Companion on one Mac. The first target in the list gets
the attribution and the rest reach only the wildcard, which a button tolerates
and a rule scoped to one of them does not. This is logged on an `[osc]` line
when it happens.

The feedback map holds at most 4096 values, so a host on the LAN inventing
addresses cannot grow the server without end (an X32's several hundred addresses
come to well under that). At the limit a value already held keeps updating and a
value at a new address is dropped, with one `[osc]` line; removing a target frees
the values held for it.

Target changes are broadcast on `osc:targets-changed`; targets and the feedback
port persist on disk (no secrets involved).

## Setup

**On the device:** enable OSC and note its OSC receive host/port. To receive
feedback, point the device's OSC send/reply back at this server on the feedback
port (default `9000`).

**In Stage:** Settings → Integrations → **OSC** → add a
**target** (name, host, port; optional subscribe message) → **Test**. Set the
feedback listen port if your gear replies on a non-default port.

**On a layout:** add object → **Control → OSC button**. Set the **target**,
**label**, **address** and **args**, and optionally bind a **feedback** address
so the button reflects live device state.

**In a rule:** the **An OSC message arrives** trigger fires when the value at an
address changes to equal, or crosses, what you name — so anything on the network
that can send a UDP packet can start a rule. See
[Automation](../automation.md#inbound-osc).
