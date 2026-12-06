// IntegrationManager — registry for all integrations (PCO, Wireless, Companion).
// Holds descriptors + config + state; persist non-secret via settingsStore,
// secrets via secretsStore; broadcasts "integrations:state-changed".

import { errorMessage } from "./errors.js";
import { replyText } from "./reply-error.js";
import type { IntegrationDescriptor, IntegrationState } from "../types/integrations.js";
import { scrub, scrubCause, scrubError } from "./scrub.js";
import type { PeopleCountDTO } from "../types/stage.js";
import { addBroadcastListener, broadcast } from "./broadcaster.js";
import { DEFAULT_COMPANION_PORT, companionApi } from "./companion-api.js";
import { obsService } from "./obs-service.js";
import { resiService } from "./resi-service.js";
import { youtubeService, configComplete, type YouTubeConfig, type YouTubeMode } from "./youtube-service.js";
import { pvpService } from "./pvp-service.js";
import { reaperService } from "./reaper-service.js";
import { scoresService } from "./scores-service.js";
import { scoresStore } from "./scores-store.js";
import { oscManager } from "./osc-manager.js";
import { rosstalkManager } from "./rosstalk-manager.js";
import { prodcomService } from "./prodcom-service.js";
import { propresenterService, propresenterManager, type PropInstanceConfig } from "./propresenter-service.js";
import { secretsMatch } from "./secret-compare.js";
import { secretsStore } from "./secrets.js";
import {
  DEFAULT_POLL_SECONDS as SENSOURCE_DEFAULT_POLL_SECONDS,
  MIN_POLL_SECONDS as SENSOURCE_MIN_POLL_SECONDS,
  SAFESPACE_DEFAULT_POLL_SECONDS,
  SAFESPACE_MAX_POLL_SECONDS,
  SAFESPACE_MIN_POLL_SECONDS,
  type SenSourceConfig,
  sensourceService,
} from "./sensource-service.js";
import { settingsStore } from "./settings-store.js";
import type { ConnectionManagedId, IntegrationId } from "./integration-ids.js";
import { credentialTargetMoved, describeTarget } from "./credential-target.js";
import {
  configNumber,
  credentialTargetFor,
  hostPortOf,
  obsTarget,
  positiveConfigNumber,
  prodcomTarget,
  pvpTarget,
  qsysTarget,
  smaartTarget,
} from "./integration-targets.js";
import type { ConnState } from "./integration-base.js";
import { qsysBindings } from "./qsys/qsys-bindings.js";
import { qsysService, qsysTestMessage } from "./qsys/qsys-service.js";
import { QSYS_DEFAULT_RATES, QSYS_MAX_HZ, QSYS_MIN_HZ, qsysRates, type QsysSettings } from "./qsys/qsys-settings.js";
import { smaartService } from "./smaart-service.js";
import { stageController } from "./stage-controller.js";
import { type TslFeed, tslService } from "./tsl-service.js";
import { relayConnectionState, relayLifecycle } from "./video/relay-lifecycle.js";
import { videoService } from "./video/video-service.js";
import { wirelessManager } from "./wireless-manager.js";
import { WriteQueue } from "./write-queue.js";
// One definition of "this is the mask, not a value" and "is there anything in
// this field", shared with the wireless half and the renderer rather than
// written again here. A leaf module, so the panels can import it too.
import { hasSecretValue, isTypedSecret, MASK } from "./mask.js";
// What each value in a credential field asks for: keep, clear, set or ignore.
import { foldSecret } from "./credential-fold.js";

// PCO integration descriptor.
const PCO_DESCRIPTOR: IntegrationDescriptor = {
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
      // 1000, not the 500 this said for as long as it has existed. The fallback
      // is propresenter-service's POLL_INTERVAL_MS and that is 1000 — as
      // docs/integrations/propresenter.md has always said — so the form was
      // advertising a rate the service does not run, which is exactly what
      // `default` above forbids and a placeholder does just as loudly, since
      // initialConfig reads a numeric placeholder AS the shown default. It is
      // not numeric here on purpose: 500 IS the right number one panel over, for
      // an EXTRA ProPresenter instance, because that panel writes 500 to disk
      // when it adds one. This field's blank is a fallback, not a stored value.
      placeholder: "1000 when blank; 200 is the floor",
      // The floor the service really enforces (`pollMs >= 200`), below which it
      // silently substitutes 1000 — a form that accepted 50 showed one rate and
      // ran another. No ceiling: the extra-instances panel caps itself at 10s,
      // but nothing in the service does, and an operator who wants a 30s
      // fallback poll is not wrong.
      min: 200,
      unsetHint: "1000",
    },
  ],
};

// configNumber, positiveConfigNumber and hostPortOf live in integration-targets.ts,
// beside the targets that decide where each stored credential may be sent.

/**
 * `config` with each of the integration's secret keys set to the mask when a
 * credential is stored behind it and to "" when there is none, so no secret
 * ever sits in the state map.
 *
 * hasSecretValue, not truthiness: a whitespace-only value already on disk from
 * an older build would otherwise mask as a stored credential on every surface
 * that reads this, while every reader that trims saw none.
 */
function maskSecrets(
  id: string,
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): Record<string, unknown> {
  const masked: Record<string, unknown> = { ...config };
  for (const key of secretKeysFor(id)) masked[key] = hasSecretValue(secrets[key]) ? MASK : "";
  return masked;
}

/** An API token, or a client id and secret: either signs in to SenSource Vea. */
function hasSensourceCredentials(cfg: SenSourceConfig): boolean {
  return !!cfg.apiToken || (!!cfg.clientId && !!cfg.clientSecret);
}

/** Parse the ProPresenter `config.instances` array (extra auditoriums) into typed
 *  configs, tolerating loosely-shaped stored JSON. */
function parsePropInstances(raw: unknown): PropInstanceConfig[] {
  if (!Array.isArray(raw)) return [];
  const out: PropInstanceConfig[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (typeof o.id !== "string" || !o.id) continue;
    const portNum = configNumber(o.port);
    const pollNum = configNumber(o.pollMs);
    out.push({
      id: o.id,
      name: typeof o.name === "string" && o.name.trim() ? o.name : o.id,
      host: typeof o.host === "string" ? o.host.trim() : "",
      port: Number.isFinite(portNum) ? portNum : 0,
      pollMs: Number.isFinite(pollNum) ? pollNum : undefined,
      enabled: o.enabled !== false,
    });
  }
  return out;
}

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

/**
 * Whether a saved ProdCom config means "hide keywords ProdCom marks sensitive".
 *
 * ON unless the stored value is literally "off": an install that predates this
 * field, a value that failed to save, or anything unexpected all redact. The
 * safe direction for an unknown value is hiding a word that did not need hiding,
 * never showing one that did.
 */
export function prodcomRedactionOn(config: Record<string, unknown> | undefined): boolean {
  return config?.[PRODCOM_REDACT_KEY] !== PRODCOM_REDACT_OFF;
}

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

