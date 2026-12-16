// integration-descriptors.ts — what each integration declares to the Settings
// page: its id, kind, label, docs page and the fields its card renders. Data
// only. How a stored value becomes a setting lives in integration-manager.ts.

import type { IntegrationDescriptor } from "../types/integrations.js";
import { DEFAULT_COMPANION_PORT } from "./companion-api.js";
import {
  DEFAULT_POLL_SECONDS as SENSOURCE_DEFAULT_POLL_SECONDS,
  MIN_POLL_SECONDS as SENSOURCE_MIN_POLL_SECONDS,
  SAFESPACE_DEFAULT_POLL_SECONDS,
  SAFESPACE_MAX_POLL_SECONDS,
  SAFESPACE_MIN_POLL_SECONDS,
} from "./sensource-service.js";

// PCO integration descriptor.
export const PCO_DESCRIPTOR: IntegrationDescriptor = {
  id: "planning-center",
  kind: "lineup",
  label: "Planning Center",
  description:
    "Pulls your Planning Center service plans into Stage — the live rundown, item order and pre-service countdown.",
  docs: "planning-center",
  configSchema: [
    {
      key: "appId",
      label: "App ID",
      type: "text",
      placeholder: "your-app-id",
      help: "Create a Personal Access Token at api.planningcenteronline.com → Developers → Personal Access Tokens. The App ID and Secret are shown there.",
    },
    {
      key: "secret",
      label: "Secret",
      type: "password",
      placeholder: "your-secret",
      help: "The Secret half of your PCO Personal Access Token. Stored encrypted on this machine.",
    },
    {
      key: "refreshIntervalMin",
      label: "Refresh interval",
      type: "select",
      placeholder: "How often to pull the latest plan from PCO.",
      help: "How often Stage Utility re-syncs the plan, team roster, and photos from Planning Center. The live on-air countdown updates continuously regardless of this setting.",
      options: [
        { value: "5", label: "5 minutes" },
        { value: "15", label: "15 minutes" },
        { value: "30", label: "30 minutes" },
        { value: "60", label: "1 hour" },
        { value: "120", label: "2 hours" },
      ],
    },
    {
      key: "countdownTarget",
      label: "Pre-service countdown",
      type: "select",
      default: "plan-start",
      help: "What the countdown counts down to before a service is live. \"Plan start\" matches PCO's green timer (the top of the plan / doors) by counting to the service time minus any pre-service items above a \"service start\"-type header; if no such header exists it uses the service time. \"Service start time\" always counts to the PCO service time.",
      options: [
        { value: "plan-start", label: "Plan start (matches PCO)" },
        { value: "service-time", label: "Service start time" },
      ],
    },
  ],
};

// Wireless integration descriptor — master enable toggle only.
// Per-connection config is managed via wireless:* IPC handlers.
const WIRELESS_DESCRIPTOR: IntegrationDescriptor = {
  id: "wireless",
  kind: "wireless",
  label: "Wireless Gear",
  description:
    "Puts your wireless mics' RF, audio and battery on a stage display, one channel per slot. Shure and Sennheiser receivers.",
  docs: "wireless",
  configSchema: [],
};

// Companion integration descriptor. It runs in BOTH directions, which is why it
// is the only descriptor that is `inbound` and still carries config:
//
//  - inbound, and unconfigurable: the Companion module opens an HTTP/SSE
//    connection to this app, and the row counts the clients attached. Nothing
//    here gates that, which is why there is still no enable switch.
//  - outbound, and optional: with a host and port filled in, this app can press
//    a named Companion button (see companion-api.ts) so a rule — or a voice
//    call — can turn the projectors on.
//
// The host is left blank on purpose. Empty means "we do not dial Companion", and
// every outbound path answers "Companion host is not configured" rather than
// guessing at localhost.
const COMPANION_DESCRIPTOR: IntegrationDescriptor = {
  id: "companion",
  kind: "control",
  label: "Bitfocus Companion",
  description:
    "Lets a Bitfocus Companion surface — a Stream Deck — control Stage and read its state. The module dials in on its own; fill in the host to let rules press Companion buttons back.",
  docs: "companion",
  inbound: true,
  configSchema: [
    {
      key: "host",
      label: "Companion Host",
      type: "text",
      placeholder: "192.168.1.100",
      help:
        "Only needed to press Companion buttons FROM Stage Utility. Leave blank and the module still connects as before.",
    },
    {
      key: "port",
      label: "API Port",
      type: "number",
      default: DEFAULT_COMPANION_PORT,
      min: 1,
      max: 65535,
      help: "Companion's web and HTTP API port. Settings -> Protocols -> HTTP must be on.",
    },
  ],
};

