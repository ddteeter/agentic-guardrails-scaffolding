import { realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function available(directory) {
  const { bavail, bsize } = statfsSync(directory);
  return bavail * bsize;
}

// Keep this receipt after exit, even after a crash. A supervisor retry may
// arrive hours later, when a PID lock would no longer protect the machine.
export function reserveAttempt(directory, key, bytes = available(directory)) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(key))
    throw new Error('Invalid attempt identifier');
  if (bytes < 5 * 1024 ** 3)
    throw new Error('Insufficient free space for live Codex (5 GiB minimum)');
  try {
    writeFileSync(
      path.join(directory, '.started-' + key),
      new Date().toISOString(),
      { flag: 'wx' },
    );
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(
      'Attempt already started: ' +
        key +
        '. Use a new --attempt=NAME only for an intentional retry.',
    );
  }
}

export function withCopies(body) {
  const copies = [];
  try {
    return body((directory) => {
      if (
        path.basename(directory) !== 'node_modules' ||
        realpathSync(directory) !== directory
      )
        throw new Error('Unexpected dependency path');
      copies.push(directory);
    });
  } finally {
    for (const directory of copies) {
      if (realpathSync(directory) !== directory)
        throw new Error('Dependency path changed during evaluation');
      rmSync(directory, { recursive: true });
    }
  }
}
