// The heads the sync records as its own pushes, signed.
//
// The sync's state lives in refs that anyone who may push to the repository
// can rewrite. A record that a head is the sync's own push lets the checks
// expected of a later head stop at it, so the record carries a signature
// keyed by the sync's own secret: a record the sync did not write proves
// nothing, and the history below the head is read as unknown.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { type Oid } from './git.ts';

/** A head the sync's state records as its own push on a branch, with its signature; one recorded before signatures has none. */
export interface PushedRecord {
  head: Oid;
  mac?: string;
}

/** The parts of a pull repair its signature covers: all of them. */
export interface SignedRepair {
  source?: string;
  hash: string;
  observedHash: string;
  replacement: string;
  images: ReadonlyArray<{ image: number; total: number; line: number }>;
}

/**
 * The merge bases the suspended lane recorded for its head: the tracked commit it last merged, the `linear` commit it
 * last took in, and the view of that commit it read when the hooks repaired it (none when it read the commit itself).
 */
export interface LaneBases {
  tracked: Oid;
  linear: Oid;
  view?: Oid;
}

/** Lane bases as the state records them for a head of the suspended branch, with their signature. */
export interface LaneBasesRecord {
  head: Oid;
  bases: LaneBases;
  mac?: string;
}

/** The fields of a suspension episode its signature covers: all of them but the signature itself. */
export interface SignedEpisode {
  noticeId: string;
  head?: Oid;
  pushed?: Oid;
  pushedMac?: string;
  paths: readonly string[];
  checks: readonly string[];
  timedOut?: readonly string[];
  edited?: true;
  editedFiles?: readonly string[];
}

/** A signature's form in the state. */
export const PUSHED_MAC = /^[0-9a-f]{64}$/;

const KEY_LABEL = 'mdbisync pushed head v1';

/**
 * Signs and checks the records of the sync's own pushes. The key is derived
 * from a secret only the sync holds, and a signature binds the repository
 * and the branch, so a record cannot move to another branch or repository.
 * A new secret makes the older records unknown: the sync's next push records
 * its head again.
 */
export class PushedKey {
  readonly #key: Buffer;
  readonly #repository: string;

  constructor(secret: string, repository: string) {
    this.#key = createHmac('sha256', secret).update(KEY_LABEL).digest();
    // GitHub compares repository names without case.
    this.#repository = repository.toLowerCase();
  }

  /** The signed record of `head` as the sync's own push on `ref`. */
  record(ref: string, head: Oid): Required<PushedRecord> {
    return { head, mac: this.#mac(ref, head) };
  }