// ProPresenter integration — reads live slide/item status from the 7.9+ local
// HTTP API (LAN, no auth). Powers the dashboard display.
const PROPRESENTER_DESCRIPTOR: IntegrationDescriptor = {
  id: "propresenter",
  kind: "control",
  label: "ProPresenter",
  description:
    "Shows ProPresenter's current and next slide, its section, and slide thumbnails.",
  docs: "propresenter",
  configSchema: [
    {
      key: "name",
      label: "Name",
      type: "text",
      placeholder: "Main (e.g. Auditorium 1)",
    },
    {
      key: "host",
      label: "ProPresenter Host",
      type: "text",
      placeholder: "192.168.1.100",
    },
    {
      key: "port",
      label: "API Port",
      type: "number",
      placeholder: "1025",
    },
    {
      key: "pollMs",
      label: "Poll interval (ms)",
      type: "number",
      // Blank falls back to the service's 1000 ms interval.
      placeholder: "1000 when blank; 200 is the floor",
      // The service enforces a 200 ms floor and intentionally has no ceiling.
      min: 200,
      unsetHint: "1000",
    },
  ],
};

/**
 * The ProdCom config key and the one value that means "show it in full".
 *
 * Constants, not two spellings, because the descriptor below declares the field
 * and applyProdcom reads it, and a settings control that renders but changes
 * nothing is exactly what a typo in one of those two places produces. Here the
 * compiler will not let them drift apart.
 */
export const PRODCOM_REDACT_KEY = "redactSensitive";
export const PRODCOM_REDACT_OFF = "off";
export const PRODCOM_REDACT_ON = "on";

// ProdCom integration — subscribes to the live transcription feed from ProdCom's
// HTTP Application API (default port 24480). Powers the transcription display.
const PRODCOM_DESCRIPTOR: IntegrationDescriptor = {
  id: "prodcom",
  kind: "lineup",
  label: "ProdCom",
  description:
    "Puts live production transcription — captions — on a stage display.",
  docs: "prodcom",
  configSchema: [
    {
      key: "host",
      label: "ProdCom Host",
      type: "text",
      placeholder: "192.168.1.201",
    },
    {
      key: "port",
      label: "API Port",
      type: "number",
      placeholder: "24480",
    },
    {
      key: "apiKey",
      label: "API Key",
      type: "password",
      placeholder: "(only if Require Authentication is on)",
    },
    {
      key: PRODCOM_REDACT_KEY,
      label: "Hide sensitive keywords",
      type: "select",
      default: PRODCOM_REDACT_ON,
      options: [
        { value: PRODCOM_REDACT_ON, label: "On" },
        { value: PRODCOM_REDACT_OFF, label: "Off" },
      ],
      help:
        "ProdCom keywords marked sensitive are replaced with asterisks before a line is sent to any display. Only affects what THIS app shows — ProdCom's own redaction is unchanged, and the setting does not edit your keywords. The unredacted transcript stays readable at /api/prodcom/transcript/raw, which is gated by STAGE_UTILITY_LOG_TOKEN the same way /log is.",
    },
  ],
};

// Smaart integration — connects to Smaart's API (JSON-over-WebSocket, default
// port 26000) for live SPL meter values. Modern API (Smaart 8.3+) only.
const SMAART_DESCRIPTOR: IntegrationDescriptor = {
  id: "smaart",
  kind: "control",
  label: "Smaart (SPL)",
  description:
    "Puts FOH sound-level (SPL) readings from Smaart on a stage display.",
  docs: "smaart",
  configSchema: [
    {
      key: "host",
      label: "Smaart Host",
      type: "text",
      placeholder: "192.168.1.50",
    },
    {
      key: "port",
      label: "API Port",
      type: "number",
      placeholder: "26000",
    },
    {
      key: "password",
      label: "API Password",
      type: "password",
      placeholder: "(only if the Smaart API requires authentication)",
    },
  ],
};

