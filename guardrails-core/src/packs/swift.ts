/**
The Swift pack (GR-07). Like the TypeScript pack it is handed its
analyzer table, which lives with its runners in `swift-pack/analyzers.ts`.

A Swift stack's tools are not npm packages: a tool is "declared" when the
stack's `tools` block pins it, and it is installed with Homebrew. jscpd
(`swift-dupes`) is the one that is: it is declared by the repository's
`package.json`, and installed with npm at guardrails-core's own pin.
*/

import path from 'node:path';

import { CONFIG_FILE_NAME } from '../config.js';
import type { SwiftSeams } from '../swift-pack/analyzers.js';
import { conventionalTests, ownerIn } from '../swift-pack/packages.js';
import { JSCPD_VERSION } from '../swift-pack/tool-versions.js';
import type { PackAnalyzer, StackPack } from './pack.js';
import {
  isSwiftBuildInput,
  isSwiftConfigFile,
  isSwiftFile,
  isSwiftTestFile,
} from './swift-files.js';

/**
What the pack reads from disk and the environment; injected in tests.
*/
type SwiftPackSeams = Pick<SwiftSeams, 'exists' | 'env' | 'glob'>;

/**
The provider that is the toolchain itself: it comes with Xcode.
*/
const TOOLCHAIN = 'swift';

/**
The provider that is an npm package.
*/
const JSCPD = 'jscpd';

/**
The provider of the app build, which a stack asks for by naming an app.
*/
const XCODEGEN = 'xcodegen';

export function swiftInstallHint(provider: string): string {
  if (provider === TOOLCHAIN) {
    return (
      `install Xcode, and point the stack’s "developerDir" in ` +
      `${CONFIG_FILE_NAME} at its developer directory`
    );
  }
  return provider === JSCPD
    ? `\`npm install --save-dev --save-exact jscpd@${JSCPD_VERSION}\``
    : `\`brew install ${provider}\`, at the version the stack’s "tools" ` +
        `pins in ${CONFIG_FILE_NAME}`;
}

function manifestProbe(
  seams: SwiftPackSeams,
  repoRoot: string,
): (directory: string) => boolean {
  return (directory) =>
    seams.exists(path.join(repoRoot, directory, 'Package.swift'));
}

export function swiftPack<Analyzer extends PackAnalyzer>(
  analyzers: readonly Analyzer[],
  seams: SwiftPackSeams,
): StackPack<Analyzer> {
  return {
    id: 'swift',
    isSourceFile: isSwiftFile,
    isTestFile: isSwiftTestFile,
    isConfigFile: isSwiftConfigFile,
    isBuildInput: isSwiftBuildInput,
    analyzers,
    // What a Swift stack asked for is what it pinned, and every Swift
    // stack asks for the toolchain. The manifest is consulted for jscpd
    // alone, which is an npm package and has no pin of the stack's. A
    // stack that names an app has asked for XcodeGen whether or not it
    // pinned it: the app build then says the pin is missing, where an
    // undeclared tool would build nothing and say nothing.
    isProviderDeclared: (stack, provider, manifest) =>
      provider === JSCPD
        ? manifest.has(JSCPD)
        : provider === TOOLCHAIN ||
          stack.tools?.[provider] !== undefined ||
          (provider === XCODEGEN && stack.app !== undefined),
    installHint: swiftInstallHint,
    // The format first, so the lint corrections are made to formatted code.
    // Neither is pin-checked or held to an Xcode here: autofix is silent and
    // best-effort, and the Stop rung's own run of both tools is where a
    // wrong version or a missing toolchain is reported.
    autofix: async (run, files) => {
      const absolute = files.map((file) => path.resolve(run.repoRoot, file));
      const options = {
        cwd: path.join(run.repoRoot, run.stack.root),
        env: {
          ...seams.env(),
          ...(run.stack.developerDir !== undefined && {
            DEVELOPER_DIR: run.stack.developerDir,
          }),
        },
      };
      await run.exec(
        run.resolveBin('swiftformat'),
        [...absolute, '--quiet'],
        options,
      );
      await run.exec(
        run.resolveBin('swiftlint'),
        ['lint', '--fix', '--quiet', ...absolute],
        options,
      );
    },
    ownerOf: (context) =>
      ownerIn(context.stack.root, manifestProbe(seams, context.repoRoot)),
    // By convention for now (`Tests/<Target>Tests/`); which test targets
    // really depend on a file's target is a `dump-package` fact.
    coveringTests: (context) =>
      conventionalTests(
        context.stack.root,
        manifestProbe(seams, context.repoRoot),
        (directory) =>
          seams.glob([`${directory}/**/*.swift`], context.repoRoot),
      ),
  };
}
