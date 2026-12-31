# Project structure and development notes

Orientation for working in the codebase.

## Project structure

```
.
├── server.ts                  # Backend entry point
├── index.html                 # Kiosk display bundle (Vite entry)
├── app.html                   # Operator app bundle (Vite entry)
├── servicecue.html            # The public ServiceCue page (its own Vite entry)
├── vite.config.ts             # Multi-page build + dev proxy + React Compiler
├── vite.servicecue.config.ts  # The public ServiceCue page's own build, into publish/servicecue/public/
├── main/                      # Backend
│   ├── services/              # stage-controller, remote-server, event-stream, static-files, pco-http,
│   │   │                      #   pco-services-api, pco-live, live-poller, one <id>-service.ts per integration,
│   │   │                      #   integration-manager, the automation engine,
│   │   │                      #   the recorders, the stores, encryption, broadcaster
│   │   ├── routes/            # One module per slice of the HTTP surface
│   │   ├── archive/           # Raw-sample CSVs: write, read, export, import
│   │   ├── video/             # The video relay (MediaMTX) and feed state
│   │   └── update/            # Track detection, install kind, per-kind strategies,
│   │                          #   launchd label and relaunch
│   ├── providers/wireless/    # Shure (ULX-D/Axient/PSM/SBC) + Sennheiser
│   │                          #   (ewG4/EW-DX/Spectera) drivers + registry
│   └── types/                 # Backend type contracts (views.ts: View/Output/LayoutDTO…)
├── renderer/                  # Frontend (React)
│   ├── app/                   # The operator app: router, rail, context bar,
│   │                          #   destinations, Home, Screens
│   ├── main/                  # Displays: stage-view → slot grid, dashboard-view,
│   │                          #   stage-display-view, transcription-view,
│   │                          #   layout-renderer (custom layouts); hooks + pco-timer
│   ├── editor/                # The layout editor: canvas, palette, inspector
│   ├── settings/sections/     # Settings and tool pages rendered by app/ routes
│   ├── public/                # The public ServiceCue page: its entry, router, shell and
│   │                          #   "Not updating" notice (the pages themselves are shared)
│   ├── components/            # Shared components + ui/ primitives
│   └── lib/api.ts             # REST + SSE client
├── public/                    # Built-in app icons and a fallback remote page; the web manifest is served by the app
├── publish/servicecue/        # The Cloudflare Worker behind the public ServiceCue page
│                              #   (its own package.json and wrangler.jsonc)
├── packaging/homebrew/        # The Homebrew formula
├── helper/macos/              # The Mac output helper (Swift)
├── .github/                   # CI and release workflows, shared actions
├── scripts/                   # Install, update and uninstall scripts, the kiosk
│   │                          #   agent installers, release tooling, the
│   │                          #   public-hygiene and commit-subject checks
│   └── survival/              # The updater survival test, per platform
├── docs/                      # These docs
├── install.sh, install.ps1    # The one-line installers
└── INSTALL.md                 # Server deployment guide
```

## npm scripts

| Script | What it does |
|--------|--------------|
| `npm run dev` | Vite dev server (frontend) on `:3000` |
| `npm run server` | Backend via `tsx server.ts` on `:8788` (dev) |
| `npm start` | Backend via `node --import tsx server.ts` (production) |
| `npm run build` | Build both bundles into `build/renderer/` |
| `npm run servicecue:build` | Build the public ServiceCue page into `publish/servicecue/public/` |
| `npm run servicecue:dev` | Build it and run its Worker locally with `wrangler dev` (see [ServiceCue on the web](ops/servicecue-on-the-web.md)) |
| `npm run servicecue:deploy` | Build it and deploy its Worker to the Cloudflare account Wrangler is signed in to |
| `npm --prefix publish/servicecue run typecheck` | The Worker package's own `tsc`, which covers the files that import `cloudflare:workers` |
| `npm --prefix publish/servicecue test` | Runs the Worker in workerd with `wrangler dev` and drives it over HTTP and a real WebSocket; nothing is sent to Cloudflare |
| `npm test` | The whole suite, on Node's test runner. Flags pass through: `npm test -- --test-shard=2/4` runs the second quarter, as CI does. Test file paths replace the suite: `npm test -- scripts/ci-scope.test.ts` runs that file alone, as `node scripts/run-tests.ts <files>` does; that one stops when it is given no file, and both stop for a file that is not there. It fails, naming the test and the file, when a test reads documentation or a ServiceCue Worker file that `scripts/ci-scope.ts` would let a pull request skip it for. A test that runs longer than two minutes fails with its name instead of hanging the run; a `--test-timeout` of your own replaces that limit |
| `npm run type-check` | `tsc --noEmit`, then the same over `main/` alone (`main/tsconfig.json`), then `tsconfig.tooling.json` |
| `npm run lint` | ESLint (flat config + react-hooks) |
| `npm run format` | Format with `oxfmt` |

## Development notes

- **React Compiler** is enabled in both Vite configs via `@rolldown/plugin-babel` +
  `reactCompiler()` (`main/services/vite-react-compiler.ts`) — components are
  auto-memoized at build time. (Vite 8 / Rolldown is oxc-based, so
  `@vitejs/plugin-react`'s `babel` option doesn't apply; the Rolldown Babel plugin is
  used instead.) `reactCompiler()` is plugin-react's `reactCompilerPreset()` with the
  Babel preset given as a function rather than a file path: Babel `require()`s a
  preset file, and under `node --import tsx` (the ServiceCue bundle script and the
  test suite) tsx compiles that ES module to CommonJS without `import.meta.resolve`.
- The backend is run directly as TypeScript via `tsx`; there is no separate compile
  step. `tsx` is a runtime dependency for this reason.
- **Multiple displays in dev:** the Vite proxy mishandles several concurrent SSE
  streams, so only the most-recently-loaded display updates. Test multi-display
  against the built app on `:8788`, not the `:3000` dev server.
- **`localhost:3000` won't load?** Plain `vite` binds IPv6-only; if your browser
  resolves `localhost` to IPv4 it can't connect. Use `http://127.0.0.1:3000`
  (or run `npm run dev -- --host`), or just use the built app on `:8788`.
- **`PP_DEBUG=1`** before `npm run server` logs the ProPresenter slide→section
  resolution each poll (`rawIdx → section / next / text`) — handy when verifying the
  stage view against a live service.
- **A lookup table keyed from outside the process** — a registry indexed by a string
  that came off disk, off HTTP or off the LAN — is built with `externKeyed()` from
  `main/types/extern-keyed.ts`. A plain object inherits `Object.prototype`, so
  `TABLE["constructor"]` answers with a truthy function and the `if (!def)` line
  under the lookup reads it as a registered entry; a `Partial<Record<…>>` type with
  a `?? fallback` does not help, because a function is not nullish. `externKeyed()`
  returns the same table with no prototype, so every `[]` read and `in` test against
  it is safe, and iteration, spread and `JSON.stringify` are unchanged. Where the
  right-hand side of an `in` is data rather than a registry, use `Object.hasOwn`.
  `extern-keyed.test.ts` and `extern-keyed-tables.test.ts` assert the exact set of
  wrapped tables.
- `npm run type-check`, `npm run lint`, and `npm run build` are all expected to pass
  cleanly before merging.
