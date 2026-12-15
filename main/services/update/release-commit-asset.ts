// release-commit-asset.ts — the release asset that names the commit a release was cut from.
//
// The release workflow attaches it and the updater reads it, to check the tag a git
// checkout fetches. GitHub's release data names no commit (`target_commitish` is the
// branch), and a tag's own ref moves with the tag, so checking a fetched tag against
// the ref cannot catch a tag moved on GitHub. Releases here are immutable once
// published, so an asset attached when the release is created is a record of the
// commit that moving the tag afterwards does not change.
//
// The commit is in the asset's NAME. The release's JSON already lists every asset
// name, so reading it costs no request beyond the release itself; an asset's bytes
// are served through a redirect to a storage host, and every GitHub read the updater
// makes refuses a redirect.
//
// No imports: scripts/release-assets.ts runs this under plain node.

const PREFIX = "release-commit-";
const NAME = /^release-commit-([0-9a-f]{40})\.txt$/;

/** The asset name that pins `commit`, a 40-hex commit id. */
export function releaseCommitAsset(commit: string): string {
  return `${PREFIX}${commit}.txt`;
}

/**
 * The commit a release's assets pin.
 *
 * @returns null when no asset names one, which is every release from before the
 * workflow attached it. Throws when an asset looks like one and is malformed, or two
 * name different commits: an immutable release the workflow made carries exactly
 * one, so anything else is not a release to update to.
 */
export function releaseCommitFrom(assetNames: readonly string[]): string | null {
  const named = assetNames.filter((n) => n.startsWith(PREFIX));
  if (named.length === 0) return null;
  const commits = new Set(named.map((n) => NAME.exec(n)?.[1] ?? null));
  const [only] = commits;
  if (commits.size !== 1 || !only) {
    throw new Error(`the release has ${named.length} ${PREFIX}* asset(s) that do not name one commit`);
  }
  return only;
}