// Q-SYS integration — QRC (JSON-RPC over TCP, default port 1710) to a Core.
// Connects, reports status and reads the design's components and controls (the
// catalog). The two meter rates are how often the panels' meters update (qsys-watch.ts).
const QSYS_DESCRIPTOR: IntegrationDescriptor = {
  id: "qsys",
  kind: "control",
  label: "Q-SYS",
  description: "Connects to a Q-SYS Core and reads its design's components and controls.",
  docs: "qsys",
  configSchema: [
    { key: "host", label: "Core host", type: "text", placeholder: "192.168.1.50" },
    { key: "port", label: "Port", type: "number", default: 1710 },
    {
      key: "user",
      label: "User",
      type: "text",
      help: "Only if the Core requires a QRC logon. Leave blank otherwise.",
    },
    { key: "password", label: "Password", type: "password", help: "Only if a user is set." },
    {
      key: "volunteerMeterHz",
      label: "Volunteer meter rate",
      type: "number",
      default: QSYS_DEFAULT_RATES.volunteerMeterHz,
      min: QSYS_MIN_HZ,
      max: QSYS_MAX_HZ,
      help: "How many times a second the meters on volunteer panels update (1 to 30).",
    },
    {
      key: "staffMeterHz",
      label: "Staff meter rate",
      type: "number",
      default: QSYS_DEFAULT_RATES.staffMeterHz,
      min: QSYS_MIN_HZ,
      max: QSYS_MAX_HZ,
      help: "How many times a second the meters on staff panels update (1 to 30). A meter on both kinds of panel updates at this rate.",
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
      // Deliberately no default and no numeric placeholder — see
      // "the attendance interval has no default of its own" in
      // sensource-poll-cadence.test.ts. Attendance is not opt-in the way
      // SafeSpace is, so a concrete number here — shown as this field's value
      // the moment the card is opened, and saved back if the operator saves it
      // for any other reason — would raise request volume for anyone whose own
      // poll interval above is not that number, which is most installs that
      // have ever touched it.
      //
      // Which only works if the form can actually SHOW unset. It could not: the
      // field seeded "", the render site turned that into 0, and a click in and
      // a click out of that 0 clamped it to the floor below and made it a real
      // setting. `unsetHint` is what makes blank a state the operator can see
      // and get back to; getSensourceConfig's fallback to pollSeconds is
      // unchanged.
      //
      // "Same as above", not "Same as poll interval": measured in a browser at
      // 121.2px against 105px of room in the 176px field, so the longer string
      // was clipped mid-word. The field directly above is "Poll interval (s)",
      // and the help below says "the poll interval above" in the same words.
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
      // No number to suggest — it is whatever the switcher is set to, which is
      // why the placeholder above names the setting instead of a value. Blank
      // therefore means UNCONFIGURED rather than "fall back to something", and
      // getRossTslConfig already reads it that way (anything not > 0 is null).
      unsetHint: "Not set",
      // Same bounds as Companion's own port field. getRossTslConfig discards
      // anything not > 0 silently, while configuredFor() calls any config value
      // that is neither "" nor null "the operator set this up" — so without a
      // floor the field could hold a number that reads as configured on the card
      // and connects to nothing.
      //
      // The gesture that reached it is the MINUS press, not the plus: from the
      // 0 this field used to render, `-` stepped to -1, and typing 0 or a
      // negative did the same. `+` gave 1 both before and after this bound, so
      // the commit that added it named the wrong click.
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

const DESCRIPTORS: IntegrationDescriptor[] = [
  PCO_DESCRIPTOR,
  WIRELESS_DESCRIPTOR,
  COMPANION_DESCRIPTOR,
  PROPRESENTER_DESCRIPTOR,
  PRODCOM_DESCRIPTOR,
  SMAART_DESCRIPTOR,
  QSYS_DESCRIPTOR,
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

/** Derived from the descriptors rather than listed again, so an integration
 *  cannot be inbound in one place and dialable in another. */
const inboundIds = new Set(DESCRIPTORS.filter((d) => d.inbound).map((d) => d.id));

/** A row's connection message with a standing note appended, or either one
 *  alone. The note outlives every connection report, so it is composed at read
 *  time rather than written into the state — see secretMigrationNotes. */
function withNote(message: string | null, note: string | undefined): string | null {
  if (!note) return message;
  return message ? `${message} — ${note}` : note;
}

/**
 * Is this integration on, at load?
 *
 * An INBOUND one always is: the server listens whether or not anything is
 * stored, so honouring a saved false would put the app's own record out of step
 * with what it is actually doing. That false exists on real installs — the row
 * used to carry a switch, and nothing was ever gated on it, so flicking it off
 * left Companion connecting and controlling the app while the app filed it as
 * disabled. It is ignored rather than migrated: there is nothing to migrate to.
 *
 * Exported for the guard, which is the only way to state this without booting
 * the whole manager.
 */
export function enabledFor(
  descriptor: Pick<IntegrationDescriptor, "id" | "inbound">,
  stored: Record<string, boolean> | undefined,
): boolean {
  return descriptor.inbound === true || (stored?.[descriptor.id] ?? false);
}

/** The registered descriptors, for a guard that needs the real ones. */
export const INTEGRATION_DESCRIPTORS: readonly IntegrationDescriptor[] = DESCRIPTORS;

/** How many things the operator has set up outside `state.config`, for the
 *  integrations whose setup does not live there. Gathered by the manager (which
 *  has the stores) and passed in, so the decision itself stays pure. */
export interface OutOfBandSetup {
  wirelessConnections: number;
  oscTargets: number;
  rossTalkTargets: number;
  followedTeams: number;
  videoFeeds: number;
}

/**
 * Integrations that keep their setup somewhere OTHER than `state.config`, and
 * what "set up" means for each.
 *
 * These declare `configSchema: []`, so `state.config` is `{}` — and
 * `Object.values({}).some(…)`, the fallback every other integration uses, is
 * false forever. Without an entry here an integration is therefore NEVER
 * configured: its card reopens itself on every visit to the page and it never
 * leaves "Not set up". Live scores shipped exactly that way.
 *
 * Each answer is the operator's own list, which is also what the applier already
 * treats as "ready to start" — an OSC row with no targets and a scores row with
 * no teams are equally not set up, and saying so keeps the card open on the
 * panel that would let them finish. `empty-schema-configured.test.ts` fails if a
 * schema-less integration is added without an entry.
 */
// A MAP keyed by IntegrationId, not a record keyed by string, for the two
// reasons SECRET_KEYS below is one:
//
// A typo'd key on a `Record<string, …>` is a valid entry that nothing ever looks
// up, so the integration it was meant for stays permanently "Not set up" — the
// exact failure this table was added to fix, arriving back through the table
// itself. And the read below takes an id that came off an HTTP body, where a
// record answers `Object.prototype` for "__proto__" and a truthy non-function
// reaches the call. Most integrations answer from their config and belong
// nowhere near here, so most ids are legitimately absent.
const OUT_OF_BAND_CONFIGURED = new Map<IntegrationId, (setup: OutOfBandSetup) => boolean>([
  ["wireless", (s) => s.wirelessConnections > 0],
  ["osc", (s) => s.oscTargets > 0],
  ["rosstalk", (s) => s.rossTalkTargets > 0],
  ["scores", (s) => s.followedTeams > 0],
  ["video", (s) => s.videoFeeds > 0],
]);

/** Ids that answer "configured" from their own list rather than from config. */
export const OUT_OF_BAND_CONFIGURED_IDS: readonly string[] = [...OUT_OF_BAND_CONFIGURED.keys()];

/**
 * Fold a request body into the config to persist and the secrets to store.
 *
 * EXPORTED, and the only copy. This lived inline in `setConfig`, and the test
 * guarding it reimplemented the loop — so deleting the guard left the suite
 * green, which was demonstrated before the extraction. `setConfig` cannot be
 * driven from a unit test (it needs `init()`, which starts the reconnect timers
 * and never lets the process exit, and it ends by dialling the integration), so
 * the choice was a copy in the test or one function both use. This is the latter.
 *
 * The key comes off an HTTP body, and `out[key] = value` is a property write
 * with a caller-chosen name. `JSON.parse` keeps "__proto__" as an own
 * enumerable key, `Object.entries` yields it, and plain assignment then sets the
 * object's PROTOTYPE rather than a field on it. CodeQL calls this
 * js/remote-property-injection and rates it high.
 *
 * A key is now ACCEPTED rather than screened — it must match
 * {@link CONFIG_KEY} and must not be one of the two reserved names that pattern
 * still admits. A positive rule cannot be outflanked by a name nobody thought
 * of, which a skip-list can.
 *
 * The pattern was chosen against the data, not guessed: all 23 config keys the
 * 16 integrations use match it, INCLUDING the two that no `configSchema`
 * declares — sensource's `zoneIds` and `locationId`, which carry the operator's
 * zone selection. An allowlist built from the schemas, which is what the CodeQL
 * rule nudges toward, would silently delete that selection on the next save.
 *
 * And the targets have NULL prototypes, so even a write that reached one could
 * only make an ordinary own key. Belt and braces: the pattern does not depend on
 * the reserved list, and the null prototype does not depend on either.
 *
 * Skipped rather than rejected: an integration has a fixed set of fields and
 * none is called this, so a body carrying one is junk or an attempt, and neither
 * deserves a 500.
 */
/** The shape of every config key the app actually uses. Anchored, no `_`, so
 *  "__proto__" cannot match however it is spelled. */
const CONFIG_KEY = /^[A-Za-z][A-Za-z0-9]*$/;

/** The two names {@link CONFIG_KEY} admits that must still never be written. */
const RESERVED_KEYS: ReadonlySet<string> = new Set(["constructor", "prototype"]);

export function foldConfigEntries(
  entries: Record<string, unknown>,
  secretKeys: readonly string[],
  id = "?",
): { config: Record<string, unknown>; secrets: Record<string, string>; clearedSecrets: string[] } {
  const config: Record<string, unknown> = Object.create(null);
  const secrets: Record<string, string> = Object.create(null);
  const clearedSecrets: string[] = [];
  for (const [rawKey, value] of Object.entries(entries)) {
    if (!CONFIG_KEY.test(rawKey) || RESERVED_KEYS.has(rawKey)) {
      // `rawKey` is a key straight off an HTTP body: POST /api/integrations/:id/config
      // checks only that `config` is an object, so a key carrying a newline used to
      // become a second record on /log, which renders `white-space: pre-wrap`.
      console.warn(
        `[integration-manager] ignoring unusable config key on ${scrub(id)}: ${scrub(rawKey)}`,
      );
      continue;
    }
    // `rawKey` itself, and it is safe to write. CONFIG_KEY is fully anchored and
    // carries no flags, so `exec(rawKey)![0]` was always exactly `rawKey` — a
    // no-op dressed as a narrowing step, which reads as a guard that is not one.
    // What makes the write safe is the anchored test above plus the reserved
    // list, both already done, on a null-prototype object.
    const key = rawKey;
    if (secretKeys.includes(key)) {
      // Mask keeps, blank clears, a string sets, anything else is ignored and
      // said out loud: credential-fold.ts has the rule and why each case is so.
      const edit = foldSecret(value);
      if (edit.kind === "clear") clearedSecrets.push(key);
      else if (edit.kind === "set") secrets[key] = edit.value;
      else if (edit.kind === "ignore") {
        // The TYPE, never the value — this is a credential slot.
        console.warn(
          `[integration-manager] ignoring a non-string credential on ${scrub(id)}: ` +
            `${scrub(key)} arrived as ${scrub(edit.type)}. ` +
            "The stored value is unchanged.",
        );
      }
    } else {
      config[key] = value;
    }
  }
  return { config, secrets, clearedSecrets };
}

/**
 * Has the operator set this integration up? Independent of the live connection,
 * so the UI can tell "not set up" apart from "set up but currently down".
 *
 * Exported for the guard, which is the only way to state this without booting
 * the whole manager.
 */
export function configuredFor(
  state: Pick<IntegrationState, "id" | "config">,
  setup: OutOfBandSetup,
  inbound: boolean,
): boolean {
  if (inbound) return true; // the other end dials us — nothing to set up
  // Cast at the READ, deliberately: the ids reaching here come off HTTP bodies
  // and descriptors as plain strings, while the table is keyed by IntegrationId
  // so a typo in the table itself is a compile error. An unknown id here is a
  // miss, which is the same answer a string-keyed table would have given.
  const outOfBand = OUT_OF_BAND_CONFIGURED.get(state.id as IntegrationId);
  if (outOfBand) return outOfBand(setup);
  // YouTube asks for one of two sets of fields depending on how it is set to
  // check, so "any value present" would call it configured the moment the mode
  // select alone was saved — and the page would stop listing the one thing
  // still needed. The masked secrets read as present here, which is right:
  // a mask means a secret is stored.
  if (state.id === "youtube") {
    const c = state.config;
    return configComplete({
      mode: c.mode === "oauth" ? "oauth" : "key",
      apiKey: String(c.apiKey ?? ""),
      channel: String(c.channel ?? ""),
      clientId: String(c.clientId ?? ""),
      clientSecret: String(c.clientSecret ?? ""),
      refreshToken: String(c.refreshToken ?? ""),
    });
  }
  // The dialog posts both meter rates on every save, so "any value present" would
  // call a Core with no host configured. Read the host the way the dialler does.
  if (state.id === "qsys") return qsysTarget(state.config).host !== null;
  return Object.values(state.config).some((v) => v !== "" && v != null);
}

// Keys that are secrets for each integration id.
//
// A MAP, not a record — the house rule for anything looked up by a key that came
// from outside. secretKeysFor() is called on every key of settings.json's
// `integrationConfigs`, and `JSON.parse('{"__proto__":{}}')` keeps "__proto__"
// as an own enumerable key that Object.entries yields. On a record that read
// answers `Object.prototype`, which is truthy, so the `?? []` never fires and
// `.filter` on it is a TypeError inside init() — no boot, from a hand-edited or
// damaged settings.json. "constructor" and "toString" do it too. A Map answers
// `undefined` for all of them because it has no prototype chain to walk.
//
// Still typed by IntegrationId for the same reason as OUT_OF_BAND_CONFIGURED
// above, and the cost of a typo here is worse: an id that does not match falls
// back to `[]`, so every field of that integration — passwords and tokens
// included — is written to settings.json as ordinary config instead of to
// secrets.bin.
const SECRET_KEYS = new Map<IntegrationId, readonly string[]>([
  ["planning-center", ["secret"]],
  ["wireless", []],
  ["companion", []],
  ["propresenter", []],
  ["prodcom", ["apiKey"]],
  ["smaart", ["password"]],
  ["qsys", ["password"]],
  ["obs", ["password"]],
  ["pvp", ["token"]],
  ["reaper", []],
  // No account, no key. ESPN's scoreboard endpoints are public and unauthenticated.
  ["scores", []],
  ["resi", ["password"]],
  ["youtube", ["apiKey", "clientSecret", "refreshToken"]],
  // A push feed's publish password and a pull feed's device password both
  // live under secretsStore's own `video:<feedId>` slot (video-service.ts),
  // never under this integration's own id — there is no video-level secret.
  ["video", []],
  // safeSpaceId is here for the reason safespace-client.ts states in capitals:
  // "THE SPACE ID IS THE ENTIRE CREDENTIAL. There is no key, no token and no
  // account check." It was ordinary config, so it sat in settings.json and rode
  // verbatim into every config snapshot — a bundle the UI presents as safe to
  // hand to somebody.
  ["sensource", ["clientSecret", "apiToken", "safeSpaceId"]],
  ["ross-tsl", []],
]);

/**
 * The non-secret record that SafeSpace is switched on.
 *
 * The space id WAS the switch, and it now lives in secrets.bin — which a config
 * snapshot deliberately does not carry. Without this, a restored box cannot tell
 * "the operator never wanted SafeSpace" from "the operator wanted it and the id
 * did not travel", and the second one falls back to Vea looking perfectly
 * healthy. That silent fallback is the failure this key exists to prevent.
 *
 * Written as `true` or REMOVED, never `false`: configuredFor() reads any
 * non-empty, non-null config value as "the operator set this up", so a literal
 * `false` would make an otherwise untouched SenSource card claim to be
 * configured.
 *
 * Not in `configSchema` deliberately — it is not a field anyone fills in, it is
 * derived from whether the id was saved. sensource's `zoneIds` and `locationId`
 * are non-schema config keys for the same kind of reason.
 */
const SAFESPACE_ENABLED_KEY = "safeSpaceEnabled";

/** The secret field names for an integration id, or none. A helper rather than a
 *  bare lookup because SECRET_KEYS is keyed by IntegrationId — so a typo in the
 *  TABLE is a compile error — while every call site carries a plain string, some
 *  of them straight off a JSON-parsed settings.json.
 *
 *  Exported for integration-secret-parity.test.ts, which pins this table against
 *  the `password` fields the descriptors declare. */
export function secretKeysFor(id: string): readonly string[] {
  return SECRET_KEYS.get(id as IntegrationId) ?? [];
}

/** What a boot migration would move, worked out without touching disk. */
export interface SecretMigration {
  /** `integrationConfigs` with the credential keys gone and the SafeSpace marker
   *  set — what the state map must be built from. */
  configs: Record<string, Record<string, unknown>>;
  /** integration id → the credential values found in settings.json. */
  found: Record<string, Record<string, string>>;
  /** `<id>.<key>` for each one, for the log. NAMES only. */
  moved: string[];
}

/**
 * Plan the move of any credential still sitting in settings.json.
 *
 * settings.json is in CONFIG_FILES, so anything left in it rides VERBATIM into
 * every config snapshot and every automatic backup — a bundle the UI presents as
 * safe to keep on a drive or hand to somebody. SafeSpace's space id was ordinary
 * config until this release and is exactly that: safespace-client.ts calls it
 * "THE ENTIRE CREDENTIAL", with no key and no account check behind it.
 *
 * Without this an upgrading box keeps the cleartext in that file forever — init
 * masks the field from the API, so nothing would ever reveal it — AND SafeSpace
 * stops working the moment the masked value replaces the real one. That second
 * half is the silent failure: the occupancy would quietly go back to Vea.
 * wireless-manager's boot migration exists for the same pair of reasons.
 *
 * Written on the whole SECRET_KEYS table rather than on safeSpaceId alone. Any
 * slot that ever leaked into settings.json is cleaned up by the same pass, and a
 * slot added later is covered without anybody remembering this function.
 *
 * Pure and exported so the guard can drive the real classifier: `init()` cannot
 * be called from a unit test (it starts the reconnect timers and never lets the
 * process exit).
 */
export function planSecretMigration(
  configs: Record<string, Record<string, unknown>>,
): SecretMigration | null {
  const found: Record<string, Record<string, string>> = {};
  const cleaned: Record<string, Record<string, unknown>> = {};
  const moved: string[] = [];
  for (const [id, cfg] of Object.entries(configs)) {
    const keys = secretKeysFor(id).filter((k) => {
      const v = cfg[k];
      // A mask is not a value: an older build wrote "••••" into settings.json
      // for a slot whose real value was already in secrets.bin, and storing that
      // would replace the credential with a row of bullets.
      return isTypedSecret(v);
    });
    if (keys.length === 0) continue;
    const values: Record<string, string> = {};
    const rest: Record<string, unknown> = { ...cfg };
    for (const key of keys) {
      values[key] = cfg[key] as string;
      delete rest[key];
      // The key NAME. The value is the thing this whole pass exists to stop
      // appearing anywhere it can be read.
      moved.push(`${id}.${key}`);
    }
    // The presence of the id was SafeSpace's switch. Moving the id out of
    // settings.json takes the switch with it unless this is recorded, and a box
    // that upgrades would come back with SafeSpace silently off.
    if (id === "sensource" && keys.includes("safeSpaceId")) rest[SAFESPACE_ENABLED_KEY] = true;
    found[id] = values;
    cleaned[id] = rest;
  }
  if (moved.length === 0) return null;
  return { configs: { ...configs, ...cleaned }, found, moved };
}

/**
 * What a {@link applySecretMigration} did. Not a boolean: the decline and the
 * failure have different causes and the operator needs the reason, on the row
 * as well as on the log.
 */
export type SecretMigrationResult =
  | { moved: true }
  /** Nothing was moved. `why` is a short phrase for an integration row. */
  | { moved: false; why: string };

/**
 * Carry out a {@link planSecretMigration}.
 *
 * secrets.bin WINS a collision. Every slot but safeSpaceId has been masked at
 * init since the slot existed, so a value still in settings.json for one of
 * those is a stale copy from before the split, not the value in use.
 *
 * NEVER THROWS, and that is the whole reason for the try below. init() is
 * awaited at server.ts's module top level, where a rejection surfaces as an
 * uncaughtException (not an unhandledRejection — the handlers differ, and this
 * was measured against this repo's own pair), which exits 100 for the supervisor
 * to restart. A read-only data directory, a full disk or an EACCES after a chown
 * during an install then fails the same write on the next boot, forever, with
 * the HTTP server never binding — so /log and /api/version are gone too, which
 * is the stretch server.ts's own crash-handler comment calls least diagnosable.
 *
 * Continuing is safe because every step is already ordered so the NEXT boot can
 * recover: the secrets are written before the settings are cleaned, and the
 * SafeSpace marker before the removal. So a failure anywhere leaves the
 * credentials where the next boot looks for them.
 *
 * @returns what happened. `moved: false` is not a failure to hand upwards — the
 *   caller cannot retry it and must not die of it — but it is not nothing
 *   either: init() puts `why` on the affected integrations' rows, because a
 *   credential still in settings.json is in every config snapshot, and a
 *   credential that never reached secrets.bin is one that integration no longer
 *   has. A log line alone is a thing somebody has to notice.
 */
/**
 * The standing note each affected integration's row carries when a boot
 * migration could not finish — empty when it did.
 *
 * Its own function, and exported, so the guard can drive the real thing:
 * init() cannot be called from a unit test (it starts the reconnect timers and
 * never lets the process exit), which is the same reason planSecretMigration is
 * pure and exported.
 */
export function secretMigrationNotes(
  plan: SecretMigration,
  result: SecretMigrationResult,
): Map<string, string> {
  if (result.moved) return new Map();
  // Scrubbed HERE, at the boundary, rather than trusted from the producer: this
  // string reaches an integration row and, through it, a broadcast — and a
  // newline in an errno message is a forged line on every surface that renders
  // one. log-injection.test.ts reads the interpolation, not the provenance, and
  // it is right to.
  const note =
    `stored credentials could not be moved out of settings.json (${scrub(replyText(result.why), 120)}), ` +
    "so they are still in every config snapshot — see /log";
  return new Map(Object.keys(plan.found).map((id) => [id, note]));
}

export async function applySecretMigration(plan: SecretMigration): Promise<SecretMigrationResult> {
  // Not onto a secrets.bin that exists and will not decrypt. Writing would set
  // the old file aside as secrets.bin.unreadable-* — which is the right thing
  // when an OPERATOR re-enters a credential, and the wrong thing here: it spends
  // that one-time preservation unasked, and after it "fix the key and restart"
  // no longer recovers in place. Nothing is lost by waiting; the values are
  // still in settings.json and the next boot migrates them.
  if (await secretsStore.isUnreadable()) {
    console.error(
      `[integration-manager] ${scrub(plan.moved.length)} credential(s) are still in settings.json ` +
        "and could not be moved: secrets.bin exists but will not decrypt. Fix the encryption key " +
        "and restart — they will move then, and until they do they remain in every config snapshot.",
    );
    return { moved: false, why: "secrets.bin will not decrypt" };
  }
  console.log(
    `[integration-manager] migrating ${scrub(plan.moved.length)} stored credential(s) out of settings.json: ${scrub(plan.moved.join(", "))}`,
  );
  // ONE try around the whole sequence, not one per await. Per-step handling
  // would have nothing extra to offer: the ordering below already guarantees
  // that a failure at ANY step leaves a state the next boot recovers from, so
  // there is exactly one thing to say and one place to say it.
  try {
    const toStore: Record<string, Record<string, string>> = {};
    for (const [id, values] of Object.entries(plan.found)) {
      const next: Record<string, string> = { ...(await secretsStore.getSecrets(id)) };
      for (const [key, value] of Object.entries(values)) if (!next[key]) next[key] = value;
      toStore[id] = next;
    }
    // One write for the whole blob — secrets.ts re-encrypts the entire file per
    // save, and this can touch several integrations at once.
    await secretsStore.setManySecrets(toStore);
    for (const id of Object.keys(plan.found)) {
      // Two calls, because a merge cannot delete — and in THIS order.
      //
      // Every step is ordered so that a failure leaves a state the next boot can
      // still recover from. The secrets are written first, so the value exists in
      // both places before it exists in only one. The marker is written before the
      // removal, so a removal that throws leaves the credential still in
      // settings.json — which is where the next boot looks for it — rather than
      // gone from the config with nothing recording that SafeSpace was on.
      if (plan.configs[id]?.[SAFESPACE_ENABLED_KEY] === true) {
        await settingsStore.patchIntegrationConfig(id, { [SAFESPACE_ENABLED_KEY]: true });
      }
      // Removed, not nulled: settings.json rides into every snapshot, and a key
      // set to null is still a key. This also sweeps a stale mask left by an
      // older build, which planSecretMigration deliberately refuses to STORE.
      await settingsStore.removeIntegrationConfigKeys(id, secretKeysFor(id));
    }
  } catch (err) {
    // NOT swallowed and NOT rethrown: rethrowing here is the boot loop (see the
    // note on this function). The failure is returned as a value, and init()
    // puts it on the affected integrations' rows as well as here.
    const why = errorMessage(err);
    console.error(
      `[integration-manager] ${scrub(plan.moved.length)} credential(s) could not be moved out of ` +
        `settings.json (${scrub(why, 120)}): ${scrub(plan.moved.join(", "))}. They remain in every config ` +
        "snapshot until this is fixed, and any of them that had not already reached secrets.bin " +
        "is not available to its integration. The next start tries again — nothing has been lost.",
    );
    return { moved: false, why };
  }
  return { moved: true };
}

class IntegrationManager {
  /** The tail of the Planning Center reconciles, which run one at a time. */
  private readonly pcoReconcile = new WriteQueue();
  private states = new Map<string, IntegrationState>();

  /**
   * Integration id → why its stored credentials are still in settings.json.
   *
   * Written once at init, by the boot migration that could not complete, and
   * never cleared — the condition lasts until an operator fixes the disk or the
   * key and restarts, which is when this map is rebuilt from nothing.
   *
   * It is composed onto the row's message in getStates() rather than written
   * into `state.message`, because every connection report overwrites that field
   * and the integration this is about is usually the one that cannot connect
   * (its credential never reached secrets.bin). Same shape applyCompanionRow
   * uses to keep two independent facts on one message line.
   *
   * Built by {@link secretMigrationNotes}, which is where the text lives so a
   * test can drive it.
   */
  private migrationNotes = new Map<string, string>();

  // ── Init ──────────────────────────────────────────────────────────────

  async init(): Promise<void> {
    console.log("[integration-manager] init");
    propresenterManager.init();
    const settings = await settingsStore.load();
    // Anything still holding a credential in settings.json moves to secrets.bin
    // before the state map is built from it — see planSecretMigration.
    const saved = settings.integrationConfigs ?? {};
    const plan = planSecretMigration(saved);
    // Never allowed to throw out of here — this is awaited at server.ts's module
    // top level, where a rejection is an uncaughtException and an exit 100, and
    // a write that fails once fails on every restart. applySecretMigration
    // returns the failure instead; the rows below carry it.
    const migration = plan ? await applySecretMigration(plan) : null;
    this.migrationNotes = plan && migration ? secretMigrationNotes(plan, migration) : new Map();
    // `plan.configs` whether or not the move actually happened. Every secret key
    // is masked out of the state below either way, so the two maps differ in one
    // thing: plan.configs carries the SafeSpace marker. A box whose secrets.bin
    // will not decrypt therefore still says SafeSpace needs its id back, instead
    // of reading like a site that never had it.
    const savedConfigs = plan?.configs ?? saved;

    for (const descriptor of DESCRIPTORS) {
      // Tolerate a settings.json missing this key entirely. DataStore does not
      // deep-merge on load (deliberately — it keeps migrations honest), so an older
      // config snapshot restored over a newer build can arrive without keys added
      // since. Crashing init over it takes every display down.
      const savedConfig = savedConfigs[descriptor.id] ?? {};
      const enabled = enabledFor(descriptor, settings.integrationEnabled);
      const secrets = await secretsStore.getSecrets(descriptor.id);

      this.states.set(descriptor.id, {
        id: descriptor.id,
        enabled,
        connection: "disconnected",
        message: null,
        config: maskSecrets(descriptor.id, savedConfig, secrets),
      });
    }

    await this.startPco();

    // Start auto-refresh with the persisted interval (defaults to 60 min).
    stageController.startAutoRefresh(this.getPcoRefreshIntervalMs());

    // Initialize wireless connections manager (loads persisted connections,
    // connects enabled real-driver ones).
    await wirelessManager.init();
    // Reflect initial summary state in the master wireless IntegrationState.
    this.refreshWirelessSummary();

    // Start the ProPresenter poller if it's enabled + configured.
    this.applyPropresenter();
    // Start the ProdCom transcript stream if enabled + configured.
    void this.applyProdcom();
    // Start the Smaart SPL connection if enabled + configured.
    await this.applySmaart();
    // Hand the watch the Q-SYS panels in the views, and keep them and the binding check current.
    qsysBindings.start();
    // Start the Q-SYS Core connection if enabled + configured.
    await this.applyQsys();
    // Start the OBS connection if enabled + configured.
    await this.applyObs();
    // Start the REAPER web-interface poller if enabled + configured.
    await this.applyReaper();
    // Start the ProVideoPlayer poller if enabled + configured.
    await this.applyPvp();
    // Start the ESPN scores poller if enabled + at least one team is followed.
    await this.applyScores();
    await this.applyResi();
    await this.applyYouTube();
    // Start (or leave off) the video relay, per its own enabled flag and
    // whatever pull/push feeds already exist. Not awaited: applyVideo()
    // itself returns at once and the relay comes up (or doesn't) in the
    // background — see its own comment.
    this.applyVideo();
    // Start the OSC manager (UDP send + feedback listener; per-target enable).
    await oscManager.init();
    this.refreshOscSummary();

    await rosstalkManager.init();
    this.refreshRossTalkSummary();
    // Start the SenSource Vea poller if it's enabled + has credentials.
    await this.applySensource();
    // Forward live people counts to the Ross TSL sender (it ignores them when
    // disconnected), then start it if enabled + configured.
    addBroadcastListener((channel, payload) => {
      if (channel === "people:count") tslService.onPeopleCount(payload as PeopleCountDTO);
      // Keep each master row in step with the list that IS its setup. Both halves
      // matter: the summary is the badge ("2 of 3 target(s)"), which only init
      // and the master toggle used to refresh, and the broadcast is what carries
      // `configured` — which now follows the list length, so adding the first
      // receiver or target has to reach the page that is showing "Not set up".
      // Unconditional rather than change-gated: adding a target that is switched
      // off moves `configured` without moving the badge at all.
      this.onSetupListChanged(channel);
    });
    await this.applyRossTsl();

    // Last, so the engine's seeding sees a settled system. Its own seeding guard
    // means these first snapshots cannot fire anything regardless.
    const { automationEngine } = await import("./automation-engine.js");
    await automationEngine.init();

    // Now that the rules are loaded, check that each cue's Companion button is
    // still where it was. Only with a host configured: without one there is
    // nothing to read, and a timer would ask a service that is switched off.
    // Dynamically imported for the same reason automation-engine is — it reaches
    // back through the engine, and a static import would close a cycle.
    if (this.getCompanionTarget()) {
      const { runCompanionReconcile, startCompanionReconcile } = await import("./companion-reconcile.js");
      // Not awaited: it dials Companion, and boot must not wait on a box that
      // may be off. Its own failure is reported on a [companion] line.
      void runCompanionReconcile().catch((err) =>
        console.error("[companion] reconcile failed:", scrubError(err)),
      );
      startCompanionReconcile(true);
    }

    console.log("[integration-manager] init complete", scrub(Array.from(this.states.keys()).join(", ")));
  }

  // ── Public API ─────────────────────────────────────────────────────────

  getDescriptors(): IntegrationDescriptor[] {
    return DESCRIPTORS;
  }

  getStates(): IntegrationState[] {
    // Read the out-of-band lists ONCE, not per integration: each read copies its
    // whole list, and this runs on every broadcast.
    const setup = this.outOfBandSetup();
    return Array.from(this.states.values()).map((s) => ({
      ...s,
      // Composed here, not stored: see secretMigrationNotes. Empty for every
      // integration on every box where the boot migration did its job, which is
      // all of them.
      message: withNote(s.message, this.migrationNotes.get(s.id)),
      configured: configuredFor(s, setup, inboundIds.has(s.id)),
      ...(inboundIds.has(s.id) ? { inbound: true as const } : null),
    }));
  }

  /** The sizes of the operator's own lists, for the integrations whose setup does
   *  not live in `state.config`. All four are in-memory caches loaded at init, so
   *  no I/O happens here. */
  private outOfBandSetup(): OutOfBandSetup {
    return {
      wirelessConnections: wirelessManager.listConnections().length,
      oscTargets: oscManager.listTargets().length,
      rossTalkTargets: rosstalkManager.listTargets().length,
      followedTeams: scoresStore.get().favourites.length,
      // current(), not state(): getStates() is synchronous and this runs on
      // every broadcast — see current()'s own comment on why it exists.
      // Only a pull or push feed needs the relay at all — an embed or
      // external feed plays with video switched off, so it must not count
      // toward "configured" any more than it counts toward starting one.
      videoFeeds: videoService.current().feeds.filter((f) => f.kind === "pull" || f.kind === "push").length,
    };
  }

  /** Live count of connected Companion-module clients (pushed from remote-server
   *  as SSE streams marked with the X-Companion-Module header connect/close). */
  private companionClients = 0;
  /**
   * What the OUTBOUND half last said, or null for nothing to say.
   *
   * Companion's row is two independent facts on one message line, and each has
   * its own writer: how many modules are dialled IN (setCompanionClients, from
   * remote-server as SSE streams open and close) and what this app found when it
   * last dialled OUT. Whichever wrote last used to be the whole message, so a
   * module reconnecting erased "12 of 52 connection(s) in error", and — worse —
   * erased the reason a Test had failed and flipped the row from error back to
   * connected. Both now compose in applyCompanionRow.
   *
   * ONE slot for the outbound half, holding either the Test's answer or the
   * hourly reconcile's connection health, because they are one fact reported at
   * two moments. Last writer wins WITHIN the slot, and that is correct: the
   * reconcile only reaches its health read having just read the export off the
   * same Companion, so it is newer evidence than a Test that failed an hour ago.
   */
  private companionOutbound: { failed: boolean; message: string } | null = null;

  setCompanionClients(count: number): void {
    this.companionClients = count;
    this.applyCompanionRow();
  }

  /**
   * What this app found the last time it dialled Companion.
   *
   * `message` null clears the slot — a host that just changed, no host at all, or
   * a Companion too old to report its connection status. `failed` is what puts
   * the row in error, and only a Test sets it: see applyCompanionRow.
   */
  setCompanionOutbound(message: string | null, opts: { failed?: boolean } = {}): void {
    this.companionOutbound = message === null ? null : { failed: opts.failed ?? false, message };
    this.applyCompanionRow();
  }

  /**
   * The Companion row: the inbound client count, then whatever the outbound half
   * last said.
   *
   * `error` comes from a FAILED TEST and from nothing else. A Test is this app
   * dialling Companion and being unable to, which is this integration being
   * down; connections in error behind a Companion that answered are gear in the
   * building, and a red row for a light in an office is a row an operator learns
   * to ignore. Note that the row therefore CAN be in error — an earlier comment
   * on companion-info-panel.tsx claimed it never was, which was wrong and is the
   * ordinary case for a Companion that is switched off.
   */
  private applyCompanionRow(): void {
    const count = this.companionClients;
    const out = this.companionOutbound;
    const parts = [
      count > 0 ? `${count} Companion client(s) connected` : null,
      out?.message ?? null,
    ].filter((p): p is string => p !== null);
    let connection: IntegrationState["connection"] = "disconnected";
    if (out?.failed) connection = "error";
    else if (count > 0) connection = "connected";
    this.setConnectionState("companion", connection, parts.length ? parts.join(". ") : null);
    this.broadcastStates();
  }

  /**
   * Wire one service's connection reporting, then start or stop it to match the
   * integration's enabled + configured state.
   *
   * Every applier of a dialled service was this same body: attach a listener that
   * forwards to setConnectionState and broadcasts, read `enabled`, read the
   * config, then either announce "connecting" and configure, or stop and report
   * disconnected.
   * The pairing is the part worth having once -- an applier that stopped a
   * service without reporting it disconnected leaves the UI showing a live badge
   * for a service that is not running.
   *
   * `plan` is called whether or not the integration is enabled, matching what the
   * appliers did: reading config has no side effects, and keeping the order
   * means this is a pure extraction.
   */
  private async applyService(
    id: ConnectionManagedId,
    service: {
      setConnectionListener(cb: (state: ConnState, message: string | null) => void): void;
      stop(): void;
    },
    plan: () => { connecting: string; start: () => void } | null
      | Promise<{ connecting: string; start: () => void } | null>,
  ): Promise<void> {
    service.setConnectionListener((state, message) => {
      this.setConnectionState(id, state, message);
      this.broadcastStates();
    });

    const enabled = this.states.get(id)?.enabled ?? false;
    const ready = await plan();
    if (enabled && ready) {
      this.setConnectionState(id, "connecting", ready.connecting);
      ready.start();
    } else {
      service.stop();
      this.setConnectionState(id, "disconnected", null);
    }
  }

  /**
   * Re-apply one integration's connection after its config or its enabled flag
   * changed.
   *
   * A map rather than a ladder because there were TWO ladders -- one in
   * setConfig, one in setEnabled -- listing the same integrations in the
   * same order. Adding Resi and YouTube meant remembering both, and an
   * integration added to only one would save its config and never reconnect, or
   * reconnect on a toggle and not on a save. Neither failure says which half was
   * missed.
   *
   * planning-center and wireless are NOT here: they do different work in each
   * caller, so they stay written out where that difference is visible.
   *
   * Typed as Record<ConnectionManagedId, …>, so leaving one out is a compile
   * error rather than an integration that saves and never reconnects. See
   * CONNECTION_MANAGED_IDS for why the other five are absent.
   */
  private async applyIntegration(id: string): Promise<void> {
    const appliers: Record<ConnectionManagedId, () => void | Promise<void>> = {
      propresenter: () => this.applyPropresenter(),
      prodcom: () => this.applyProdcom(),
      smaart: () => this.applySmaart(),
      qsys: () => this.applyQsys(),
      obs: () => this.applyObs(),
      pvp: () => this.applyPvp(),
      reaper: () => this.applyReaper(),
      scores: () => this.applyScores(),
      resi: () => this.applyResi(),
      youtube: () => this.applyYouTube(),
      video: () => this.applyVideo(),
      sensource: () => this.applySensource(),
      "ross-tsl": () => this.applyRossTsl(),
    };
    await appliers[id as ConnectionManagedId]?.();
  }

  async setConfig(
    id: string,
    config: Record<string, unknown>,
  ): Promise<IntegrationState> {
    // `id` is a path segment and is not checked against the known set until the
    // line below, so it stays out of the format-string position.
    console.log(
      "[integration-manager] setConfig",
      scrub(id),
      scrub(Object.keys(config).join(", ")),
    );
    const state = this.states.get(id);
    if (!state) throw new Error(`Unknown integration: ${id}`);

    const secretKeys = secretKeysFor(id);
    const { config: nonSecretConfig, secrets: newSecrets, clearedSecrets } = foldConfigEntries(
      config,
      secretKeys,
      id,
    );

    // THE MARKER IS DERIVED, SO IT NEVER COMES OFF A REQUEST BODY.
    //
    // SAFESPACE_ENABLED_KEY says it is "not a field anyone fills in", and
    // nothing enforced that: CONFIG_KEY admits the name and RESERVED_KEYS does
    // not list it, so `foldConfigEntries` put it in the non-secret half and the
    // patch below wrote whatever a client sent. Three ways that landed, all
    // driven against a real server:
    //
    //   POST {"safeSpaceEnabled":true} on its own — with no id stored anywhere —
    //   put the box into the permanent "on with no space ID" warning on four
    //   surfaces until somebody saved the card with the field empty.
    //
    //   POST {"safeSpaceEnabled":false} wrote the literal `false` this key's own
    //   doc forbids, because configuredFor() reads any non-null config value as
    //   "the operator set this up".
    //
    //   POST {"safeSpaceId":"", "safeSpaceEnabled":true} — exactly what a client
    //   gets back from GET /api/integrations and posts again — deleted the
    //   credential and then had the patch put the marker straight back, two
    //   lines after the removal took it out. The comment on that removal claimed
    //   `merged` could not still carry the key; it could, whenever the body did.
    //
    // Dropped once, here, for every integration rather than inside the sensource
    // branch: no other id has a key by this name today, and one that grew one
    // would want the same rule. The server's own writes are below this line.
    //
    // ONE thing a body may say about it, and it is a COMMAND rather than a
    // value: `false` means "the operator is turning SafeSpace off". It can only
    // ever REMOVE the marker, so unlike a writable `true` it cannot manufacture
    // the warning state, and it never reaches settings.json as a literal.
    const safeSpaceOff = nonSecretConfig[SAFESPACE_ENABLED_KEY] === false;
    delete nonSecretConfig[SAFESPACE_ENABLED_KEY];

    // Read here rather than after the config write: the marker decision below
    // needs to know whether a credential was really stored. A read, so it
    // changes nothing about the order the writes land in.
    const existingSecrets = await secretsStore.getSecrets(id);
    const removed = clearedSecrets.filter((k) => k in existingSecrets);

    // Keep the SafeSpace switch beside the id it belongs to. A save that stores
    // a new id turns it on; a save that TAKES ONE OUT, or that carries the
    // explicit off command, turns it off; anything else leaves it exactly as it
    // was, which is why this is three cases and not a boolean.
    if (id === "sensource") {
      const markerWasOn = state.config[SAFESPACE_ENABLED_KEY] === true;
      // `removed`, not `clearedSecrets`. An emptied field with nothing stored
      // behind it is the no-op it is for every other integration, and it has to
      // be, because the dialog posts one on every save in the restore state:
      // initialConfig() seeds a password field with the mask only when the state
      // holds a non-empty string, so with no id stored the field seeds as "",
      // handleSave sees an unmasked value and sends `safeSpaceId: ""`. An
      // operator changing only the Vea poll interval was therefore switching
      // SafeSpace off — the warning, the row message, the Test notice and the
      // panel notice gone at once, with nothing logged because no secret had
      // actually been removed. That is the exact failure the marker exists to
      // prevent, in the exact state it exists for.
      //
      // Which leaves "off" needing a gesture of its own: in that state there is
      // no id left to take out. SafeSpaceIdMissingNotice's button sends the
      // command above. With an id stored, clearing the FIELD is still the way
      // off and still lands here.
      if (safeSpaceOff || removed.includes("safeSpaceId")) {
        // Removed, not set to false — see SAFESPACE_ENABLED_KEY. Before the
        // patch below, so the `merged` it returns does not still carry the key.
        // That is now true of a body carrying the marker as well, because the
        // delete above took it out of `nonSecretConfig` before we got here.
        await settingsStore.removeIntegrationConfigKeys(id, [SAFESPACE_ENABLED_KEY]);
        // The marker moving on its own has no other trace. `cleared N stored
        // credential(s)` below covers a real deletion, but the command path
        // deletes nothing, and an operator looking at /log for why the occupancy
        // went back to Vea would have found the save and no reason.
        if (markerWasOn) {
          console.log(
            "[integration-manager] SafeSpace switched OFF on sensource " +
              `(${scrub(safeSpaceOff ? "the operator turned it off" : "the stored space id was cleared")}). ` +
              "Occupancy falls back to SenSource Vea, which refreshes about every 78 seconds.",
          );
        }
      } else if (newSecrets.safeSpaceId) {
        nonSecretConfig[SAFESPACE_ENABLED_KEY] = true;
        if (!markerWasOn) {
          console.log(
            "[integration-manager] SafeSpace switched ON on sensource: a space id is now stored. " +
              "The id itself lives in secrets.bin and never rides into a config snapshot.",
          );
        }
      }
    }

    // Persist non-secret config.
    //
    // swapIntegrationConfig, not load-then-patch. `patch` is atomic for the
    // values handed to it, and this hands it a whole `integrationConfigs` map
    // built from a load() taken OUTSIDE the write queue — so two integrations
    // saved at once both read the map before either write lands, and the second
    // writes one that never heard of the first. Merging inside store.update is
    // what makes the read and the write indivisible.
    //
    // It returns the merged config because the mask below needs it, and the
    // config it replaced because the address check below does. Reading either
    // off a second load() is the other half of the same race.
    const { before, merged } = await settingsStore.swapIntegrationConfig(id, nonSecretConfig);

    // A stored credential goes only where it was entered for. The form posts an
    // unchanged password back as the mask, which keeps it, so a save that moved
    // the host or port would otherwise send the old credential to the new
    // address on the next connect or Test. One the body supplies again is the
    // operator's, for the new address, and stays.
    const targetBefore = credentialTargetFor(id, before);
    const targetAfter = credentialTargetFor(id, merged);
    const movedAway = credentialTargetMoved(targetBefore, targetAfter)
      ? secretKeys.filter((k) => k in existingSecrets && !(k in newSecrets) && !clearedSecrets.includes(k))
      : [];

    // Persist secrets: merge so unchanged ones survive, and DELETE the ones the
    // operator emptied or whose address moved. Written as one blob rather than
    // key by key, because secrets.ts re-encrypts the whole file on every save.
    // `existingSecrets` and `removed` are read above, where the SafeSpace marker
    // decision needs them.
    const nextSecrets = { ...existingSecrets, ...newSecrets };
    for (const key of [...clearedSecrets, ...movedAway]) delete nextSecrets[key];
    // Only when something actually changed. A save that touches no secret used
    // to rewrite the encrypted blob anyway, and every such write is another
    // window for the concurrent-write race secrets.ts guards against.
    const secretsChanged =
      removed.length > 0 ||
      movedAway.length > 0 ||
      Object.entries(newSecrets).some(([k, v]) => !secretsMatch(v, existingSecrets[k]));
    if (secretsChanged) {
      try {
        await secretsStore.setSecrets(id, nextSecrets);
      } catch (err) {
        // The new address is already on disk, and the credential entered for
        // the old one is still in secrets.bin: left that way, the next boot
        // would send it to the new address. Put the old address back first.
        if (movedAway.length > 0) {
          const undoFailure = await settingsStore.putIntegrationConfig(id, before).then(
            () => null,
            (undoErr: unknown) => undoErr,
          );
          if (undoFailure !== null) {
            throw new Error(
              `${errorMessage(err)} (and the previous address could not be put back: ${errorMessage(undoFailure)})`,
              { cause: err },
            );
          }
        }
        throw err;
      }
      // Field NAMES, never values. Clearing a credential is an operator decision
      // with no other trace — the field simply reads empty afterwards, which is
      // also what it read while the value was still stored.
      if (removed.length > 0) {
        console.log(
          `[integration-manager] cleared ${scrub(removed.length)} stored credential(s) on ${scrub(id)}: ${scrub(removed.join(", "))}`,
        );
      }
      if (movedAway.length > 0) {
        console.warn(
          `[integration-manager] cleared the stored ${scrub(movedAway.join(", "))} on ${scrub(id)}: its address changed ` +
            `from ${scrub(describeTarget(targetBefore))} to ${scrub(describeTarget(targetAfter))}, and it is never sent ` +
            "to an address it was not entered for. Enter it again if the new one needs it.",
        );
      }
    }

    // Rebuild masked config for state.
    this.states.set(id, { ...state, config: maskSecrets(id, merged, await secretsStore.getSecrets(id)) });

    // Side-effects for specific integrations.
    if (id === "companion") {
      // The cached export belongs to the OLD host. Keeping it would have the
      // picker offer another Companion's buttons at coordinates this one will
      // press regardless.
      companionApi.invalidate();
      // Everything the outbound half had to say belonged to the OLD host — the
      // connection counts, and the last Test's answer. Left on the row, "12 of
      // 52 connection(s) in error" would go on describing a box this app no
      // longer talks to until the next reconcile an hour later.
      this.setCompanionOutbound(null);
      // And the hourly reconcile follows the host: added here it starts without
      // a restart, and cleared here it stops rather than dialling an address
      // nobody has configured. Boot is the only other place it is started.
      const { startCompanionReconcile } = await import("./companion-reconcile.js");
      startCompanionReconcile(this.getCompanionTarget() !== null);
    }

    if (id === "planning-center") {
      const on = await this.reconcilePco();
      // Restart auto-refresh with the (possibly updated) interval.
      stageController.startAutoRefresh(this.getPcoRefreshIntervalMs());
      // Validate against PCO and, if it accepts, load the lineup so the kiosk
      // updates immediately. A failure reports an error status but never fails
      // the save — the credentials are already persisted either way.
      //
      // Deliberately NOT awaited. The credentials are already on disk by the time
      // we get here, so everything below is catch-up work for other surfaces, not
      // part of saving. Awaiting it made the save's HTTP response wait on a full
      // PCO lineup fetch — service types, plans, items, team positions — which on
      // a cold cache outruns the renderer's 15s request timeout. The browser then
      // aborted a save that had ALREADY SUCCEEDED, the settings form never got the
      // state back to re-seed from, and "Unsaved changes" stayed on screen telling
      // the operator to save credentials that were sitting safely in secrets.bin.
      // Saving one thing must not be able to fail on how long a different thing
      // takes.
      if (on) this.verifyPcoThenRefresh();
    }

    await this.applyIntegration(id);

    this.broadcastStates();
    return this.states.get(id)!;
  }

  async setEnabled(id: string, enabled: boolean): Promise<IntegrationState> {
    console.log(`[integration-manager] setEnabled ${scrub(id)} → ${scrub(enabled)}`);
    const state = this.states.get(id);
    if (!state) throw new Error(`Unknown integration: ${id}`);

    // Merged inside the write queue, for the reason spelled out in the config
    // save above: a nested spread built from a load() outside the queue is a
    // read-modify-write, and two integrations toggled at once lose one of them.
    await settingsStore.patchIntegrationEnabled(id, enabled);
    // After the save, so a failed one leaves the switch the disk has. Read again,
    // not the row read above: the row may have moved while the save was out.
    this.states.set(id, { ...(this.states.get(id) ?? state), enabled });

    if (id === "wireless") {
      // Master toggle: re-apply connections without reloading from disk.
      await wirelessManager.reapply();
      this.refreshWirelessSummary();
    }

    // Both ways: off clears the credentials, and on has to load them again, or the
    // tile's Test (which reads the stored credentials itself) passes while every
    // read still answers "PCO not configured" until a restart.
    if (id === "planning-center" && (await this.reconcilePco())) this.verifyPcoThenRefresh();

    await this.applyIntegration(id);

    this.broadcastStates();
    return this.states.get(id)!;
  }

  async test(id: string): Promise<{ ok: boolean; message?: string }> {
    console.log(`[integration-manager] test ${scrub(id)}`);
    const state = this.states.get(id);
    if (!state) throw new Error(`Unknown integration: ${id}`);

    try {
      if (id === "planning-center") {
        const appId = await this.getPcoAppId();
        const secret = await this.getPcoSecret();
        if (!appId || !secret) {
          return { ok: false, message: "App ID and Secret are required" };
        }
        // Test by listing service types — minimal request.
        const { pcoService } = await import("./pco-service.js");
        const types = await pcoService.listServiceTypes(appId, secret);
        const msg = `Connected — found ${types.length} service type(s)`;
        this.setConnectionState("planning-center", "connected", msg);
        this.broadcastStates();
        return { ok: true, message: msg };
      }

      if (id === "wireless") {
        const connections = wirelessManager.listConnections();
        const connected = connections.filter((c) => c.connection === "connected").length;
        return {
          ok: true,
          message: `${connected} of ${connections.length} connection(s) connected`,
        };
      }

      if (id === "companion") {
        const n = this.companionClients;
        // Companion can't resolve DNS — report the raw LAN IP URL.
        const url = stageController.getState().lanUrl ?? stageController.getState().remoteUrl;
        const inbound =
          n > 0
            ? `${n} Companion client(s) connected`
            : `No clients yet — point Companion at ${url ?? "this server's LAN address"}`;

        // Two directions, two answers, and the row must not read "connected"
        // because only one of them worked. With no host set there is nothing
        // outbound to test and the inbound count is the whole answer, exactly as
        // before this integration gained config.
        if (!this.getCompanionTarget()) {
          // Through the composition, not around it. Writing the row directly
          // here is what erased the health and the last Test's reason, and this
          // was the third of three writers.
          this.setCompanionOutbound(null);
          return { ok: true, message: inbound };
        }

        const outbound = await companionApi.testConnection();
        // Test forced a fresh export, so this reads what Companion says NOW —
        // which is the moment an operator wants to be told a cue's button has
        // moved. No second fetch: it reads the cache Test just filled.
        // A pass whose writes failed is carried into the row's message rather
        // than logged away: Test is where an operator looks to find out whether
        // this integration works, and "connected" over a rules file that could
        // not be written is the answer that costs a Sunday.
        let unsaved = 0;
        if (outbound.ok) {
          const { runCompanionReconcile } = await import("./companion-reconcile.js");
          unsaved = (await runCompanionReconcile())?.failed.length ?? 0;
        }
        // What the OUTBOUND half found, without the inbound count: the count is
        // the other slot and applyCompanionRow puts the two together. Repeating
        // it here would print it twice on the row.
        const said =
          (outbound.ok ? outbound.message : `Cannot reach Companion: ${outbound.message}`) +
          (unsaved > 0 ? ` ${unsaved} command status(es) could not be saved.` : "");
        this.setCompanionOutbound(said, { failed: !outbound.ok });
        // The RETURNED message keeps both halves. It is the Test button's own
        // one-shot answer in the dialog footer, which composes nothing.
        return { ok: outbound.ok, message: `${inbound}. ${said}` };
      }

      if (id === "propresenter") {
        const { host, port } = this.getPropresenterTarget();
        if (!host || !port) {
          return { ok: false, message: "Host and Port are required" };
        }
        return this.reportTest("propresenter", await propresenterService.test(host, port));
      }

      if (id === "prodcom") {
        const { host, port } = this.getProdcomTarget();
        if (!host || !port) {
          return { ok: false, message: "Host and Port are required" };
        }
        const secrets = await secretsStore.getSecrets("prodcom");
        return this.reportTest("prodcom", await prodcomService.test(host, port, secrets.apiKey ?? null));
      }

      if (id === "smaart") {
        const { host, port } = this.getSmaartTarget();
        if (!host || !port) {
          return { ok: false, message: "Host and Port are required" };
        }
        const secrets = await secretsStore.getSecrets("smaart");
        return this.reportTest("smaart", await smaartService.test(host, port, secrets.password ?? null));
      }

      if (id === "qsys") {
        const { host, port } = this.getQsysTarget();
        if (!host || !port) {
          return { ok: false, message: "Host and Port are required" };
        }
        const secrets = await secretsStore.getSecrets("qsys");
        const result = await qsysService.test(this.qsysSettings(host, port), secrets.password ?? null);
        const said = qsysTestMessage(result);
        // The row's badge already says "Connected", so it gets the message without it.
        return this.reportTest("qsys", { ok: said.ok, message: said.message }, said.rowMessage);
      }

      if (id === "obs") {
        const { host, port } = this.getObsTarget();
        if (!host || !port) {
          return { ok: false, message: "Host and Port are required" };
        }
        const secrets = await secretsStore.getSecrets("obs");
        return this.reportTest("obs", await obsService.test(host, port, secrets.password ?? null));
      }

      if (id === "reaper") {
        const { host, port } = this.getReaperTarget();
        if (!host || !port) {
          return { ok: false, message: "Host and Port are required" };
        }
        return this.reportTest("reaper", await reaperService.test(host, port));
      }

      if (id === "pvp") {
        const { host, port, https } = this.getPvpTarget();
        if (!host || !port) {
          return {
            ok: false,
            message: "Host and Port are required. The port is the one in PVP's Preferences → Network → Network API.",
          };
        }
        const secrets = await secretsStore.getSecrets("pvp");
        return this.reportTest("pvp", await pvpService.test(host, port, https, secrets.token ?? null));
      }

      if (id === "scores") {
        return this.reportTest("scores", await scoresService.test());
      }

      if (id === "resi") {
        const { username, password } = await this.getResiConfig();
        if (!username || !password) {
          return { ok: false, message: "Resi email and password are required" };
        }
        return this.reportTest("resi", await resiService.test(username, password));
      }

      if (id === "youtube") {
        return this.reportTest("youtube", await youtubeService.test(await this.getYouTubeConfig()));
      }

      if (id === "sensource") {
        const cfg = await this.getSensourceConfig();
        if (!hasSensourceCredentials(cfg)) {
          return { ok: false, message: "Client ID and Secret (or a static token) are required" };
        }
        return this.reportTest("sensource", await sensourceService.test(cfg));
      }

      if (id === "ross-tsl") {
        const { host, port } = this.getRossTslConfig();
        if (!host || !port) {
          return { ok: false, message: "Switcher Host and TSL Port are required" };
        }
        return this.reportTest("ross-tsl", await tslService.test(host, port));
      }

      if (id === "video") {
        // This used to be a SECOND mapping
        // from RelayStatus to a message, alongside relay-lifecycle.ts's own
        // relayConnectionState() — the one place that mapping is supposed
        // to live. Reusing it here means "starting"/"downloading" answer
        // with exactly the same wording the connection row and the Video
        // feeds page's own status line already show, rather than a
        // separate hardcoded "not running" that collapsed every non-
        // running, non-failing state into one generic line.
        const relay = (await videoService.state()).relay;
        const { state, message } = relayConnectionState(relay);
        if (state === "connected") return { ok: true, message: message ?? "MediaMTX" };
        return { ok: false, message: message ?? "The video relay is not running." };
      }

      return { ok: false, message: `No test available for integration: ${id}` };
    } catch (err) {
      const msg = errorMessage(err);
      // The video row is driven ONLY by video-service's own relay-status
      // publish (relayStatusListener, wired to relayLifecycle.handleRelayStatus
      // in relay-lifecycle.ts) — the branch above never writes it even on a
      // real "not running"/"failing" answer, relying entirely on that publish
      // to keep the row true. A throw here (videoService.state() failing to
      // read the feed store, say) is not necessarily a relay problem, and
      // writing "error" would break that invariant: the dedup in
      // publishOnce() (video-service.ts) only re-fires the listener when the
      // relay status itself changes, so a row wrongly set here could stay
      // wrong for hours. Test still answers the caller with the failure; it
      // just never touches the row for id === "video".
      if (id !== "video") this.setConnectionState(id, "error", msg);
      this.broadcastStates();
      return { ok: false, message: msg };
    }
  }

  // ── Internals ─────────────────────────────────────────────────────────

  /** Put a Test's answer on the integration's row, and hand it back to the caller. */
  /** `rowMessage` replaces the Test answer on the card's row, when the two read differently. */
  private reportTest<T extends { ok: boolean; message?: string }>(id: string, result: T, rowMessage?: string): T {
    this.setConnectionState(id, result.ok ? "connected" : "error", rowMessage ?? result.message ?? null);
    this.broadcastStates();
    return result;
  }

  private setConnectionState(
    id: string,
    connection: IntegrationState["connection"],
    message: string | null,
  ): void {
    const state = this.states.get(id);
    if (state) {
      this.states.set(id, { ...state, connection, message });
    }
  }

  private getPcoRefreshIntervalMs(): number {
    const state = this.states.get("planning-center");
    const min = positiveConfigNumber(state?.config["refreshIntervalMin"]) ?? 60;
    return min * 60 * 1000;
  }

  private getPropresenterTarget(): { host: string | null; port: number | null; pollMs: number | null } {
    const cfg = this.states.get("propresenter")?.config ?? {};
    return { ...hostPortOf(cfg, null), pollMs: positiveConfigNumber(cfg.pollMs) };
  }

  /** Start/stop the ProPresenter poller to match enabled + configured state. */
  private applyPropresenter(): void {
    // Reflect live reachability on the Integrations card badge. Idempotent —
    // setting the same listener again just overwrites it.
    propresenterService.setConnectionListener((state, message) => {
      this.setConnectionState("propresenter", state, message);
      this.broadcastStates();
    });

    const enabled = this.states.get("propresenter")?.enabled ?? false;
    const { host, port, pollMs } = this.getPropresenterTarget();
    // WHERE, on every pass, from whatever the settings now say — before the
    // enablement branch and outside it. Both disable paths below skip straight
    // to stop(), and while stop() also set the target the old address survived a
    // save that changed it: the rule editor then read macros off the machine the
    // operator had just stopped using. See ProPresenterService.setTarget.
    propresenterService.setTarget(host, port, pollMs ?? undefined);
    if (enabled && host && port) {
      // start() opens the status stream; the listener flips this to
      // connected/error once it is up, or once the fallback poll answers.
      //
      // ONLY when something is actually being started. Every other applier in
      // this file hands off to a configure() that restarts unconditionally, so
      // the service always reports again and this optimistic write is always
      // taken back. ProPresenter deliberately does not re-dial an unchanged
      // target, so on an ordinary settings save nothing takes it back and the
      // row reads "Connecting to h:p" over a live stream until it next drops.
      // The same two lines are in ProPresenterManager.apply for the extras.
      if (!propresenterService.isRunning) {
        this.setConnectionState("propresenter", "connecting", `Connecting to ${host}:${port}`);
      }
      propresenterService.start();
    } else {
      propresenterService.stop();
      this.setConnectionState("propresenter", "disconnected", null);
    }

    // Extra ProPresenter instances (additional auditoriums) — only while enabled.
    const cfg = this.states.get("propresenter")?.config ?? {};
    const defaultName = typeof cfg.name === "string" ? cfg.name : null;
    propresenterManager.apply(defaultName, enabled ? parsePropInstances(cfg.instances) : []);
  }

  /**
   * Where to dial Companion, or null when the operator has not said.
   *
   * PUBLIC, unlike every other target getter here, because companion-api reads
   * it — and it returns null rather than a default host, so the outbound half
   * stays switched off until somebody turns it on. The PORT defaults, because
   * Companion's is always 8000 unless it was changed, and a blank port with a
   * filled-in host is a form half-completed rather than a decision.
   */
  getCompanionTarget(): { host: string; port: number } | null {
    const { host, port } = hostPortOf(this.states.get("companion")?.config ?? {}, DEFAULT_COMPANION_PORT);
    return host && port ? { host, port } : null;
  }

  private getProdcomTarget(): { host: string | null; port: number | null } {
    return prodcomTarget(this.configOf("prodcom"));
  }

  /** Start/stop the ProdCom transcript stream to match enabled + configured state. */
  private async applyProdcom(): Promise<void> {
    // Before the enable check and outside configure(): this decides what leaves
    // the server, not what it connects to, so it applies to a stopped service
    // too and must not drag the stream through a reconnect.
    prodcomService.setRedactSensitive(prodcomRedactionOn(this.states.get("prodcom")?.config));

    await this.applyService("prodcom", prodcomService, async () => {
      const { host, port } = this.getProdcomTarget();
      if (!host || !port) return null;
      const secrets = await secretsStore.getSecrets("prodcom");
      return {
        connecting: `Connecting ${host}:${port}`,
        start: () => prodcomService.configure(host, port, secrets.apiKey ?? null),
      };
    });
  }

  /** Smaart's standard API port is the default when only a host is given. */
  private getSmaartTarget(): { host: string | null; port: number | null } {
    return smaartTarget(this.configOf("smaart"));
  }

  /** Start/stop the Smaart SPL connection to match enabled + configured state. */
  private async applySmaart(): Promise<void> {
    await this.applyService("smaart", smaartService, async () => {
      const { host, port } = this.getSmaartTarget();
      if (!host || !port) return null;
      const secrets = await secretsStore.getSecrets("smaart");
      return {
        connecting: `Connecting ${host}:${port}`,
        start: () => smaartService.configure(host, port, secrets.password ?? null),
      };
    });
  }

  /** The Core's standard QRC port is the default when only a host is given. */
  private getQsysTarget(): { host: string | null; port: number | null } {
    return qsysTarget(this.configOf("qsys"));
  }

  /** Everything QsysService is handed, off the integration's config. */
  private qsysSettings(host: string, port: number): QsysSettings {
    const cfg = this.configOf("qsys");
    return {
      host,
      port,
      user: typeof cfg.user === "string" ? cfg.user.trim() : "",
      enabled: this.states.get("qsys")?.enabled ?? false,
      ...qsysRates(cfg),
    };
  }

  /** Start/stop the Q-SYS Core connection to match enabled + configured state. */
  private async applyQsys(): Promise<void> {
    await this.applyService("qsys", qsysService, async () => {
      const { host, port } = this.getQsysTarget();
      if (!host || !port) return null;
      const secrets = await secretsStore.getSecrets("qsys");
      const settings = this.qsysSettings(host, port);
      return {
        connecting: `Connecting ${host}:${port}`,
        start: () => qsysService.configure(settings, secrets.password ?? null),
      };
    });
  }

  /** A host/port target off an integration's config: see {@link hostPortOf}. */
  private hostPort(
    id: ConnectionManagedId,
    defaultPort: number | null,
  ): { host: string | null; port: number | null } {
    return hostPortOf(this.configOf(id), defaultPort);
  }

  /** One connection-managed integration's config as the state holds it. */
  private configOf(id: ConnectionManagedId): Record<string, unknown> {
    return this.states.get(id)?.config ?? {};
  }

  /** obs-websocket's standard port: see integration-targets.ts. */
  private getObsTarget() {
    return obsTarget(this.configOf("obs"));
  }

  /** REAPER's suggested web-interface port. */
  private getReaperTarget() {
    return this.hostPort("reaper", 8080);
  }

  /** PVP's target, port required: see pvpTarget in integration-targets.ts. */
  private getPvpTarget() {
    return pvpTarget(this.configOf("pvp"));
  }

  /**
   * The Image Duration default, from the card's own config.
   *
   * An unset field resolves to the descriptor's own default (20s) — that is the
   * ordinary, unconfigured case and not worth a log line. pvpService.configure()
   * is where an operator-entered value OUTSIDE 1-3600s gets caught and logged;
   * this only has to resolve "nothing saved yet" the way sensource's poll
   * interval does.
   */
  private getPvpImageDurationSec(): number {
    const raw = this.states.get("pvp")?.config.imageDurationSec;
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    // A non-empty string is handed on as parsed, NaN included: "abc" is an
    // operator's typo, and configure() is where a value it cannot use gets
    // logged and replaced. Resolving it to the default here would hide the
    // typo behind a working default — the one class of bad input with no line
    // in the log.
    if (typeof raw === "string" && raw.trim()) return parseInt(raw, 10);
    return 20;
  }

  /** Start/stop the ProVideoPlayer poll to match enabled + configured state. */
  private async applyPvp(): Promise<void> {
    await this.applyService("pvp", pvpService, async () => {
      const { host, port, https } = this.getPvpTarget();
      if (!host || !port) return null;
      // The state map holds secrets MASKED, so anything that dials has to read
      // the real value back out of the secrets store.
      const secrets = await secretsStore.getSecrets("pvp");
      const imageDurationSec = this.getPvpImageDurationSec();
      return {
        connecting: `Connecting ${host}:${port}`,
        start: () => pvpService.configure(host, port, https, secrets.token ?? null, imageDurationSec),
      };
    });
  }

  /** Start/stop the REAPER web-interface poll to match enabled + configured state. */
  private async applyReaper(): Promise<void> {
    await this.applyService("reaper", reaperService, () => {
      const { host, port } = this.getReaperTarget();
      return host && port
        ? { connecting: `Connecting ${host}:${port}`, start: () => reaperService.configure(host, port) }
        : null;
    });
  }

  /**
   * Re-apply the scores poll after the followed teams changed.
   *
   * Public because the favourites live in their own store rather than in
   * `integrationConfigs`, so saving them does not go through setConfig. It must
   * still go through the applier and not straight to `configure()`: the applier
   * is what honours the integration's ENABLED flag, and calling configure()
   * directly would start polling ESPN for an operator who had deliberately
   * switched the integration off.
   */
  /**
   * Channels announcing a change to a list that IS an integration's setup, and
   * what each one has to re-derive.
   *
   * A table rather than four identical `if` clauses, and it is not only tidying:
   * scores was the ONE out-of-band integration wired by an explicit call from
   * its route instead of by this broadcast, so a second writer of setFavourites
   * that forgot `refreshScores()` would leave the poller stopped with the panel
   * saying it was following teams. The store now announces the change like the
   * other three, and this is where all four are answered.
   */
  private get setupListRefreshers(): Record<string, () => void | Promise<void>> {
    return {
      "wireless:connections-changed": () => this.refreshWirelessSummary(),
      "osc:targets-changed": () => this.refreshOscSummary(),
      "rosstalk:targets-changed": () => this.refreshRossTalkSummary(),
      "scores:favourites-changed": () => this.applyScores(),
    };
  }

  /**
   * One of those lists changed: re-derive, then send the states frame.
   *
   * Both halves matter. The summary is the badge ("2 of 3 target(s)"), which
   * only init and the master toggle used to refresh; the broadcast is what
   * carries `configured`, which follows the list length, so adding the first
   * receiver or target has to reach the page that is showing "Not set up".
   * Unconditional rather than change-gated: adding a target that is switched off
   * moves `configured` without moving the badge at all.
   *
   * The frame goes out AFTER the refresh, including for the async one, so the
   * badge and `configured` in it agree. The catch is the top of this chain —
   * a broadcast listener has no caller to hand a failure back to — so it says so
   * on the tagged line, and the frame still goes out.
   */
  private onSetupListChanged(channel: string): void {
    const refresh = this.setupListRefreshers[channel];
    if (!refresh) return;
    void (async () => {
      try {
        await refresh();
      } catch (err) {
        console.warn(
          `[integration-manager] ${scrub(channel)} refresh failed: ${scrubCause(errorMessage(err))}`,
        );
      }
      this.broadcastStates();
    })();
  }

  async refreshScores(): Promise<void> {
    await this.applyScores();
    // The followed-teams list IS scores' setup, so `configured` just changed and
    // the panel is holding a cached copy. applyService only broadcasts when the
    // service's own connection listener fires, which it does not when scores is
    // switched off — the case where the card is sitting in "Not set up".
    this.broadcastStates();
  }

  /**
   * Start/stop the ESPN scores poll to match enabled + configured state.
   *
   * "Configured" here means at least one followed team, so the store is loaded
   * first — an empty favourites list must read as not-configured rather than as
   * a poller with nothing to ask about.
   */
  private async applyScores(): Promise<void> {
    await scoresStore.init();
    await this.applyService("scores", scoresService, () => {
      const favourites = scoresStore.get().favourites;
      return favourites.length > 0
        ? {
            connecting: `Following ${favourites.length} team(s)`,
            start: () => scoresService.configure(favourites),
          }
        : null;
    });
  }

  /** Start/stop the Resi encoder-status poll to match enabled + configured state. */
  private async applyResi(): Promise<void> {
    await this.applyService("resi", resiService, async () => {
      const { username, password, encoderIds } = await this.getResiConfig();
      return username && password
        ? { connecting: "Signing in to Resi", start: () => resiService.configure(username, password, encoderIds) }
        : null;
    });
  }

  /** Start/stop the YouTube poll to match enabled + configured state. */
  private async applyYouTube(): Promise<void> {
    await this.applyService("youtube", youtubeService, async () => {
      const cfg = await this.getYouTubeConfig();
      return configComplete(cfg)
        ? { connecting: "Connecting to YouTube", start: () => youtubeService.configure(cfg) }
        : null;
    });
  }

  /**
   * The video relay: no host/config to read, unlike every applyService()
   * caller above — its start/stop sequence is relay-lifecycle.ts's own
   * (the download, the port check, the config file, the supervisor), driven
   * from `enabled` alone. It runs only once at least one pull/push feed
   * exists, which relay-lifecycle.ts decides for itself on every feed
   * change (video-service.ts's own feedsChangedListener hook) — nothing
   * here re-checks that.
   *
   * setEnabled() itself returns at once — the whole start sequence,
   * including a first-ever download, runs in the background and reports
   * through the connection listener above. NOT awaited, unlike every other
   * applier: awaiting it here used to make init() (boot) wait up to five
   * minutes for a download, a throwing ensureBinary fail boot entirely, and
   * the switch's own HTTP request (this same call, from setEnabled() below)
   * outlive the renderer's 15 s timeout.
   */
  private applyVideo(): void {
    relayLifecycle.setConnectionListener((state, message) => {
      this.setConnectionState("video", state, message);
      this.broadcastStates();
    });
    const enabled = this.states.get("video")?.enabled === true;
    videoService.setVideoEnabled(enabled);
    relayLifecycle.setEnabled(enabled);
  }

  /** Start/stop the OBS connection to match enabled + configured state. */
  private async applyObs(): Promise<void> {
    await this.applyService("obs", obsService, async () => {
      const { host, port } = this.getObsTarget();
      if (!host || !port) return null;
      const secrets = await secretsStore.getSecrets("obs");
      return {
        connecting: `Connecting ${host}:${port}`,
        start: () => obsService.configure(host, port, secrets.password ?? null),
      };
    });
  }

  /**
   * Resi's credentials, with the real password.
   *
   * The state map holds secrets MASKED — `password` there is literally "••••" —
   * so anything that talks to Resi must merge in secretsStore. Reading the state
   * value shipped once and could not fail a stub, because a stub accepts any
   * password; the real API answers 401.
   */
  private async getResiConfig(): Promise<{ username: string; password: string; encoderIds: string[] }> {
    const cfg = this.states.get("resi")?.config ?? {};
    const secrets = await secretsStore.getSecrets("resi");
    return {
      username: String(cfg.username ?? "").trim(),
      password: secrets.password ?? "",
      // Comma or whitespace separated, because it is a text field an operator
      // pastes ids into, not a picker.
      encoderIds: String(cfg.encoderIds ?? "").split(/[\s,]+/).filter(Boolean),
    };
  }

  /** YouTube's config, with the real key and OAuth secrets. Same masking rule as
   *  Resi above. */
  private async getYouTubeConfig(): Promise<YouTubeConfig> {
    const cfg = this.states.get("youtube")?.config ?? {};
    const secrets = await secretsStore.getSecrets("youtube");
    const mode = cfg.mode === "oauth" ? "oauth" : "key";
    return {
      mode,
      apiKey: secrets.apiKey ?? "",
      channel: String(cfg.channel ?? "").trim(),
      clientId: String(cfg.clientId ?? "").trim(),
      clientSecret: secrets.clientSecret ?? "",
      refreshToken: secrets.refreshToken ?? "",
    };
  }

  /**
   * What `POST /api/integrations/youtube/connect` needs to start a device-flow
   * attempt: the saved mode and OAuth client, never the browser's — the whole
   * point of the button is that it uses what Save already put on disk.
   */
  async getYouTubeConnectContext(): Promise<{ mode: YouTubeMode; clientId: string; clientSecret: string }> {
    const cfg = await this.getYouTubeConfig();
    return { mode: cfg.mode, clientId: cfg.clientId, clientSecret: cfg.clientSecret };
  }

  /**
   * Whether a refresh token is on file right now, and the channel title beside
   * it — read from storage rather than from youtube-connect's own memory, so a
   * token pasted by hand into the disclosure also reads as connected.
   */
  async getYouTubeConnectionInfo(): Promise<{ connected: boolean; channelTitle: string | null }> {
    const secrets = await secretsStore.getSecrets("youtube");
    const cfg = this.states.get("youtube")?.config ?? {};
    return {
      connected: hasSecretValue(secrets.refreshToken),
      channelTitle: typeof cfg.channelTitle === "string" && cfg.channelTitle ? cfg.channelTitle : null,
    };
  }

  /**
   * Store a device-flow result and confirm it works. The refresh token rides
   * through `setConfig`'s ordinary secret path — it is in SECRET_KEYS for
   * "youtube" — so it lands in secrets.bin exactly like a pasted one; the
   * channel title is plain config beside it. `test()` then runs so the card
   * turns green without waiting for the next poll.
   */
  async saveYouTubeConnection(refreshToken: string, channelTitle: string): Promise<void> {
    await this.setConfig("youtube", { refreshToken, channelTitle });
    await this.test("youtube");
  }

  /** Resolve the SenSource config from non-secret state + the secrets store. */
  private async getSensourceConfig(): Promise<SenSourceConfig> {
    const cfg = this.states.get("sensource")?.config ?? {};
    const secrets = await secretsStore.getSecrets("sensource");
    const resolvedPollSeconds = positiveConfigNumber(cfg.pollSeconds) ?? SENSOURCE_DEFAULT_POLL_SECONDS;
    return {
      clientId: typeof cfg.clientId === "string" && cfg.clientId.trim() ? cfg.clientId.trim() : null,
      clientSecret: secrets.clientSecret || null,
      apiToken: secrets.apiToken || null,
      pollSeconds: resolvedPollSeconds,
      // Unset falls back to the Vea interval ABOVE, not a constant of its own —
      // see the field's doc comment on SenSourceConfig. Every existing Vea
      // integration already has an attendance figure, so a fixed fallback faster
      // than an operator's own pollSeconds would have raised their request
      // volume the moment this shipped, for anyone who never opened this card.
      attendancePollSeconds: positiveConfigNumber(cfg.attendancePollSeconds) ?? resolvedPollSeconds,
      locationId:
        typeof cfg.locationId === "string" && cfg.locationId.trim() ? cfg.locationId.trim() : null,
      zoneIds: Array.isArray(cfg.zoneIds) ? cfg.zoneIds.filter((z): z is string => typeof z === "string") : [],
      // Out of the encrypted store, never out of `cfg` — the state map holds it
      // MASKED ("••••"), the same rule Resi and YouTube above carry. Reading the
      // state value would send the mask to SafeSpace as a space id.
      safeSpaceId: secrets.safeSpaceId?.trim() || null,
      // Switched ON but with no id is a REAL state, and a distinct one: the id
      // does not travel in a config snapshot, so a restore lands here. Falling
      // back to Vea is right; doing it quietly is not. `|| !!secrets.safeSpaceId`
      // keeps the invariant "an id implies enabled" true even on a box whose
      // marker never got written.
      safeSpaceEnabled: cfg[SAFESPACE_ENABLED_KEY] === true || !!secrets.safeSpaceId,
      safeSpacePollSeconds: positiveConfigNumber(cfg.safeSpacePollSeconds) ?? SAFESPACE_DEFAULT_POLL_SECONDS,
    };
  }

  /** The SenSource config, for a picker that needs to sign in: refused when no
   *  credentials are saved yet. */
  private async getCredentialedSensourceConfig(): Promise<SenSourceConfig> {
    const cfg = await this.getSensourceConfig();
    if (!hasSensourceCredentials(cfg)) throw new Error("Enter and save SenSource credentials first");
    return cfg;
  }

  /** List Vea locations for the settings picker (uses the saved credentials). */
  async getSensourceLocations(): Promise<{ locationId: string; name: string }[]> {
    return sensourceService.listLocationsWith(await this.getCredentialedSensourceConfig());
  }

  /** List Vea zones for the settings picker — the reliable scoping mechanism
   *  (the API has no working server-side location/zone filter). */
  async getSensourceZones(): Promise<{ zoneId: string; name: string; locationId: string | null }[]> {
    return sensourceService.listZonesWith(await this.getCredentialedSensourceConfig());
  }

  /** Start/stop the SenSource poller to match enabled + credentialed state. */
  private async applySensource(): Promise<void> {
    await this.applyService("sensource", sensourceService, async () => {
      const cfg = await this.getSensourceConfig();
      return hasSensourceCredentials(cfg)
        ? { connecting: "Authenticating with SenSource Vea", start: () => sensourceService.configure(cfg) }
        : null;
    });
  }

  /** Resolve the Ross TSL config (host/port + the feed→display-index mappings). */
  private getRossTslConfig(): { host: string | null; port: number | null; feeds: TslFeed[] } {
    const cfg = this.states.get("ross-tsl")?.config ?? {};
    const feeds = Array.isArray(cfg.feeds) ? (cfg.feeds as TslFeed[]) : [];
    return { ...hostPortOf(cfg, null), feeds };
  }

  /** Start/stop the Ross TSL sender to match enabled + configured state. */
  private async applyRossTsl(): Promise<void> {
    await this.applyService("ross-tsl", tslService, () => {
      const { host, port, feeds } = this.getRossTslConfig();
      return host && port
        ? { connecting: `Connecting ${host}:${port}`, start: () => tslService.configure(host, port, feeds) }
        : null;
    });
  }

  private async getPcoAppId(): Promise<string | null> {
    const settings = await settingsStore.load();
    return String(settings.integrationConfigs?.["planning-center"]?.appId ?? "") || null;
  }

  private async getPcoSecret(): Promise<string | null> {
    const secrets = await secretsStore.getSecrets("planning-center");
    return secrets.secret || null;
  }

  private async applyPcoCredentials(): Promise<void> {
    const appId = await this.getPcoAppId();
    const secret = await this.getPcoSecret();
    const settings = await settingsStore.load();
    const target = settings.integrationConfigs?.["planning-center"]?.countdownTarget === "service-time" ? "service-time" : "plan-start";
    stageController.setPcoCredentials(appId, secret, target);

    if (!appId || !secret) {
      this.setConnectionState("planning-center", "disconnected", null);
      return;
    }
    // Credentials being PRESENT is not the same as them being VALID. This used to
    // report "connected" on any non-empty pair, so a revoked or mistyped token
    // showed a green badge while every refresh failed with "PCO auth failed" —
    // the panel and the app disagreed and the panel was the convincing one.
    // Ask PCO instead. Unlike the other integrations there is no socket whose
    // success speaks for itself: PCO is stateless HTTPS, so a request IS the check.
    this.setConnectionState("planning-center", "connecting", "Checking credentials…");
  }

  /**
   * Puts the stage controller in step with Planning Center's switch as saved: on
   * loads the stored credentials, off clears them. The switch is read from disk,
   * not taken from the caller, and calls run one at a time, so an off that lands
   * while an on is still loading has the last word, and a restart with it off
   * comes back off.
   *
   * @returns whether it is on, so the caller can decide whether to check it.
   */
  private reconcilePco(): Promise<boolean> {
    return this.onPcoQueue(async (on) => {
      if (on) {
        await this.applyPcoCredentials();
      } else {
        stageController.setPcoCredentials(null, null);
        this.setConnectionState("planning-center", "disconnected", null);
      }
      return on;
    });
  }

  /**
   * Boot's Planning Center step: apply the stored credentials if it is switched on.
   * This leaves the badge on "connecting" and kicks the real check off in the
   * background — startup must not block on a round-trip to PCO over the internet
   * (a slow or down link would delay every display coming up). Its own method so a
   * test can run it; init() cannot be run in one.
   */
  private async startPco(): Promise<void> {
    if (await this.reconcilePco()) void this.verifyPcoCredentials();
  }

  /**
   * Run `work` on the Planning Center queue, after every reconcile queued before it,
   * with the switch as saved on disk at that moment.
   */
  private onPcoQueue<T>(work: (on: boolean) => Promise<T>): Promise<T> {
    return this.pcoReconcile.enqueue(async () => {
      const settings = await settingsStore.load();
      return work(enabledFor(PCO_DESCRIPTOR, settings.integrationEnabled));
    });
  }

  // Background: the caller has already answered. verifyPcoCredentials() puts its own
  // failure on the tile and starts the refresh, so this only says the check was wanted.
  private verifyPcoThenRefresh(): void {
    void this.verifyPcoCredentials({ refresh: true });
  }

  /**
   * Ask PCO whether the stored credentials actually work and report the truth.
   * Never throws — a failure is a reported state, not an exception, so it can be
   * called at startup without risking init.
   *
   * The request runs off the queue (a save must not wait on PCO), but what it
   * found lands on it, and only while Planning Center is still switched on: an off
   * that landed while PCO was answering has the last word, so the tile is not put
   * back to "connected" and nothing is started for an integration that is off.
   *
   * @returns true when PCO accepted the credentials and they were acted on.
   */
  private async verifyPcoCredentials(opts: { refresh?: boolean } = {}): Promise<boolean> {
    const appId = await this.getPcoAppId();
    const secret = await this.getPcoSecret();
    if (!appId || !secret) {
      this.setConnectionState("planning-center", "disconnected", null);
      this.broadcastStates();
      return false;
    }
    let answer: { ok: true; types: number } | { ok: false; message: string };
    try {
      const { pcoService } = await import("./pco-service.js");
      answer = { ok: true, types: (await pcoService.listServiceTypes(appId, secret)).length };
    } catch (err) {
      answer = { ok: false, message: errorMessage(err) };
    }
    const landed = this.onPcoQueue(async (on) => {
      if (!on) {
        console.log("[integration-manager] Planning Center's credential check answered after it was switched off; ignored");
        return false;
      }
      if (!answer.ok) {
        console.warn(`[integration-manager] PCO credential check failed: ${scrubCause(answer.message)}`);
        this.setConnectionState("planning-center", "error", replyText(answer.message));
        this.broadcastStates();
        return false;
      }
      this.setConnectionState("planning-center", "connected", `Connected — ${answer.types} service type(s)`);
      this.broadcastStates();
      // The poller backs off for five minutes after an auth failure, so without
      // this, fixing the credentials would leave the countdown frozen until the
      // backoff ran out. start() on a running poller polls at once with the new
      // credentials; a tick still waiting on the old ones is dropped, never a
      // second poll chain. Awaited here, on the queue, so an off cannot land
      // between the check and the start.
      try {
        const { livePoller } = await import("./live-poller.js");
        livePoller.start();
      } catch (err) {
        console.error("[integration-manager] could not restart the live poller:", scrubError(err));
        // Said on the tile too: the credentials work, and a tile that reads "connected" over a poller that is not running is wrong.
        this.setConnectionState("planning-center", "error", `Credentials work, but the live poller could not start: ${scrub(replyText(errorMessage(err)))}`);
        this.broadcastStates();
        return false;
      }
      // Started, not awaited: a full lineup fetch must not hold the queue a save waits on.
      if (opts.refresh) {
        void stageController.refresh().catch((err: unknown) => {
          console.error("[integration-manager] Planning Center refresh after its check failed", scrubError(err));
        });
      }
      return true;
    });
    try {
      return await landed;
    } catch (err) {
      // The queue could not run it (the saved switch would not load), and both callers `void` this:
      // the tile says so instead of staying at "connecting", and nothing is left unhandled.
      const message = errorMessage(err);
      console.warn(`[integration-manager] Planning Center's credential check could not be applied: ${scrubCause(message)}`);
      this.setConnectionState("planning-center", "error", replyText(message));
      this.broadcastStates();
      return false;
    }
  }

  /**
   * Refresh the master wireless IntegrationState to reflect an aggregated
   * summary of all connections managed by WirelessManager.
   */
  private refreshWirelessSummary(): void {
    const connections = wirelessManager.listConnections();
    const connected = connections.filter((c) => c.connection === "connected").length;
    if (connected > 0) {
      this.setConnectionState(
        "wireless",
        "connected",
        `${connected} of ${connections.length} connection(s) connected`,
      );
    } else {
      this.setConnectionState("wireless", "disconnected", null);
    }
  }

  /**
   * Reflect the RossTalk targets on the master "rosstalk" row. Unlike OSC this is
   * TCP, so "connected" here means a socket is genuinely open — and the message
   * carries simulate mode, because a connected badge would otherwise imply commands
   * are reaching the device when they are being swallowed.
   */
  refreshRossTalkSummary(): void {
    const targets = rosstalkManager.listTargets();
    const enabled = targets.filter((t) => t.enabled);
    const connected = enabled.filter((t) => t.connection === "connected").length;
    const sim = rosstalkManager.getSimulate() ? " — simulate mode" : "";
    if (enabled.length === 0) {
      this.setConnectionState("rosstalk", "disconnected", targets.length ? `${targets.length} target(s)` : null);
    } else if (connected > 0) {
      this.setConnectionState("rosstalk", "connected", `${connected} of ${enabled.length} target(s)${sim}`);
    } else {
      this.setConnectionState("rosstalk", "error", `0 of ${enabled.length} target(s) reachable${sim}`);
    }
  }

  /** Reflect an aggregated summary of OSC targets on the master "osc" state. */
  refreshOscSummary(): void {
    const targets = oscManager.listTargets();
    const enabled = targets.filter((t) => t.enabled).length;
    if (enabled > 0) {
      this.setConnectionState("osc", "connected", `${enabled} target(s) active`);
    } else {
      this.setConnectionState("osc", "disconnected", targets.length ? `${targets.length} target(s)` : null);
    }
  }

  private broadcastStates(): void {
    broadcast("integrations:state-changed", this.getStates());
  }
}

export const integrationManager = new IntegrationManager();
