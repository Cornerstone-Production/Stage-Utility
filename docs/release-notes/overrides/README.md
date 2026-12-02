# Beta-only overrides

One JSON file per release, named for the version exactly as the tag spells it
without the `v`: `1.18.0.json` is read when generating the notes for `v1.18.0`,
and never otherwise.

Each file is an array. Each entry corrects one commit that is already on `beta`
and can therefore no longer be edited, most often its `Beta-only:` decision:

```json
[
  {
    "commit": "c9d5c299",
    "betaOnly": true,
    "reason": "The body says all five findings are in code from this branch, and the trailer was never added."
  },
  {
    "commit": "c1d60219",
    "betaOnly": false,
    "reason": "v1.17.1 ships the same bug in its default configuration, so the trailer deletes a real fix."
  }
]
```

`commit` is a SHA of seven characters or more — never a branch or a tag, which
can move. `betaOnly` is the decision the commit should have carried — `true` holds the fix
out of the stable release's **Fixed** list (**Improved**, for a `perf` or `polish`) and
into the held-back count, `false` puts it in. `reason` is required, and is printed to
the release log when the override is applied.

A commit whose change is not in the release, because a revert in it took the
change out again, is left out of the notes with `"omit": true` in place of
`betaOnly`. That takes a `feat` too, which a Beta-only decision cannot reach, and
counts it nowhere:

```json
{ "commit": "22bf4ddf", "omit": true, "reason": "Held out of this release and shipped in its own." }
```

A commit too small for its type is counted as another with `"as"` in place of
`betaOnly`, in the notes and in the release level alike. It can only lower the
level, so a `feat` too small to name a release after becomes an `add`, listed
under **New** in a release that stays a patch; an `as` that would raise one is
refused, as is an `as` on a breaking change. `as` names a `feat`, `add`, `fix`,
`perf`, `polish` or an invisible type, and the release level logs each one it applies
(`[release-level] <sha> counted as <type>: — <reason>`):

```json
{ "commit": "7d42707e", "as": "add", "reason": "Too small a feature to make this release a minor." }
```

The release level cannot know the version before it has the level, so it reads
the `as` entries of every file here and applies those whose commit is in the
range it is measuring.

Anything wrong here fails the release rather than generating notes without it.
See [Correcting a trailer after the commit is on `beta`](../../contributing.md#correcting-a-trailer-after-the-commit-is-on-beta).

`STAGE_UTILITY_RELEASE_NOTES_DIR` points the generator at a different
`release-notes` directory, overrides and notices together. It exists so the
tests can put fixtures somewhere private instead of in this one; the release
workflow does not set it, and an override placed anywhere but here is not read.
