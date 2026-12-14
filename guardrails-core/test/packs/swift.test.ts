import { describe, expect, it } from 'vitest';

import type { Exec } from '../../src/exec.js';
import type { PackAnalyzer, StackConfig } from '../../src/packs/pack.js';
import { swiftPack } from '../../src/packs/swift.js';

const lint: PackAnalyzer = {
  tool: 'swiftlint',
  provider: 'swiftlint',
  minRung: 'stop',
  scope: 'changed-files',
};

function stack(keys: Partial<StackConfig> = {}): StackConfig {
  return {
    pack: 'swift',
    root: 'ios',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: [],
    ...keys,
  };
}

const globbed: [readonly string[], string][] = [];

const pack = swiftPack([lint], {
  exists: (file) => file === '/repo/ios/Packages/Domain/Package.swift',
  env: () => ({ HOME: '/h' }),
  glob: (patterns, cwd) => {
    globbed.push([patterns, cwd]);
    return ['ios/Packages/Domain/Tests/DomainTests/VerdictTests.swift'];
  },
});

interface Call {
  line: string;
  cwd: string | undefined;
  env: NodeJS.ProcessEnv | undefined;
}

function recorder(): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = (command, args, options) => {
    calls.push({
      line: [command, ...args].join(' '),
      cwd: options?.cwd,
      env: options?.env,
    });
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  };
  return { exec, calls };
}

describe('the Swift pack', () => {
  it('is the swift pack, holding the analyzer table it was given', () => {
    expect(pack.id).toBe('swift');
    expect(pack.analyzers).toStrictEqual([lint]);
  });

  it('runs no tests of its own (#338): it has no runTests', () => {
    expect('runTests' in pack).toBe(false);
  });

  it('calls a .swift file source, a file under a Tests directory a test, and the tool configs config', () => {
    expect(pack.isSourceFile('ios/Sources/Demo/A.swift')).toBe(true);
    expect(pack.isSourceFile('src/a.ts')).toBe(false);
    expect(pack.isTestFile('ios/Tests/DemoTests/A.swift')).toBe(true);
    expect(pack.isTestFile('ios/Sources/Demo/A.swift')).toBe(false);
    expect(pack.isConfigFile('ios/.swiftlint.yml')).toBe(true);
    expect(pack.isConfigFile('ios/notes.yml')).toBe(false);
  });

  it('calls a tool declared when the stack pins it, whatever package.json says', () => {
    const pinned = stack({ tools: { swiftlint: '0.65.1' } });
    expect(pack.isProviderDeclared(pinned, 'swiftlint', new Set())).toBe(true);
    expect(pack.isProviderDeclared(pinned, 'swiftformat', new Set())).toBe(
      false,
    );
    expect(
      pack.isProviderDeclared(stack(), 'swiftlint', new Set(['swiftlint'])),
    ).toBe(false);
  });

  it('calls xcodegen declared by a stack that names an app, pin or no pin', () => {
    const app = { xcodegen: 'ios/project.yml', scheme: 'DemoApp' };
    expect(pack.isProviderDeclared(stack({ app }), 'xcodegen', new Set())).toBe(
      true,
    );
    expect(
      pack.isProviderDeclared(stack({ app }), 'swiftlint', new Set()),
    ).toBe(false);
    expect(pack.isProviderDeclared(stack(), 'xcodegen', new Set())).toBe(false);
    expect(
      pack.isProviderDeclared(
        stack({ tools: { xcodegen: '2.49.0' } }),
        'xcodegen',
        new Set(),
      ),
    ).toBe(true);
  });

  it('calls jscpd declared when package.json names it, whatever the stack pins', () => {
    expect(pack.isProviderDeclared(stack(), 'jscpd', new Set(['jscpd']))).toBe(
      true,
    );
    expect(
      pack.isProviderDeclared(
        stack({ tools: { jscpd: '5.4.3' } }),
        'jscpd',
        new Set(['fallow']),
      ),
    ).toBe(false);
  });

  it('calls the toolchain itself declared by every Swift stack', () => {
    expect(pack.isProviderDeclared(stack(), 'swift', new Set())).toBe(true);
  });

  it('says how a tool is installed, and that the toolchain comes with Xcode', () => {
    expect(pack.installHint('swiftlint')).toBe(
      '`brew install swiftlint`, at the version the stack’s "tools" pins in guardrails.config.json',
    );
    expect(pack.installHint('jscpd')).toBe(
      '`npm install --save-dev --save-exact jscpd@5.4.3`',
    );
    expect(pack.installHint('swift')).toBe(
      'install Xcode, and point the stack’s "developerDir" in guardrails.config.json at its developer directory',
    );
  });

  describe('autofix', () => {
    it('formats, then lint-fixes, the files from the stack root', async () => {
      const { exec, calls } = recorder();
      await pack.autofix(
        {
          repoRoot: '/repo',
          stack: stack({ developerDir: '/Xcode' }),
          exec,
          resolveBin: (tool) => `/bin/${tool}`,
        },
        ['/repo/ios/Sources/Demo/A.swift', 'ios/Sources/Demo/B.swift'],
      );
      const files =
        '/repo/ios/Sources/Demo/A.swift /repo/ios/Sources/Demo/B.swift';
      expect(calls).toStrictEqual([
        {
          line: `/bin/swiftformat ${files} --quiet`,
          cwd: '/repo/ios',
          env: { HOME: '/h', DEVELOPER_DIR: '/Xcode' },
        },
        {
          line: `/bin/swiftlint lint --fix --quiet ${files}`,
          cwd: '/repo/ios',
          env: { HOME: '/h', DEVELOPER_DIR: '/Xcode' },
        },
      ]);
    });

    it('leaves the environment’s developer directory alone when the stack names none', async () => {
      const { exec, calls } = recorder();
      await pack.autofix(
        { repoRoot: '/repo', stack: stack(), exec, resolveBin: (tool) => tool },
        ['ios/A.swift'],
      );
      expect(calls.map(({ env }) => env)).toStrictEqual([
        { HOME: '/h' },
        { HOME: '/h' },
      ]);
    });
  });

  it('attributes a file to its package and target', () => {
    const ownerOf = pack.ownerOf({ repoRoot: '/repo', stack: stack() });
    expect(ownerOf('ios/Packages/Domain/Sources/Domain/A.swift')).toBe(
      'ios/Packages/Domain:Domain',
    );
    expect(ownerOf('ios/App/Main.swift')).toBeUndefined();
  });

  it('finds a source file’s tests in the test target named for its target', () => {
    const coveringTests = pack.coveringTests({
      repoRoot: '/repo',
      stack: stack(),
    });
    expect(
      coveringTests('ios/Packages/Domain/Sources/Domain/Verdict.swift'),
    ).toStrictEqual([
      'ios/Packages/Domain/Tests/DomainTests/VerdictTests.swift',
    ]);
    expect(globbed).toStrictEqual([
      [['ios/Packages/Domain/Tests/DomainTests/**/*.swift'], '/repo'],
    ]);
    expect(coveringTests('ios/App/Main.swift')).toBeUndefined();
  });
});