  /** The head `record` names, when the sync signed it for `ref`; none for a record without a valid signature. */
  verified(ref: string, record: PushedRecord | undefined): Oid | undefined {
    if (record?.mac === undefined || !PUSHED_MAC.test(record.mac)) return undefined;
    const expected = Buffer.from(this.#mac(ref, record.head), 'hex');
    return timingSafeEqual(expected, Buffer.from(record.mac, 'hex')) ? record.head : undefined;
  }

  /** Bind the uploaded bytes and their URL to this repository. */
  uploadMac(hash: string, url: string): string {
    return createHmac('sha256', this.#key).update(JSON.stringify(['upload-v1', this.#repository, hash, url])).digest('hex');
  }

  verifiesUpload(hash: string, url: string, mac: unknown): boolean {
    if (typeof mac !== 'string' || !PUSHED_MAC.test(mac)) return false;
    return timingSafeEqual(Buffer.from(this.uploadMac(hash, url), 'hex'), Buffer.from(mac, 'hex'));
  }

  /**
   * The signature of a `linear` state commit the sync writes: its tree, its
   * parents and its message, bound to this repository (see `observation.ts`).
   */
  observationMac(tree: Oid, parents: readonly Oid[], text: string): string {
    return createHmac('sha256', this.#key).update(JSON.stringify(['linear-v1', this.#repository, tree, parents, text])).digest('hex');
  }

  verifiesObservation(tree: Oid, parents: readonly Oid[], text: string, mac: string): boolean {
    if (!PUSHED_MAC.test(mac)) return false;
    return timingSafeEqual(Buffer.from(this.observationMac(tree, parents, text), 'hex'), Buffer.from(mac, 'hex'));
  }

  /** Bind capture checkpoints to this repository and the `ids` commit that records them. */
  idsTrailersMac(tree: Oid, parents: readonly Oid[], text: string): string {
    return createHmac('sha256', this.#key).update(JSON.stringify(['ids-trailers-v1', this.#repository, tree, parents, text])).digest('hex');
  }

  verifiesIdsTrailers(tree: Oid, parents: readonly Oid[], text: string, mac: string): boolean {
    if (!PUSHED_MAC.test(mac)) return false;
    return timingSafeEqual(Buffer.from(this.idsTrailersMac(tree, parents, text), 'hex'), Buffer.from(mac, 'hex'));
  }

  /**
   * The signature of a pull repair the sync recorded: the document's path and
   * id, the observation commit it came from, the observed bytes it applies to
   * and the text it puts there, bound to this repository (see `pull-repairs.ts`).
   */
  repairMac(path: string, id: string, repair: SignedRepair): string {
    const images = repair.images.map(({image, total, line}) => [image, total, line]);
    return createHmac('sha256', this.#key).update(JSON.stringify(['repair-v1', this.#repository, path, id, repair.source ?? null, repair.hash, repair.observedHash, repair.replacement, images])).digest('hex');
  }

  verifiesRepair(path: string, id: string, repair: SignedRepair & { mac?: unknown }): boolean {
    if (typeof repair.mac !== 'string' || !PUSHED_MAC.test(repair.mac)) return false;
    return timingSafeEqual(Buffer.from(this.repairMac(path, id, repair), 'hex'), Buffer.from(repair.mac, 'hex'));
  }

  /**
   * The signature of an unfinished initial sync's write receipt: the path,
   * the document's id, the hash of the text sent and the digest of what
   * Linear returned, bound to this repository. A resumed run trusts a
   * document on that digest alone only with a valid one (see `confirm.ts`).
   */
  writtenMac(path: string, id: string, hash: string, observedDigest: string): string {
    return createHmac('sha256', this.#key).update(JSON.stringify(['written-v1', this.#repository, path, id, hash, observedDigest])).digest('hex');
  }

  verifiesWritten(path: string, id: string, hash: string, observedDigest: string, mac: unknown): boolean {
    if (typeof mac !== 'string' || !PUSHED_MAC.test(mac)) return false;
    return timingSafeEqual(Buffer.from(this.writtenMac(path, id, hash, observedDigest), 'hex'), Buffer.from(mac, 'hex'));
  }

  /**
   * The signature of a release the sync recorded when a suspended batch merged: the document's id, the `linear`
   * commit the released paths take as their merge base, those paths and the tracked head the batch merged as,
   * bound to this repository (see `release-provenance.ts`).
   */
  releaseMac(id: string, base: Oid, paths: readonly string[], head: Oid): string {
    return createHmac('sha256', this.#key).update(JSON.stringify(['release-v1', this.#repository, id, base, paths, head])).digest('hex');
  }

  verifiesRelease(id: string, base: Oid, paths: readonly string[], head: Oid, mac: unknown): boolean {
    if (typeof mac !== 'string' || !PUSHED_MAC.test(mac)) return false;
    return timingSafeEqual(Buffer.from(this.releaseMac(id, base, paths, head), 'hex'), Buffer.from(mac, 'hex'));
  }

  /**
   * The signed record of the suspended lane's bases for `head` on `ref`: the merge bases decide which Linear edits the
   * lane still has to take in, and the release signs the Linear one (see `suspended.ts`).
   */
  laneBases(ref: string, head: Oid, bases: LaneBases): Required<LaneBasesRecord> {
    const copy: LaneBases = { tracked: bases.tracked, linear: bases.linear, ...(bases.view === undefined ? {} : { view: bases.view }) };
    return { head, bases: copy, mac: this.#laneBasesMac(ref, head, copy) };
  }

  /** The record, when the sync signed it for `ref`; none for a record without a valid signature. */
  verifiedLaneBases(ref: string, record: LaneBasesRecord | undefined): { head: Oid; bases: LaneBases } | undefined {
    if (record?.mac === undefined || !PUSHED_MAC.test(record.mac)) return undefined;
    const expected = Buffer.from(this.#laneBasesMac(ref, record.head, record.bases), 'hex');
    return timingSafeEqual(expected, Buffer.from(record.mac, 'hex')) ? { head: record.head, bases: record.bases } : undefined;
  }

  /**
   * The signature of a document's suspension episode on the lane `ref`: every field of it, bound to the document's id
   * rather than its path, so the episode keeps it while capture renames the document or keeps its entry after a
   * removal (see `suspended.ts`).
   */
  episodeMac(ref: string, id: string, episode: SignedEpisode): string {
    const list = (value: readonly string[] | undefined) => value === undefined ? null : [...value];
    return createHmac('sha256', this.#key).update(JSON.stringify(['episode-v1', this.#repository, ref, id, episode.noticeId, episode.head ?? null,
      episode.pushed ?? null, episode.pushedMac ?? null, [...episode.paths], [...episode.checks], list(episode.timedOut), episode.edited === true,
      list(episode.editedFiles)])).digest('hex');
  }

  verifiesEpisode(ref: string, id: string, episode: SignedEpisode & { mac?: unknown }): boolean {
    if (typeof episode.mac !== 'string' || !PUSHED_MAC.test(episode.mac)) return false;
    return timingSafeEqual(Buffer.from(this.episodeMac(ref, id, episode), 'hex'), Buffer.from(episode.mac, 'hex'));
  }

  /** Bind a Linear body digest to its path, document and recorded file version. */
  observedMac(path: string, id: string, blob: Oid, digest: string): string {
    return createHmac('sha256', this.#key).update(JSON.stringify(['observed-v1', this.#repository, path, id, blob, digest])).digest('hex');
  }

  verifiesObserved(path: string, id: string, blob: Oid, digest: string, mac: unknown): boolean {
    if (typeof mac !== 'string' || !PUSHED_MAC.test(mac)) return false;
    return timingSafeEqual(Buffer.from(this.observedMac(path, id, blob, digest), 'hex'), Buffer.from(mac, 'hex'));
  }

  #laneBasesMac(ref: string, head: Oid, bases: LaneBases): string {
    return createHmac('sha256', this.#key).update(JSON.stringify(['lane-bases-v1', this.#repository, ref, head, bases.tracked, bases.linear, bases.view ?? null])).digest('hex');
  }

  #mac(ref: string, head: Oid): string {
    return createHmac('sha256', this.#key).update(`${this.#repository}\n${ref}\n${head}`).digest('hex');
  }
}