// OBS Studio integration — connects to OBS's built-in obs-websocket v5 server
// (Tools → WebSocket Server Settings; default port 4455) for live output state
// (e.g. recording) shown by the custom-layout "OBS status" object.
const OBS_DESCRIPTOR: IntegrationDescriptor = {
  id: "obs",
  kind: "control",
  label: "OBS Studio",
  description:
    "Shows whether OBS is recording, streaming, or running its virtual camera.",
  docs: "obs",
  configSchema: [
    {
      key: "host",
      label: "OBS Host",
      type: "text",
      placeholder: "192.168.1.50",
    },
    {
      key: "port",
      label: "WebSocket Port",
      type: "number",
      placeholder: "4455",
    },
    {
      key: "password",
      label: "Server Password",
      type: "password",
      placeholder: "(from OBS → Tools → WebSocket Server Settings)",
    },
  ],
};

// REAPER integration — polls REAPER's built-in Web Interface (Preferences →
// Control/OSC/web → "Web browser interface") for live transport state (e.g.
// recording), shown by the custom-layout "REAPER status" object. No secret: the
// LAN web interface runs without auth in the common setup.
const REAPER_DESCRIPTOR: IntegrationDescriptor = {
  id: "reaper",
  kind: "control",
  label: "REAPER",
  description:
    "Shows whether REAPER is recording.",
  docs: "reaper",
  configSchema: [
    {
      key: "host",
      label: "REAPER Host",
      type: "text",
      placeholder: "192.168.1.50",
    },
    {
      key: "port",
      label: "Web Interface Port",
      type: "number",
      placeholder: "8080",
    },
  ],
};

// ProVideoPlayer — polls PVP's Network API (Preferences → Network → Network API)
// for the transport state of every layer, shown by the custom-layout
// "ProVideoPlayer layers" object and drivable from automation rules.
//
// PVP has no thumbnail, preview or frame endpoint of any kind, so nothing here
// can ever show a picture of what is on screen — only its name, its state and how
// much of it is left. The description says so, because an operator setting this
// up is entitled to know that before they go looking for a preview.
const PVP_DESCRIPTOR: IntegrationDescriptor = {
  id: "pvp",
  kind: "control",
  label: "ProVideoPlayer",
  description:
    "Shows what ProVideoPlayer has on each layer, and lets automation rules fire cues and clear, hide, mute and fade layers. Names, states and times — PVP offers no preview image of any kind.",
  docs: "provideoplayer",
  configSchema: [
    { key: "host", label: "ProVideoPlayer Host", type: "text", placeholder: "192.168.1.50" },
    {
      key: "port",
      label: "Network API Port",
      type: "number",
      // What a real PVP install shows under Preferences → Network → Network API.
      // A prefill, not an assumption: initialConfig only uses it when nothing is
      // saved, so an install whose port differs keeps its own. The help stays,
      // because a default that silently disagreed with it would be worse than
      // none — the number below is the Network API port, not the documentation
      // port PVP also advertises.
      default: 50742,
      help: "From Preferences → Network → Network API. Not the documentation port.",
    },
    {
      key: "https",
      label: "Use HTTPS",
      type: "select",
      options: [
        { value: "off", label: "Off" },
        { value: "on", label: "On" },
      ],
      default: "off",
      help: "Match PVP's own 'Use HTTPS Connection' setting. PVP normally uses a self-signed certificate, which this app will not accept.",
    },
    { key: "token", label: "API Token", type: "password", help: "Only if Require Authentication is on in PVP." },
    {
      key: "imageDurationSec",
      label: "Image duration",
      type: "number",
      // PVP's API never reports this — a still's timeRemaining and timeElapsed
      // are both always 0 — so it cannot be read off the box, only entered here
      // to match what the operator set in PVP itself. It is a DEFAULT, not a
      // fact this integration observed, and the help says so.
      default: 20,
      help: "From PVP's Preferences → Import → Image Duration. The hold a still counts down from, on widgets that ask.",
    },
  ],
};

