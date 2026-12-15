# Working in this repo

Notes for an agent making changes here. Conventions, branching and the release
flow live in [docs/contributing.md](docs/contributing.md) — this file covers only
what is specific to working on it as an agent.

## Everything goes through a pull request

Branch off `beta`, open a PR, let it be reviewed. No direct pushes for a one-line
fix, a docs typo, or to unblock CI. See
[Branching](docs/contributing.md#branching) for the rest of the rules, including
force-push and merge approval.

The exception is release automation, which commits the version bump and tag to
`beta` and `main` by design — that is the workflow's job, not yours.

## Review before opening the PR, not after

Three passes, looking for different things:

| Pass | Looks for |
|---|---|
| Correctness | bugs, edge cases, broken invariants |
| Simplification | reuse, duplication, over-complication, wrong altitude |
| Whole-PR review | anything the first two missed, once the diff is final |

In this workspace those are the `code-review`, `code-simplifier` and
`pr-review-toolkit` plugins — **personally installed, not committed here**, so a
fresh clone will not have them. Run the equivalent passes however you can.

These pre-PR passes are yours to act on: fix what they find before opening the
PR. If you disagree with a finding, say why; do not silently skip it.

A review the maintainer requests is different. Report what it found and stop —
which findings get fixed, and in which PR, is the maintainer's call. This file
and that rule used to contradict each other, and the contradiction produced
both behaviors at the wrong times.

### Every review toward main checks the ServiceCue public side

ServiceCue publishes out of the LAN to a public Worker (`publish/servicecue/`)
that anyone with the link can read. Any review of a change bound for `main` — a
release PR, or a pre-release review of beta — includes a pass for that
boundary, **whatever the diff touches**. A new field on a shared type, a whole
object passed where a few fields were picked, or a renderer import pulled into
the published bundle can widen what leaves the building without a single
ServiceCue file in the diff.

The pass answers two questions, with `file:line` evidence either way:

- **Does anything leak?** Trace the payload from its builder to the wire and
  name its allowlist. Only what
  [ServiceCue on the web](docs/ops/servicecue-on-the-web.md#who-can-see-it)
  says is public may leave: the offered service types, layouts and plans, their
  whole rundowns, the live item, and the seven state fields. Anything new on that
  list is a change to that page, decided on purpose. Nothing else: no
  credentials or tokens, no LAN
  addresses, hostnames or device ids, no people's contact details or photos, no
  log or error text, no internal ids the public side does not need — in the
  payload, in an error reply, or in the deployed bundle.
- **Does the service keep its integrity?** The push stays one-way, authenticated
  and bounded (no inbound path to the LAN, no redirects followed, timeouts).
  Operator- and Planning Center-controlled strings cannot inject into the public
  page. The Worker accepts only what it should, cannot be driven past its plan's
  limits, and still builds and tests against the server's types.

Say what was checked even when nothing is found, so the absence is evidence. A
finding here blocks the merge to `main` until it is fixed.

## Verify before you claim

Run the checks in [Before you open a PR](docs/contributing.md#before-you-open-a-pr)
and read the output in this session. While working, `npm run test:affected` runs only
the tests a change reaches; the full `npm test` is still the gate before a PR. Run it through `su-heavy` when it selects more than a handful of files or falls back to the full suite. A green CI badge on an older commit is not
evidence about this one, and "the build succeeded" is not evidence that the
feature works.

For UI work, drive the real thing. A control that renders is not a control that
does anything — a `+ row` button once shipped adding a row the same code filtered
straight back out.

Drive the real server for anything that holds state. Unit tests over the helpers
are not enough: a wireless password that could not be cleared, and a baptism
restore that the next append deleted, both had green tests over the pieces and a
broken path through them. Kill a test server by **port**, never `pkill -f` on an
env-var prefix — the prefix is not in the process command line, so the old server
survives and the next run tests stale code.

Start a test server on an **empty** data dir, never a copy of a real one (see
[Running it locally](docs/contributing.md#running-it-locally)): a copied config
dials the real devices and can log a production install out of a service it
shares a session with. Before any `POST`, `PATCH` or `DELETE`, `GET
/api/version` on the port you are about to write to and check it is the build you
started. 8788 is the default port, so a forgotten port flag lands on whatever
instance already runs there; an agent once created views in a live install that
way.

Open the page at the machine's LAN address, not `localhost`. Production is plain
HTTP, and `localhost` is a secure context that hides the difference (see
[Plain HTTP in production](docs/contributing.md#plain-http-in-production)).

## UI work starts from an approved mockup

A change to what an operator sees gets an interactive mockup in the app's real
tokens and type ([STYLE_GUIDE.md](STYLE_GUIDE.md)) before it gets code, and the
approved mockup is the spec: match its layout, hierarchy, copy and spacing. Where
the mockup and the written spec disagree, the mockup wins and the spec is updated.
A page that keeps old sections the mockup removed, or trims what it added, is not
done.

A rewrite of an existing surface ships a feature parity table before any tasks:
every behaviour the old surface has, built by reading its code (hooks, keyboard
handlers, persisted keys, responsive branches), each marked carried, replaced
(naming the replacement) or dropped (with the reason). A settings-shell rewrite
once lost nine controls nobody listed because they were shell behaviour, not
settings.

## Reuse before you write

Before writing code that answers a question the app already answers (is a
service live, what day is it, read this request body, name this new thing, format
this duration), find the helper, hook, gate or formatter that answers it and call
it. [Canonical modules](docs/contributing.md#canonical-modules) lists the homes.
For anything not listed, search for the job (its regex, its constant, its noun),
not only a function name: most of the copies below were named differently from
what they copied.

If the shared one is nearly right, extend it. A deliberate difference is a named
parameter of the shared function with its reason beside it, as `slugText` takes
`fold` because a stored slug must keep the rule it was made with. Never a second
copy with one line changed.

Each of these was a second answer to a question the app already had one for,
and the two disagreed:

- Two "is a service live" detectors. One counted Planning Center's preservice
  countdown, reported days ahead, as live, and held the scheduled auto-update,
  the helpers' updates and the page deploy all week.
- Request bodies read seven ways: bad JSON was a 500 on about 85 routes and a
  400 or an empty body elsewhere, and an over-cap cue call fired the cue and
  answered 200.
- A cue name derived two ways: "Café lights" became `caf_lights` from New cue and
  `btn_cafe_lights` from a Button.
- The live poller hand-rolled its timer instead of `Ticker`, and a credential
  check landing mid-tick left two Planning Center poll chains running.
- Default `<Kind> N` names counted the list in nine places, so the next name
  after a delete repeated one already there. ServiceCue layout names had already
  solved it.

A helper that replaces a copy goes in that table in the same commit.

## Fix the code, not around it

A fix rewrites the code that is wrong. It does not wrap it. A guard, retry, flag,
special case or second path laid over broken code is a bandaid: it makes the
symptom stop while the broken code stays, and the next reader now has to
understand both. Find where the behaviour is decided, change it there, and delete
what the change makes unnecessary in the same commit.

A bug fix, chore, refactor or polish aims to leave **less production code** than
it found. New behaviour costs lines; a fix usually should not. When a fix has to
grow the code, the PR says why on its `Net:` line (see
[Before you open a PR](docs/contributing.md#before-you-open-a-pr)). Only features
are expected to add code.

This is a rule because the opposite became the norm. v1.29.1 was the
consolidation release, yet production code on beta had grown by about 4,700 lines
since v1.29.0, and of the twenty fix and chore PRs before this rule, two removed
more than they added.

- Before adding a branch, ask whether the code it guards should exist. A failed
  save that leaves memory wrong is fixed by saving before assigning, not by an
  undo bolted on after.
- When the fix is local but the fault is structural, fix the structure: one
  shared path instead of a patch in each copy (see
  [Fixing a repeated pattern](#fixing-a-repeated-pattern)).
- Tests prove the bug, and they count too. Extend an existing table, fixture or
  file before starting a new one; one test that fails on the bug beats five that
  restate it.
- The simplification review pass reads every added branch and asks whether a
  rewrite would have removed it.

## Fixing a repeated pattern

Before committing a fix to something that appears more than once, grep for every
instance and fix them together. Say in the commit how many you found and how many
you changed.

This is the most expensive recurring mistake in this repo. The `endedAt` guard
lived in one of three recorders; `.catch` in one of four; `safe()` was applied on
write but not on read; the SSE buffer cap was in one of two identical parsers; a
timeout was on `test()` but not the long-lived stream. Each was fixed once, alone,
and the copies drifted on.

If the same shape exists in three places, prefer removing the duplication over
fixing it three times.

## A guard must fail on the bug it guards

Any test written to catch a class of bug ships with proof: delete the guard, or
reintroduce the bug, and watch the test go red in this session. Say so in the
commit.

Guards written here have repeatedly passed on the exact defect they were added
for:

- a channel scan matched only literal `invoke("…")`, missing ~90 call sites that
  go through a local `ipc()` wrapper — the panels where the bug lived
- a route-coverage scan matched raw file text, so a **comment** naming the broken
  path satisfied it; stripping comments then swallowed real code and hid a route
  that exists
- a telemetry-parity check matched source text, so an interface declaring the
  field satisfied it, and deleting the line that assigns the value left it green
- a store-classification scan used a regex that could not cross a `>`, so it found
  22 of 23 stores and was green by luck

Prefer a check the type system enforces, or one that runs the real code path, over
one that reads source text. If it must read source: walk the tree recursively,
match on something prose cannot satisfy (an assignment, not a bare constructor
name), and assert an EXACT count rather than a floor — a floor with slack is how
three config stores went missing from every backup with the suite green. Make
that exact thing a sorted list, one entry per line, never a bare number: two
branches adding different entries then merge without conflict, and a count
cannot tell an add plus a remove from no change.

## Ship the docs and the log line with the change

A change is not done when the code works. Before you open the PR, ask both
questions and answer them in the PR body:

**Does anything in `docs/` now describe this wrongly, or fail to describe it at
all?** A feature documented nowhere gets used by nobody — that is the failure,
not a tidiness problem. A new integration, a new layout object, a new route, a
new setting, a changed default, a removed capability: each lands in the same
commit as its docs. Follow the voice already there — concise reference for a
stranger who found this repo on GitHub, describing what the thing does now,
never a before/after narrative.

**Would an operator debugging this at 9am on a Sunday have anything to read?**
New subsystems have shipped here logging nothing, so the only evidence of a
failure was a blank widget. If a thing can fail, retry, reconnect, skip work or
silently do nothing, it says so on a tagged line (`[sensource]`, `[updater]`),
and the `/log` page surfaces it. Do not log every success — log the decisions
and the failures.

"No docs needed" and "nothing worth logging" are both legitimate answers. Say
which you chose, so the next reader knows it was a decision.

## Plans and specs are private

Design specs and implementation plans go in the private
`Cornerstone-Production/stage-utility-plans` repo, checked out beside this one
at `../stage-utility-plans` (`specs/`, `plans/`), never under `docs/` here. They
carry decision notes, mockup links and local paths, and this repo is public.
`docs/superpowers/` is gitignored so a plan written to a skill's default path
cannot be committed by accident. Protocol research that code comments cite is
public reference and lives in `docs/research/`.

## A fix, perf or polish to something that never shipped says so

Before committing a `fix:`, `perf:` or `polish:`, ask: does the thing I am
changing exist on `main`? If the bug (or the unrefined state) could not have been
hit by someone upgrading from the last stable tag, carry the trailer
`Beta-only: true` in the commit body, per
[docs/contributing.md](docs/contributing.md#beta-only-true). CI warns when a
fix, perf or polish touches a file also touched by a `feat:` or `add:` commit from this
release cycle, but that check cannot tell a shared file from a shared bug, and
misses a change to a new feature in a file no `feat:` or `add:` commit touched — the
trailer is the author's job, not the check's. In the 1.14.0 cycle, twelve fixes
to a feature built in the same cycle shipped without it and were the entire
generated Fixed list.

## Do not swallow a failure

A new `catch` either rethrows or returns the failure to its caller. A `catch` that
only logs is how an archive import reported success having written nothing, and
how a failed save read as saved until the next restart lost the work.

A function that can partially fail returns what failed; the caller decides what to
tell the operator.

## Working beside other agents

Several agents often work this repo at once, each in its own worktree. Worktrees
share more than they look like they do:

- **No `git stash`.** The stash stack is repository-wide, so a `pop` in one
  worktree takes another agent's work. For a red/green proof, copy the file aside
  and copy it back, or reverse-apply a commit's diff (`git show <sha> -- <path> |
  git apply -R`).
- **No plain `git config` in a worktree.** A worktree has no config of its own;
  the write lands in the shared `.git/config` and re-authors every agent's
  commits. A trial merge needs no identity (`git merge --no-commit`), or pass
  `-c user.email=…` on the one command.
- **A reviewer is read-only or isolated.** An agent with no edit tool still has a
  shell, and proving a guard red is exactly the job that makes it `sed` or `cp`
  over a file. Commit or copy your own edits first, and give a reviewer that
  mutates code its own worktree.
- **Remove only the worktrees you made**, as soon as their work is done, after
  checking `git status`. A leftover worktree holds its branch, and removing one an
  agent is still in drops that agent into the shared checkout.

Before pushing more commits to a branch, check its PR is not already merged; new
work after a merge gets a fresh branch off `beta`. Work that depends on an
unmerged PR opens with `--base <that-branch>`, never by merging sibling branches
into a new one, which reads as a conflict once the siblings land.

## When something breaks in production

Get evidence before forming a theory. The server exposes read-only diagnostics —
`/api/version`, `/api/log`, `/api/events` (see
[API](docs/reference/api.md)). The SSE hello burst is a full state snapshot, so
polling it twice shows what is advancing and what is frozen.

`/api/log` is token-gated when `STAGE_UTILITY_LOG_TOKEN` is set. A 401 there means
you need the token, not that the server is down.

Two traps that have cost real time:

- `[last-update]` log lines are a **replayed older log**, out of chronological
  order — filter by full date, never time-of-day. See
  [Updates and logs](docs/ops/updates-and-logs.md).
- `grep | head` exits 0 whatever grep found. Never use it to prove absence.

## Time, and other things that are not local

Servers run UTC. Anything asking "what day is it" or "is it 3am yet" goes through
the app time zone (`main/services/app-timezone.ts`), never the host clock — a UTC
box rolls its date at 19:00 in Chicago, which once stopped every recorder
mid-service.

Recording a live service is deliberately independent of the clock: while Planning
Center reports a service live, nothing time-based may stop it.

## Data that outlives a release

Every persisted store declares itself as the operator's work (`"config"` —
restore it) or an observation (`"runtime"` — do not) in its constructor. The type
checker will not let you skip it, and `config-snapshot.test.ts` fails if the
store is never imported, or lands in the wrong half.

Do not delete an operator's data to tidy something up. Log it, or offer an
explicit action, and let them choose.
