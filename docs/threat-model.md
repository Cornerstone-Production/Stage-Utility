# Threat model

What Stage Utility protects, from whom, and what it deliberately does not defend
against. A security review reads this before the code. The policy and the details of
each control are in [SECURITY.md](../SECURITY.md); this page says where they sit and
what is in scope.

## What the system is

A Node server (`main/`, `server.ts`) and a React renderer (`renderer/`) that drive stage
displays, wireless mic slots, recording and integrations for a venue's production team.

- **Deployment.** One server on the venue's LAN, often a Raspberry Pi, run as an
  unattended service (systemd, launchd, a Windows service). It serves plain HTTP on port
  `8788` (and `80` where granted). It starts with no operator present.
- **Clients.** Browsers (operator consoles, stage displays), the kiosk agent and the Mac
  output helper, the [Companion module](integrations/companion.md), and the Home
  Assistant integration.
- **Outbound.** The server dials out to Planning Center, ProPresenter, Shure, OBS,
  cameras and other devices at addresses an operator typed, to GitHub for updates, and to
  one optional public address for [ServiceCue on the web](ops/servicecue-on-the-web.md).
- **Public side.** The only part meant for the internet is a Cloudflare Worker in
  [`publish/servicecue/`](../publish/servicecue/) that the operator deploys. The server
  pushes to it; nothing on the internet connects to the server.

## Assets

| Asset | Where it lives |
|---|---|
| Integration credentials (Planning Center, ProdCom, OBS, Smaart, camera and wireless passwords, the ServiceCue publish token, the Cloudflare account ID and API token that keep the page up to date, cue tokens as hashes) | `secrets.bin`, AES-256-GCM, key in the data directory ([`secrets.ts`](../main/services/secrets.ts), [`encryption.ts`](../main/services/encryption.ts)) |
| Operator configuration (layouts, automation rules, settings, slots) | config stores in the data directory, declared `"config"` in their constructor ([`data-store.ts`](../main/services/data-store.ts)) |
| Recordings and service history | runtime stores in the data directory |
| Live control of stage displays, mic gear and automation | the HTTP API and the shared SSE stream |
| Public ServiceCue data | the Worker's storage: published plans, their notes, seven state fields |
| Update integrity | the release signing key (a GitHub Actions secret) and the signatures it makes |

## Actors and trust boundaries

