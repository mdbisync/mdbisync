// The `linear` state ref holds what the sync last observed in Linear and
// wrote. Anyone who may push to the repository can move that ref, and the
// sync proposes its tree to the tracked branch, so every `linear` commit the
// sync writes carries a signature keyed by the sync's own secret: over its
// tree, its parents and its message. The sync builds on a tip only when it
// signed that tip, or when the tip holds a tree the tracked branch itself
// held; a commit it did not write never becomes the base of a signed one.

import { showCommit } from './commit-format.ts';
import { type Git, type Oid } from './git.ts';
import { type PushedKey } from './pushed.ts';

const SIGNATURE = 'Sync-signature';
const SIGNED = new RegExp(`^([\\s\\S]*)\\n\\n${SIGNATURE}: ([0-9a-f]{64})\\n$`);
const CAPTURE_OBSERVATION = /\n\nCapture-observation: ([0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The trailer every `linear` commit carries since 1.1.0, beside the `ids` ref's format file: with the `ids` ref lost,
 * it tells a record this version wrote from one version 1.0.x wrote.
 */
export const FORMAT_TRAILER = 'Sync-format: 2';
const FORMAT_LINE = new RegExp(`^${FORMAT_TRAILER}$`, 'm');

/** Signs a `linear` commit, with the format trailer: pass as `sign` to `commitTree`. */
export function signObservation(key: PushedKey): (tree: Oid, parents: readonly Oid[], message: string) => string {
  const sign = signMessage(key.observationMac.bind(key));
  return (tree, parents, message) => sign(tree, parents, `${withoutFinalNewlines(message)}\n\n${FORMAT_TRAILER}`);
}

/** Whether a `linear` commit's message carries the format trailer. */
export async function hasFormatTrailer(git: Git, commit: Oid): Promise<boolean> {
  return FORMAT_LINE.test(await showCommit(git, '%B', commit));
}

/** Signs the checkpoints and the `linear` observation they describe. */
export function signIdsTrailers(key: PushedKey, observation: Oid): (tree: Oid, parents: readonly Oid[], message: string) => string {
  const sign = signMessage(key.idsTrailersMac.bind(key));
  return (tree, parents, message) => sign(tree, parents, `${withoutFinalNewlines(message)}\n\nCapture-observation: ${observation}`);
}

/**
 * The message without its final line breaks, found from the end: a long run inside costs nothing. The state
 * modules do not depend on the Markdown ones, so this repeats `withoutTrailingNewlines` there; what the signature
 * covers must not change, so a change to either is no reason to change the other.
 */
function withoutFinalNewlines(message: string): string {
  let end = message.length;
  while (end > 0 && message[end - 1] === '\n') end--;
  return message.slice(0, end);
}

function signMessage(mac: (tree: Oid, parents: readonly Oid[], text: string) => string): (tree: Oid, parents: readonly Oid[], message: string) => string {
  return (tree, parents, message) => {
    const text = withoutFinalNewlines(message);
    return `${text}\n\n${SIGNATURE}: ${mac(tree, parents, text)}\n`;
  };
}

/** Whether the sync signed `commit` as a `linear` commit of this repository. */
export async function signedObservation(git: Git, commit: Oid, key: PushedKey): Promise<boolean> {
  return (await verifiedMessage(git, commit, key.verifiesObservation.bind(key))) !== undefined;
}

/** The authenticated checkpoint message and the observation it covers. */
export async function signedIdsMessage(git: Git, commit: Oid, key: PushedKey): Promise<{text: string; observation: Oid} | undefined> {
  const text = await verifiedMessage(git, commit, key.verifiesIdsTrailers.bind(key));
  if (text === undefined) return undefined;
  const anchor = CAPTURE_OBSERVATION.exec(text);
  if (anchor === null) return undefined;
  return {text: text.slice(0, anchor.index), observation: anchor[1]!};
}

async function verifiedMessage(git: Git, commit: Oid, verifies: (tree: Oid, parents: readonly Oid[], text: string, mac: string) => boolean): Promise<string | undefined> {
  const found = await git.readObject(commit);
  const raw = (found?.type === 'commit' ? found.content : (await git.run(['cat-file', 'commit', commit])).stdout).toString('utf8');
  const split = raw.indexOf('\n\n');
  if (split < 0) return undefined;
  // The sync writes UTF-8 without an encoding header; with one, git reads another subject than the signed bytes.
  if (raw.slice(0, split).split('\n').some((line) => line.startsWith('encoding '))) return undefined;
  const signed = SIGNED.exec(raw.slice(split + 2));
  if (signed === null) return undefined;
  // The tree and parents as git reads them, whatever other headers the object carries.
  const [tree = '', parents = ''] = (await showCommit(git, '%T%n%P', commit)).split('\n');
  const [, text, mac] = signed;
  return verifies(tree, parents.split(' ').filter(Boolean), text!, mac!) ? text : undefined;
}

/**
 * Whether the sync may build on `linear`: it signed that commit, or the
 * commit holds a tree the tracked branch held on its first-parent history,
 * whose every file passed that branch's rules. A commit merged in from
 * another branch is not enough: a branch's intermediate commits were never
 * checked as the tracked branch. A `linear` the sync wrote before it signed
 * its commits counts when its record holds the tracked branch's tree.
 */
export async function trustedObservation(git: Git, linear: Oid, tracked: Oid, key: PushedKey): Promise<boolean> {
  if (await signedObservation(git, linear, key)) return true;
  const tree = await git.revParse(`${linear}^{tree}`);
  const trees = (await git.text(['log', '--first-parent', '--format=%T', tracked])).split('\n');
  return trees.includes(tree);
}