/**
 * Resi — is the encoder streaming, and since when.
 *
 * Account credentials rather than a scoped key because the endpoint that can
 * answer this is Resi's INTERNAL one. Their published Go Live API cannot see a
 * stream it did not start, which rules it out for anyone whose Resi goes live
 * on a schedule. The description says so plainly: an operator handing over a
 * full login deserves to know why, and that it may stop working.
 */
const RESI_DESCRIPTOR: IntegrationDescriptor = {
  id: "resi",
  kind: "control",
  label: "Resi",
  description:
    "Shows whether Resi is streaming, wherever the recording widgets appear. Signs in with your Resi account, because Resi's own API cannot see a stream that started on a schedule.",
  docs: "resi",
  configSchema: [
    { key: "username", label: "Resi Email", type: "text", placeholder: "you@example.org" },
    { key: "password", label: "Resi Password", type: "password" },
    {
      key: "encoderIds",
      label: "Encoders to watch",
      type: "text",
      placeholder: "leave blank for all",
    },
  ],
};

/**
 * YouTube — two ways to ask, because setup burden should match what is asked.
 *
 * The default reads the channel the way a viewer's client would: an API key and
 * a channel, no consent flow, and it answers the question worth asking when
 * Resi restreams here — is it actually reaching viewers. OAuth is the second
 * mode, for a channel whose broadcasts are private or unlisted, and it costs a
 * consent round-trip and a refresh token to look after.
 */
const YOUTUBE_DESCRIPTOR: IntegrationDescriptor = {
  id: "youtube",
  kind: "control",
  label: "YouTube",
  description:
    "Shows whether you are live on YouTube and for how long, with the start time YouTube itself reports.",
  docs: "youtube",
  configSchema: [
    {
      key: "mode",
      label: "How to check",
      type: "select",
      default: "key",
      options: [
        { value: "key", label: "Public channel" },
        { value: "oauth", label: "My broadcasts" },
      ],
      help:
        "Public channel needs an API key and your channel, and sees anything a viewer could — including whether a Resi restream actually arrived. My broadcasts also sees private and unlisted streams, but needs an OAuth client and a refresh token to look after.",
    },
    {
      key: "apiKey",
      label: "API key",
      type: "password",
      showIf: { key: "mode", equals: "key" },
    },
    {
      key: "channel",
      label: "Channel",
      type: "text",
      placeholder: "@yourchurch or a channel id",
      showIf: { key: "mode", equals: "key" },
      help: "The channel handle or id. Found in your channel's URL.",
    },
    { key: "clientId", label: "OAuth Client ID", type: "text", showIf: { key: "mode", equals: "oauth" } },
    { key: "clientSecret", label: "OAuth Client Secret", type: "password", showIf: { key: "mode", equals: "oauth" } },
    // Device-flow connect row, replacing a pasted refresh token as the default
    // path — see youtube-connect.ts. Still the field the refresh token itself
    // lives behind: `oauth-device` never puts the secret in an input, which is
    // why integration-secret-parity.test.ts accepts it beside "password".
    { key: "refreshToken", label: "Connection", type: "oauth-device", showIf: { key: "mode", equals: "oauth" } },
  ],
};

/**
 * Video — the relay that turns a push/pull feed into video for layouts and
 * Home. No config fields: the switch is the whole of "set up", and every
 * feed and port lives on its own page (Video feeds) and its own card
 * (Advanced) rather than in this dialog — see bespokePanelFor in
 * integrations-panel.tsx.
 */
const VIDEO_DESCRIPTOR: IntegrationDescriptor = {
  id: "video",
  kind: "control",
  label: "Video feeds",
  description: "Runs the relay that turns encoder and camera streams into video for layouts and Home.",
  docs: "video-feeds",
  configSchema: [],
};

// OSC integration — sends OSC to LAN gear from custom-layout buttons and reflects
// device state back. Targets are managed as a separate list (like wireless), so
// the descriptor itself carries no config fields.
const OSC_DESCRIPTOR: IntegrationDescriptor = {
  id: "osc",
  kind: "control",
  label: "OSC",
  description:
    "Adds layout buttons that send OSC to gear on your LAN — consoles, media servers — and reflect that gear's state back.",
  docs: "osc",
  configSchema: [],
};

