// A release in the ids state names the `linear` commit the released paths take as their merge base on the next
// write, so it decides which side of that merge wins. The ids ref is taken as any writer left it: a release counts
// only when the sync signed it as the suspended batch merged, for a merge the tracked branch still holds.

import { type Git, type IdEntry, type IdMap, type Oid, type PushedKey } from '../state/index.ts';

const OID = /^[0-9a-f]{40,64}$/;

/** Records on `entry` the release of the batch merged as `head`: `paths` take `base` as their merge base, signed. */
export function signRelease(key: PushedKey, entry: IdEntry, base: Oid, paths: readonly string[], head: Oid): void {
  entry.releaseBase = base;
  entry.releasePaths = [...paths];
  entry.releaseHead = head;
  entry.releaseMac = key.releaseMac(entry.id, base, entry.releasePaths, head);
}

/** Removes the release from `entry`. */
export function clearRelease(entry: IdEntry): void {
  delete entry.releaseBase;
  delete entry.releasePaths;
  delete entry.releaseHead;
  delete entry.releaseMac;
}

const hasRelease = (entry: IdEntry): boolean =>
  entry.releaseBase !== undefined || entry.releasePaths !== undefined || entry.releaseHead !== undefined || entry.releaseMac !== undefined;

/**
 * Removes from `ids`, in place, every release the sync cannot vouch for: one without its valid signature (state of
 * an earlier version has none), or one whose merged head is not on the tracked branch at `tracked`.
 *
 * A release stays valid after the `linear` tip takes its merge in: a run that finishes a deferred close records that
 * merge before it releases. A copy of a release the write step already used, put back, only gives an older base the
 * sync chose itself: both sides then show more changes, which cannot make an unmerged Linear edit look unchanged.
 */
export async function dropUnverifiedReleases(git: Git, ids: IdMap, key: PushedKey, tracked: Oid): Promise<void> {
  for (const entry of ids.values()) {
    if (!hasRelease(entry)) continue;
    const { releaseBase: base, releasePaths: paths, releaseHead: head, releaseMac: mac } = entry;
    const signed = typeof base === 'string' && OID.test(base) && typeof head === 'string' && OID.test(head)
      && Array.isArray(paths) && paths.every((path) => typeof path === 'string')
      && key.verifiesRelease(entry.id, base, paths, head, mac);
    if (!signed || !(await holdsCommit(git, tracked, head))) clearRelease(entry);
  }
}

/** `head` is `tip` or below it; a commit this clone does not have is not. */
async function holdsCommit(git: Git, tip: Oid, head: Oid): Promise<boolean> {
  return (await git.run(['merge-base', '--is-ancestor', head, tip], { okCodes: [0, 1, 128] })).code === 0;
}
