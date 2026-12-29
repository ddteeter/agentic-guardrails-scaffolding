/**
One unpacked copy of a build's packages for the whole machine.

Xcode unpacks a package's binary artifacts again for every derived data
folder, whether a target uses them or not: 3.4 GB each for Sentry's. So
the first build to unpack some leaves a copy-on-write clone of its
`SourcePackages` in the home directory, and a build folder without them
starts from a clone of that, which takes no room until it is written to.

It is only a head start: a clone that fails costs the room, never the
build. SwiftPM holds what a folder says it has to the pins and to the
manifests' checksums, but does not look whether it is there. So a build
starts only from a copy that holds all it says it does.
*/

import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import type { Exec } from '../exec.js';
import { isRecord } from '../is-record.js';
import { textIfPresent } from '../open-once.js';

const PACKAGES = 'SourcePackages';
const STATE = 'workspace-state.json';
/**
What every artifact's recorded path has in it: the folder it was unpacked
into, and then where it is in that folder.
*/
const UNPACKED = `/${PACKAGES}/artifacts/`;

/**
How long a copy no build has started from is kept.
*/
const UNUSED_MS = 14 * 24 * 60 * 60 * 1000;

/**
A name this gives a copy.
*/
const COPY_NAME = /^[\da-f]{16}$/;

/**
The file that says a copy's directory was made here, written when it is
made and at no other time. A directory without one is someone else's: it
is not started from, added to or removed. Its time is when a build last
started from the copy.
*/
const MARKER = '.made-by-guardrails';

/**
Where the machine's copies are: `GUARDRAILS_SWIFT_PACKAGES`, or one
directory in the home directory. A fact about the machine, like its lock.
*/
export function sharedPackagesPath(
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const configured = environment.GUARDRAILS_SWIFT_PACKAGES;
  return configured === undefined || configured === ''
    ? path.join(homedir(), '.guardrails-swift-packages')
    : configured;
}

export interface PackageShare {
  exec: Exec;
  /**
  The directory of the machine's copies, absolute.
  */
  store: string;
  /**
  The build's derived data folder, absolute.
  */
  derivedData: string;
  /**
  The `Package.resolved` files the build's packages are pinned by,
  absolute. One that is not there pins nothing.
  */
  pins: readonly string[];
  /**
  Where to say that the packages could not be shared.
  */
  progress: (line: string) => void;
  now: () => number;
}

interface Artifact {
  checksum: string;
  /**
  Where it is under the packages folder's `artifacts`.
  */
  place: string;
  record: Record<string, unknown>;
}

interface PackagesState {
  whole: unknown;
  artifacts: Artifact[];
}

function artifactOf(record: unknown): Artifact | undefined {
  if (!isRecord(record) || !isRecord(record.source)) {
    return undefined;
  }
  const { checksum } = record.source;
  const { path: unpacked } = record;
  if (typeof checksum !== 'string' || typeof unpacked !== 'string') {
    return undefined;
  }
  const [, ...after] = unpacked.split(UNPACKED);
  const place = after.at(-1);
  return place === undefined ? undefined : { checksum, place, record };
}

/**
What a packages folder says it has unpacked; `undefined` when it is not
there, or says something this does not know how to read.
*/
function stateOf(packages: string): PackagesState | undefined {
  let whole: unknown;
  try {
    whole = JSON.parse(readFileSync(path.join(packages, STATE), 'utf8'));
  } catch {
    // It says nothing, as a file with no artifacts list does.
  }
  const object = isRecord(whole) ? whole.object : undefined;
  const records = isRecord(object) ? object.artifacts : undefined;
  if (!Array.isArray(records)) {
    return undefined;
  }
  const artifacts = records.map((record) => artifactOf(record));
  return artifacts.every((artifact) => artifact !== undefined)
    ? { whole, artifacts }
    : undefined;
}

/**
Does the packages folder hold every artifact it says it has unpacked?
*/
function isWhole(packages: string): boolean {
  return (
    stateOf(packages)?.artifacts.every(({ place }) =>
      existsSync(path.join(packages, 'artifacts', place)),
    ) === true
  );
}

/**
The name of the copy for these pins, or `undefined` when nothing is
pinned. The same pins give the same name whichever build asks.
*/
function nameOf(pins: readonly string[]): string | undefined {
  const texts = pins
    .map((file) => textIfPresent(file))
    .filter((text) => text !== undefined);
  return texts.length === 0
    ? undefined
    : createHash('sha256')
        .update(
          JSON.stringify(
            [...new Set(texts)].toSorted((left, right) =>
              left.localeCompare(right),
            ),
          ),
        )
        .digest('hex')
        .slice(0, 16);
}