// RossTalk — outbound command control of Ross gear. Like OSC, targets are a
// separately managed list, so the descriptor carries no config fields.
const ROSSTALK_DESCRIPTOR: IntegrationDescriptor = {
  id: "rosstalk",
  kind: "control",
  label: "RossTalk (Carbonite / Ultrix)",
  description:
    "Sends RossTalk commands to Ross gear: custom controls and switching on a Carbonite, routing and salvos on an Ultrix.",
  docs: "rosstalk",
  configSchema: [],
};

// Upper bound on the poll-interval FORM FIELD only. The poller deliberately has
// no ceiling — an operator throttling to stay inside an API quota is allowed any
// interval — so this lives here with the descriptor rather than being exported
// from the service as an invariant the service does not enforce.
const SENSOURCE_MAX_POLL_SECONDS = 3600;

// SenSource Vea people-counter integration — polls the Vea API for live people
// counts (attendance / occupancy), shown by the custom-layout "People counter"
// object. The operator enters an API client id + secret (created in the Vea
// app); a directly-issued long-lived token can be pasted instead. Location/zone
// selection is handled by a dedicated picker (saved as non-secret config).
const SENSOURCE_DESCRIPTOR: IntegrationDescriptor = {
  id: "sensource",
  kind: "control",
  label: "SenSource Vea",
  description:
    "Brings live attendance and room occupancy from SenSource Vea onto displays and graphs.",
  docs: "sensource",
  configSchema: [
    {
      key: "clientId",
      label: "API Client ID",
      type: "text",
      placeholder: "(from Vea → API clients)",
      help: "Create an API client in the Vea web app (Settings → API clients). It gives you an ID + secret — enter both. Stage Utility handles the token exchange for you.",
    },
    {
      key: "clientSecret",
      label: "API Client Secret",
      type: "password",
      placeholder: "(from Vea → API clients)",
      help: "The Secret half of the Vea API client (created alongside the Client ID in Vea → API clients). Stored encrypted on this machine.",
    },
    {
      key: "apiToken",
      label: "Static token (optional)",
      type: "password",
      placeholder: "(only if your Vea account issues a long-lived token)",
      help: "Leave blank in the normal case — the client ID + secret above are all you need. Only fill this if your Vea account issues a long-lived token you'd rather use directly.",
    },
    {
      key: "pollSeconds",
      label: "Poll interval (s)",
      type: "number",
      placeholder: String(SENSOURCE_DEFAULT_POLL_SECONDS),
      default: SENSOURCE_DEFAULT_POLL_SECONDS,
      min: SENSOURCE_MIN_POLL_SECONDS,
      max: SENSOURCE_MAX_POLL_SECONDS,
      help: "How often Stage asks Vea for the count. Vea's own numbers advance about every 78 seconds, so the interval is the delay Stage adds on top of that: at 15s the count is at worst 15s behind what the Vea dashboard shows. Below 10s buys nothing — the source has not moved. Raise it to cut API calls.",
    },
    {
      key: "attendancePollSeconds",
      label: "Attendance interval (s)",
      type: "number",
      // Keep blank unset because a default raises request volume. unsetHint tells the operator what blank means.
      unsetHint: "Same as above",
      min: SENSOURCE_MIN_POLL_SECONDS,
      max: SENSOURCE_MAX_POLL_SECONDS,
      help: "How often to re-read just today's attendance count, separate from the poll interval above. Blank reproduces today's behaviour exactly: attendance updates only as often as the rest of the card. Set it lower than the poll interval to catch attendance up to a faster occupancy reading — SafeSpace below, or a shorter interval than this card is normally left at — at the cost of one extra request to Vea per tick at whatever rate you choose. Same 10s floor and the same Vea flakiness as the poll interval, because it is the same API. Left at or above the poll interval, it changes nothing.",
    },
    {
      key: "safeSpaceId",
      label: "SafeSpace space ID (optional)",
      type: "password",
      placeholder: "(only if your site has SafeSpace)",
      help: "Optional. If your site also has SenSource SafeSpace, paste the space ID from its live-occupancy embed URL (SafeSpace → the space → the address of its live value ends in the ID). It replaces only the occupancy number with SafeSpace's live reading, which is much fresher than Vea's; attendance, zones, peak and capacity keep coming from Vea. Leave blank to use Vea for everything. The ID is the whole of the endpoint's authority — anyone who has it can read your occupancy without logging in — so it is stored encrypted like a password and is NOT carried in a config snapshot. Restore a snapshot onto another box and Stage says SafeSpace needs its ID re-entered rather than quietly falling back to Vea.",
    },
    {
      key: "safeSpacePollSeconds",
      label: "SafeSpace interval (s)",
      type: "number",
      placeholder: String(SAFESPACE_DEFAULT_POLL_SECONDS),
      default: SAFESPACE_DEFAULT_POLL_SECONDS,
      min: SAFESPACE_MIN_POLL_SECONDS,
      max: SAFESPACE_MAX_POLL_SECONDS,
      help: "How often to read the SafeSpace value. Separate from the Vea interval above, because a live number is only worth having if it is read often. SafeSpace rate-limits and Stage reads its limit headers and backs off on its own, but there is nothing to win below 10s. The ceiling is 60s because a reading older than that is no fresher than Vea's and the occupancy goes back to Vea — to read it less often than that, clear the space ID instead. Ignored while the space ID is blank.",
    },
  ],
};

