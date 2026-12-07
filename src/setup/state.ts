// The sync needs its state: without the `linear` state ref, or while an
// initial sync has not finished, it writes nothing and asks for initial
// sync. It never picks a direction itself. After an initial sync from
// Linear, it also waits until a person has merged that sync's pull request.
// A `linear` tip the sync did not write is lost state too: initial sync
// records it anew. A state version 1.0.x wrote is not read at all: its
// documents are top level with their folders' paths in their titles, which
// this version reads as ordinary titles; the user starts over from git.

import { type StateConfig, type StateSnapshot, stateRef } from '../state/index.ts';
import { type FailureCode } from './report.ts';
import { message } from '../messages.ts';

export interface StateRefusal {
  code: Extract<FailureCode, 'initial-sync-required' | 'initial-pull-request-pending' | 'state-from-1-0'>;
  message: string;
}

/** What the preflight read about the state, beside its refs. */
export interface StateFindings {
  /** Version 1.0.x wrote the state: the `ids` commit has no `format.json`, or, without `ids`, `linear` no format trailer. */
  writtenBy10?: boolean;
  /** The `ids` ref is at a progress commit of an initial sync that stopped; its map may hold only part of the documents. */
  initialSyncUnfinished?: boolean;
  /** The sync did not sign `linear`'s tip, and the tracked branch never held its tree. */
  linearUntrusted?: boolean;
  /**
   * `linear`'s history holds an initial sync's record from Linear that the
   * tracked branch has not taken yet, wherever the tip has moved since.
   */
  initialPullRequestPending?: boolean;
}

/**
 * Returns the refusal when the sync has no state it may build on, or null
 * when it may go on. An untrusted tip comes before a pending record: that
 * record is read from the same history, which may not be the sync's.
 */
export function checkSyncState(state: StateSnapshot, config: StateConfig, findings: StateFindings = {}): StateRefusal | null {
  // With the ids ref lost, the format is read from `linear`: an untrusted tip proves nothing about the version.
  if (findings.writtenBy10 === true && !(state.ids === null && findings.linearUntrusted === true)) {
    return {
      code: 'state-from-1-0',
      message: message('setup.state-from-1-0', { ref: stateRef(config, state.ids === null ? 'linear' : 'ids') }),
    };
  }
  if (findings.initialSyncUnfinished === true) {
    return {
      code: 'initial-sync-required',
      message: message('setup.initial-sync-unfinished'),
    };
  }
  if (state.linear === null) {
    return {
      code: 'initial-sync-required',
      message: message('setup.initial-sync-required', { ref: stateRef(config, 'linear') }),
    };
  }
  if (findings.linearUntrusted === true) {
    return {
      code: 'initial-sync-required',
      message: message('setup.linear-untrusted', { ref: stateRef(config, 'linear') }),
    };
  }
  if (findings.initialPullRequestPending === true) {
    return {
      code: 'initial-pull-request-pending',
      message: message('setup.initial-pull-request-pending', { tracked: config.trackedBranch, sync: config.syncBranch }),
    };
  }
  return null;
}