**LAN peers: trusted, with no login, by design.** The app is an appliance whose
displays, phones, stream decks and Companion all reach it without credentials, and an
operator mid-service cannot be asked for a password. Anyone who can reach the port can
read and change settings. The perimeter is the network (firewall, VLAN, a private
overlay), as [SECURITY.md](../SECURITY.md#scope--notes) says. The log surfaces can be
locked with `STAGE_UTILITY_LOG_TOKEN`; cue calls need a token.

**Browsers on other origins: not trusted.** An operator's browser sits inside the LAN,
so a web page they visit can send requests to the appliance. This is the actor the app
defends against in the request path.

**The public internet: only the ServiceCue Worker.** Anyone with its link reads what is
published. Only a holder of `PUBLISH_TOKEN` can write.

**Services the server dials:** reachable only at addresses the operator entered.

**The update channel:** GitHub releases and tags; helper and kiosk payloads, and each
release's manifest of its tag and commit, signed in CI.

**CI:** GitHub Actions. The release workflow holds `RELEASE_SIGNING_KEY` and the release
app key ([`release.yml`](../.github/workflows/release.yml)); CodeQL, secret scanning, a
public-hygiene check and dependency review run on pull requests
([`.github/workflows/`](../.github/workflows/)).

## Threats and the controls in code

| Threat | Control | Where |
|---|---|---|
| A page on another origin reads the API | No `Access-Control-*` header on any response | [`remote-server.ts`](../main/services/remote-server.ts), [`remote-server-cors.test.ts`](../main/services/remote-server-cors.test.ts) |
| A page on another origin writes (a form post, `text/plain`, no preflight) | A `POST`/`PUT`/`PATCH`/`DELETE` with an `Origin` that does not match `Host` is refused `403`; `Origin: null` is refused; no `Origin` (Companion, `curl`) is allowed | [`http-origin.ts`](../main/services/http-origin.ts) |
| DNS rebinding: a page's own hostname resolves to the server, so `Origin` and `Host` match | `Host` is checked on every request first. Addresses, `localhost`, dotless names, `.local`, `.internal`, `.home.arpa`, the machine's name and the Public address are always answered; any other name only if listed in Settings → Advanced → Host names. Refusal is **off by default**: unlisted names are logged on a `[security]` line and listed to accept | [`host-name-rules.ts`](../main/services/host-name-rules.ts), [`host-names.ts`](../main/services/host-names.ts) |
| A drive-by page presses real gear through a cue | `POST /api/cues/<name>` needs `Authorization: Bearer su_…`, unless the request is a same-origin browser write. Tokens are 32 random bytes, shown once, stored only as a SHA-256 inside `secrets.bin`, compared with `timingSafeEqual` | [`cue-tokens.ts`](../main/services/cue-tokens.ts), [`routes/cue-routes.ts`](../main/services/routes/cue-routes.ts) |
| A caller learns a secret from how long its check takes | Every secret a request presents (the log token, a cue token or confirmation, a screen's device secret, a credential in an integration save) is compared as SHA-256 digests with `timingSafeEqual`, never `===`. A video feed import never compares the file's password with the stored one, and its preview answers the same either way; a test fails on any new comparison of something named like a secret that is not on its reviewed list | [`secret-compare.ts`](../main/services/secret-compare.ts), [`secret-compare.test.ts`](../main/services/secret-compare.test.ts) |
| A settings write retargets an integration to collect its credential | A save, import or restore that changes the address clears the stored credential unless the same change supplies it; a line is logged | [`restore-credentials.ts`](../main/services/restore-credentials.ts), [`secrets.ts`](../main/services/secrets.ts), [`servicecue-publish-store.ts`](../main/services/servicecue-publish-store.ts) |
| A config restore injects what a settings page would refuse | Every file passes the checks its save route applies, images must match the content-hash name and size an upload gives, one failure refuses the whole restore, `secrets.bin` and the key are never written, credentials inside a config file are dropped | [`config-snapshot.ts`](../main/services/config-snapshot.ts), [`restore-check.ts`](../main/services/restore-check.ts), [`settings-restore-check.ts`](../main/services/settings-restore-check.ts), [Restoring a config snapshot](ops/reliability.md#restoring-a-config-snapshot) |
| A Planning Center or operator string runs as a formula when a CSV export is opened in a spreadsheet | A text cell starting `=`, `+`, `-`, `@`, tab or CR goes out with a leading `'` in every CSV a person opens (the patch sheet export and its import template); the patch import strips it again. Excel exports write every cell as text or a number, never a formula. Not covered: the data archive's raw CSVs, which the app reads back as data, are written as they are, and the Data archive download zips them; a plan item's title in `events.csv` or `spl.csv` would run as a formula if a person opened one in a spreadsheet. A test lists every use of either encoder | [`csv.ts`](../main/services/csv.ts), [`csv-roundtrip.test.ts`](../main/services/csv-roundtrip.test.ts) |
| `/photos` (unauthenticated) used as a proxy into the LAN, or to fill the disk | Fetches only `https` on `planningcenteronline.com`, follows no redirect, caps each body; a URL is reduced to host, path and a bounded `g` before it names a cache file; the cache's 250 MB and 5,000-file caps hold as each photo is written | [`photo-cache.ts`](../main/services/photo-cache.ts), [`photo-cache-cap.test.ts`](../main/services/photo-cache-cap.test.ts), [Photos](integrations/planning-center.md#photos) |
| An uploaded SVG runs script as the app | Stored images are served with a sandboxing `Content-Security-Policy`, and responses carry `X-Content-Type-Options: nosniff` | [`image-files.ts`](../main/services/image-files.ts) |
| Secrets in config, exports or backups | Credentials live only in `secrets.bin` (mode `0600`), excluded from export and restore. The key can be moved out of the data directory with `STAGE_UTILITY_KEY_FILE` or `STAGE_UTILITY_KEY`. One secret is in exports by design: `stageplots.json` carries each published stage plot venue's secret link, so whoever holds an export can open those plots | [`encryption.ts`](../main/services/encryption.ts), [SECURITY.md](../SECURITY.md), [Where your data lives](ops/reliability.md#where-your-data-lives) |
| A file of screens and views carries a video feed's login, or an imported one repoints a feed | An export writes `needsPassword` and never a password, and takes the logins it recognises out of every address it writes (main, 720p, audio, external, Resi): a user name and password before the host, a value whose name says credential, and an SRT stream id's login. Not covered: a secret under any other name, or written straight into a path. An import refuses a file with a password in it, leaves out a feed whose address has a user name and password before the host or an SRT passphrase, and only ever adds feeds: one here keeps its address and its stored password. The file does hold the feeds' network addresses and user names | [`bundle-feeds.ts`](../main/services/video/bundle-feeds.ts), [`view-import.ts`](../main/services/view-import.ts), [Moving a view](moving-a-view.md#the-video-feeds-they-use) |
| Unbounded input on the shared event stream | Subscribe bodies and client ids are length-capped; an SSE client whose buffer passes 2 MB is dropped | [`channel-reports.ts`](../main/services/channel-reports.ts), [`event-stream.ts`](../main/services/event-stream.ts) |
| Logs expose internal detail | `/log`, `/api/log` and `/api/prodcom/transcript/raw` require `?token=` when `STAGE_UTILITY_LOG_TOKEN` is set; open when unset | [`routes/log-routes.ts`](../main/services/routes/log-routes.ts) |
| A fake updater payload on a kiosk or helper | Helper zips and the Windows launcher are signed in CI (RSA-3072, SHA-256); the machine checks the signature against a public key its installer wrote to a root- or admin-only folder (on Windows, `%PROGRAMFILES%\StageUtility`, as Windows sets it), never one fetched at update time | [Signed updates](kiosk-devices.md#signed-updates), [The release signing key](ops/distribution.md#the-release-signing-key) |
| Another account on a Windows kiosk reads its token, or plants the launcher the logon task runs | The installer locks `%PROGRAMDATA%\StageUtility` before using it (owner Administrators, no inheritance, SYSTEM and Administrators full control, read for the kiosk's account only) and moves any other folder already there aside, carrying over only a device id and token an administrator wrote in the installer's shapes, then locks the folder moved aside to SYSTEM and Administrators when an administrator owned it; from one another account made, the token is never carried over, a new one is made, and the run ends telling the operator to release the screen and set it up again. A folder already there never inherits `%PROGRAMDATA%`'s ACL, even for a moment; a new one does only while it is empty, before its lock. A PC upgraded from an install before this keeps a token other local users could already read, which the server accepts until the screen is released: delete `token`, run the installer again, then release the screen in its Screen settings and set it up again; the SYSTEM updater refuses to replace the launcher while anyone else can write the folder or owns a file in it, and the installer moves such a folder aside. Checked on a Windows runner, with each guard also cut out in turn to show its cases fail | [Who can read and write what](kiosk-devices.md#the-windows-kiosks-launcher), [`test-windows-acl.ps1`](../scripts/test-windows-acl.ps1), [`kiosk-windows.yml`](../.github/workflows/kiosk-windows.yml) |
| A host on the LAN answers a kiosk's discovery probe, or another account on a Windows kiosk plants its `server` file | Discovery is unauthenticated, and a kiosk takes a well-formed answer from any server (no pinning, by decision); the Linux and Windows kiosk agents hold an answer's address to an `http(s)://` host and port a browser will load and its server id to a bounded shape, and drop one that is not, so a reply cannot inject a browser switch or a broken probe. On both, and on a Mac's `--browser` kiosk, the device's token reaches the browser through a start page only its account can read, not on a command line. Once the page goes on to `/enroll`, the address with the token is in that browser profile's history, private to the kiosk's account, and crosses the LAN in a URL over plain HTTP, the same on all three. The Windows launcher uses a `server` file only when SYSTEM or Administrators own it, and otherwise finds the server by discovery and logs why; its installer and updater follow no redirect. A well-formed reply from a host that is not a Stage Utility server is accepted: the check is on form only | [Discovery](kiosk-devices.md#discovery), [`kiosk-windows-update.test.ts`](../scripts/kiosk-windows-update.test.ts), [`test-windows-acl.ps1`](../scripts/test-windows-acl.ps1) |
| A tampered server update | A server follows release tags, not the branch tip. A git checkout, before it moves, verifies the release's signed `release-commit.txt` against the release signing key in the tree it runs now (never the fetched one), or the second key that tree may hold (`release-signing-also.pub.pem`; whoever holds either private half can sign a release, and nothing recalls a leaked one from a box that does not update; the spare's is kept offline, not in GitHub), requires it to name the tag at the commit it resolved the fetched tag to, once, and moves to that commit by sha, never by the tag's name, and refuses on any failure, a download that fails included; it refuses a version older than the installed one, or than the first signed release, unless the run is the operator's track switch (newest on the chosen track only) or the override is set by hand; it never follows a branch tip, which nothing signs, unless the override is set by hand, and then only on a track with no releases, so neither the server nor tags an origin moves off the branch can lead a box onto an unsigned tip. The override is a person at a shell: the server blanks it on every run it starts, and the checks read the version the box runs now (`HEAD:package.json`), never the fetch. The built pages an update takes are held to their own signed line (`web-build.txt`: tag, commit, archive SHA-256) with the key of the tree the box ran before the update, and unpacked only as plain files under two folders; pages that fail are not used, and the box builds from the verified source. A packaged install checks the SHA-256 of the archive and moves a pointer only after verified extraction | [A release must be signed](ops/updates-and-logs.md#a-release-must-be-signed), [The pages come built](ops/updates-and-logs.md#the-pages-come-built), [How a server updates itself](ops/distribution.md#how-a-server-updates-itself), [`update-gate.ts`](../scripts/update-gate.ts), [`verify-release.ts`](../scripts/verify-release.ts), [`fetch-web-build.ts`](../scripts/fetch-web-build.ts) |
| Unauthorised writes to the public Worker | Every `/_publish/` request needs `PUBLISH_TOKEN` (32 characters minimum, else `503`), compared as SHA-256 digests, checked before the path; `/_publish/` over plain HTTP is refused | [`auth.ts`](../publish/servicecue/src/auth.ts), [`handle.ts`](../publish/servicecue/src/handle.ts), [Publishing protocol](reference/servicecue-publishing.md#authentication) |
| Private app state reaches the public side | The Worker keeps seven fields of the app's state and drops the rest on arrival; the publish token is bound to the address it was entered for | [`PUBLIC_STATE_FIELDS`](../main/types/servicecue-publish.ts), [`servicecue-publish-store.ts`](../main/services/servicecue-publish-store.ts) |
| The public page runs script or is framed | The page's policy allows no inline script and `frame-ancestors 'none'`; responses carry `nosniff`, `Referrer-Policy: no-referrer` and HSTS | [`headers.ts`](../publish/servicecue/src/headers.ts), [Response headers](reference/servicecue-publishing.md#response-headers) |
| A credentialed request goes to the wrong origin | One fetch function per integration, pinned to its origin | [Code scanning decisions](reference/code-scanning.md#credentialed-requests) |

## Review scope

**In scope**

- Anything that lets a request from a non-LAN origin, or a page in an operator's browser,
  read from or act on the server: CORS, the cross-origin write gate, the `Host` check, the
  same-origin exemptions on the cue routes.
- Anything that sends private data to the public ServiceCue side, or lets someone without
  `PUBLISH_TOKEN` write to it.
- Anything that writes unvalidated input into persisted config, including through a
  restore, an import or a view bundle.
- Anything that sends a stored credential to an address other than the one it was
  entered for.
- Anything that weakens update integrity: signature or digest checks, the installed
  public key, tag selection.
- Anything that adds a secret to the repo, a log line, an export or a response.
- Request-derived values used as object keys (use `Map`), as paths, or in shell commands.

**Out of scope, deliberately**

- No login on the LAN API, and settings routes with no token. A peer who can reach the
  port can change settings; the network is the perimeter.
- The encryption key beside `secrets.bin`. An attacker with filesystem access as the
  service user can decrypt, and app-level crypto cannot fix that for an unattended
  service ([SECURITY.md](../SECURITY.md#scope--notes)).
- No TLS on the LAN. Plain HTTP is the supported deployment.
- No rate limit or lockout on cue tokens (a 32-byte token makes guessing hopeless).
- The app's own pages send no `frame-ancestors`, because Home Assistant frames them.
- An attacker with root, or physical access to the host or its SD card.
- A Mac helper, Windows kiosk or packaged server that installs an older release CI
  signed: a signature binds a payload, not a version, and a track switch legitimately
  lowers the version. A git checkout refuses an older version except on a track switch.
- **Known gap: a track switch can be steered to an older signed release.** The
  newest release on a track comes from GitHub's release list. Someone who can tamper
  with that list, or with the box's view of it, can make a track switch install an
  older release that is genuinely signed. The signature proves the code is ours, not
  that it is the newest.
- First installs and reinstalls from an untrusted server: the installer and its key come
  from that server over HTTP.
- Everything published to ServiceCue on the web is public, notes included. That is the
  feature.
- The operator's Cloudflare account, domain and Worker configuration.

## What a reviewer should flag

1. A response that gains an `Access-Control-*` header, or a state-changing route that
   skips the cross-origin write gate or the `Host` check.
2. A new route that presses gear or starts an update without the cue-token or
   same-origin rule.
3. A new persisted store with no `"config"` or `"runtime"` declaration, or a restore
   path that skips the save route's checks.
4. A credential stored outside `secrets.bin`, returned by a read route, or sent to an
   address it was not entered for.
5. A new field published to the Worker beyond `PUBLIC_STATE_FIELDS`, or a Worker route
   that answers without the token and is not meant to be public.
6. Anything that serves stored or uploaded files without the sandboxing policy.
7. A change to signature verification, the public key's location, or tag selection.
8. A `catch` that only logs, or an integration failure that logs nothing.
9. Secrets, LAN addresses or venue names in the repo, a fixture or a doc
   ([`scripts/check-public-hygiene.ts`](../scripts/check-public-hygiene.ts)).
10. A dependency that is unmaintained, or a vulnerability fixed by override or
    suppression.