// Ross MultiViewer (TSL UMD) integration — pushes a people count to a Ross
// multiviewer tile as on-tile text via TSL UMD 3.1 over TCP. Which count drives
// which tile is configured as "feeds" (a custom panel), saved as non-secret
// config; the descriptor schema carries just the switcher host + TSL port.
const ROSS_TSL_DESCRIPTOR: IntegrationDescriptor = {
  id: "ross-tsl",
  kind: "control",
  label: "Ross MultiViewer (TSL UMD)",
  description:
    "Puts a people count onto a Ross multiviewer tile as on-tile text, over TSL UMD.",
  docs: "ross-tsl",
  configSchema: [
    {
      key: "host",
      label: "Switcher Host",
      type: "text",
      placeholder: "192.168.1.60",
    },
    {
      key: "port",
      label: "TSL Port",
      type: "number",
      placeholder: "(TSL UMD input port on the Ross)",
      unsetHint: "Not set",
      // A positive port is required because a nonpositive value looks configured but connects to nothing.
      min: 1,
      max: 65535,
    },
  ],
};

// Live scores — follows chosen teams on ESPN's public scoreboard API. No account
// and no key: the endpoints are public and unauthenticated, which is also why
// there is no contract and why the poll runs on a schedule rather than a fixed
// interval. `configSchema` is empty because the only setting is WHICH TEAMS, and
// a searchable multi-league team picker is not expressible as a ConfigField —
// ScoresTeamsPanel renders it instead (see integrations-panel.tsx).
const SCORES_DESCRIPTOR: IntegrationDescriptor = {
  id: "scores",
  kind: "control",
  label: "Live scores",
  description:
    "Follows your teams' live scores from ESPN and shows them in the context bar, on Home, and on a stage display.",
  docs: "scores",
  configSchema: [],
};

export const DESCRIPTORS: IntegrationDescriptor[] = [
  PCO_DESCRIPTOR,
  WIRELESS_DESCRIPTOR,
  COMPANION_DESCRIPTOR,
  PROPRESENTER_DESCRIPTOR,
  PRODCOM_DESCRIPTOR,
  SMAART_DESCRIPTOR,
  OBS_DESCRIPTOR,
  REAPER_DESCRIPTOR,
  PVP_DESCRIPTOR,
  RESI_DESCRIPTOR,
  YOUTUBE_DESCRIPTOR,
  VIDEO_DESCRIPTOR,
  OSC_DESCRIPTOR,
  ROSSTALK_DESCRIPTOR,
  SENSOURCE_DESCRIPTOR,
  ROSS_TSL_DESCRIPTOR,
  SCORES_DESCRIPTOR,
];