/**
Put a clone of the packages folder `from` at `to`, in place of what is
there, with its artifacts' paths naming `to`. The clone is made beside
`to` and then renamed, so `to` is never half of one.
*/
async function clonePackages(
  share: PackageShare,
  from: string,
  to: string,
): Promise<void> {
  const parent = path.dirname(to);
  const part = `${to}.${String(process.pid)}`;
  mkdirSync(parent, { recursive: true });
  try {
    // A copy between volumes is a whole one, which is what this is to avoid.
    if (statSync(from).dev !== statSync(parent).dev) {
      throw new Error(`${from} and ${parent} are on different volumes`);
    }
    const cloned = await share.exec('cp', ['-Rc', from, part]);
    const state = stateOf(part);
    if (state === undefined || cloned.code !== 0) {
      throw new Error(`cp could not clone ${from}: ${cloned.stderr.trim()}`);
    }
    for (const { place, record } of state.artifacts) {
      record.path = path.join(to, 'artifacts', place);
    }
    writeFileSync(path.join(part, STATE), JSON.stringify(state.whole));
    rmSync(to, { recursive: true, force: true });
    renameSync(part, to);
  } finally {
    rmSync(part, { recursive: true, force: true });
  }
}

/**
Start the build folder from the machine's copy, when there is a whole one
with an artifact the folder does not have.
*/
async function seed(
  share: PackageShare,
  copy: string,
  packages: string,
): Promise<void> {
  const kept = path.join(copy, PACKAGES);
  const shared = isWhole(kept) ? stateOf(kept) : undefined;
  if (shared === undefined) {
    return;
  }
  const used = new Date(share.now());
  utimesSync(path.join(copy, MARKER), used, used);
  const has = new Set(
    stateOf(packages)?.artifacts.map(({ checksum }) => checksum),
  );
  if (shared.artifacts.some(({ checksum }) => !has.has(checksum))) {
    await clonePackages(share, kept, packages);
  }
}

/**
When a build last started from the directory at `copy`, or `undefined` when it
was not made here, or is gone. A link was not, wherever it leads.
*/
function lastUsed(copy: string): number | undefined {
  const isDirectory =
    COPY_NAME.test(path.basename(copy)) &&
    lstatSync(copy, { throwIfNoEntry: false })?.isDirectory() === true;
  return isDirectory
    ? statSync(path.join(copy, MARKER), { throwIfNoEntry: false })?.mtimeMs
    : undefined;
}

/**
Remove the copies no build has started from for `UNUSED_MS`: each pin
that ever was would otherwise keep its own. One that cannot be removed is
said, and costs neither the others nor the copy just made.
*/
function prune(share: PackageShare): void {
  for (const name of readdirSync(share.store)) {
    const copy = path.join(share.store, name);
    // One that is not ours, or is gone, has no age to be too old by.
    if (share.now() - (lastUsed(copy) ?? Infinity) > UNUSED_MS) {
      try {
        // `force`: another build may have removed it first.
        rmSync(copy, { recursive: true, force: true });
      } catch (error) {
        share.progress(
          `guardrails: an unused copy of a build's packages could not be ` +
            `removed, so it still takes room (${String(error)})`,
        );
      }
    }
  }
}

/**
Make the directory of a new copy, and mark it. One that is there already
is used only when it was made here, and is dated as a new one is.
*/
function makeCopy(share: PackageShare, copy: string): void {
  // Answers the first directory it made, and nothing when all were there.
  if (mkdirSync(copy, { recursive: true }) !== undefined) {
    writeFileSync(path.join(copy, MARKER), '');
  }
  if (lastUsed(copy) === undefined) {
    throw new Error(`${copy} was not made by guardrails`);
  }
  const made = new Date(share.now());
  utimesSync(path.join(copy, MARKER), made, made);
}

/**
Leave the machine a copy of what the build unpacked, when it unpacked
something and there is none, or the one there is damaged: nothing else
would mend it, and every later build would unpack its own.
*/
async function keep(
  share: PackageShare,
  copy: string,
  packages: string,
): Promise<void> {
  const kept = path.join(copy, PACKAGES);
  const isEmpty = stateOf(packages)?.artifacts.length === 0;
  if (isEmpty || !isWhole(packages) || isWhole(kept)) {
    return;
  }
  makeCopy(share, copy);
  await clonePackages(share, packages, kept);
  prune(share);
}

async function orSay(
  share: PackageShare,
  step: () => Promise<void>,
): Promise<void> {
  try {
    await step();
  } catch (error) {
    share.progress(
      `guardrails: the build's unpacked packages were not shared, so this ` +
        `build folder may hold its own copy (${String(error)})`,
    );
  }
}

/**
Run `build` with its packages folder started from the machine's copy, and
leave the machine one when it had none.
*/
export async function withSharedPackages<Result>(
  share: PackageShare,
  build: () => Promise<Result>,
): Promise<Result> {
  const name = nameOf(share.pins);
  if (name === undefined) {
    return build();
  }
  const copy = path.join(share.store, name);
  const packages = path.join(share.derivedData, PACKAGES);
  await orSay(share, () => seed(share, copy, packages));
  const result = await build();
  // A build that changed its pins unpacked for the new ones, which are not
  // what this copy is named for. The next build keeps them.
  if (nameOf(share.pins) === name) {
    await orSay(share, () => keep(share, copy, packages));
  }
  return result;
}
