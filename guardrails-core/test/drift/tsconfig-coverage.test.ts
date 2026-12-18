import path from 'node:path';

import ts from 'typescript';
import { expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '../../..');

function projectFiles(config: string): ReadonlySet<string> {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    path.join(root, config),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(diagnostic) {
        throw new Error(
          ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
        );
      },
    },
  );
  expect(parsed?.errors).toEqual([]);
  return new Set(parsed?.fileNames);
}

it('includes the whole package in the root project checked by the hooks (#312)', () => {
  const checked = projectFiles('tsconfig.json');
  const core = projectFiles('guardrails-core/tsconfig.json');
  expect(core.has(path.join(root, 'guardrails-core/src/cli.ts'))).toBe(true);
  expect([...core].filter((file) => !checked.has(file))).toEqual([]);
});
