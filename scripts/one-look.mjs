/**
 * An ESLint rule for this repository only: a file is looked at once.
 *
 * `existsSync(file)` and then `readFileSync(file)` asks the file system
 * twice, and the file can be deleted or replaced in between. So the calls
 * that only look are kept to `guardrails-core/src/open-once.ts`, whose
 * functions open a file and answer from that, and to the files listed here.
 *
 * It follows a name from where `fs` is brought in: an import of any form, a
 * `require`, or a dynamic `import()`. It does not follow `fs` once it is
 * handed on: put in a second variable, passed to a function, or read with a
 * name made at run time.
 */

/**
 * Files that may look, each with why. A listed file that no longer does fails
 * `one-look.test.mjs`, so the list only shrinks.
 */
export const MAY_LOOK = {
  '.agents/guardrails.mts':
    'separate change: adopters’ copies must match this file',
  'guardrails-core/antigravity.mts':
    'separate change, with .agents/guardrails.mts',
  'guardrails-core/src/add-only-grant.ts':
    'asks what is there without following a link; a target gone since is refused',
  'guardrails-core/src/cli-core.ts':
    'asks only whether a repository has a config',
  'guardrails-core/src/command-lock.ts':
    'needs one time stamp, and answers from that one look',
  'guardrails-core/src/commit-pass.ts':
    'asks only which stacks have a node_modules',
  'guardrails-core/src/gate-run-log.ts':
    'needs one size, and answers from that one look',
  'guardrails-core/src/gate.ts': 'asks only whether a snapshot is there',
  'guardrails-core/src/hook-io.ts':
    'asks only where a tool is installed; starting it fails if it is gone',
  'guardrails-core/src/import-graph.ts':
    'asks only whether a sibling is a file',
  'guardrails-core/src/is-directory.ts': 'is that one question',
  'guardrails-core/src/lock-holder.ts':
    'asks only whether the build put a plugin beside it',
  'guardrails-core/src/loop-additions.ts':
    'asks only which recorded files are still there',
  'guardrails-core/src/repo-root.ts': 'asks only where the nearest .git is',
  'guardrails-core/src/scaffold/detect.ts':
    'asks only which files a repository has',
  'guardrails-core/src/scope.ts':
    'needs one time stamp, and answers from that one look',
  'guardrails-core/src/ship.ts':
    'asks early, to say so before the push; the read after it reports its own error',
  'guardrails-core/src/state-store.ts':
    'sweeps old files, and passes over one that is gone',
  'guardrails-core/src/swift-pack/analyzers.ts':
    'asks only whether a package or a tool is there',
  'guardrails-core/src/swift-pack/shared-packages.ts':
    'a copy that is gone costs a message, never the build',
  'guardrails-core/src/swift-pack/swift-mutate-analyzer.ts':
    'asks only whether the build put the runner beside it',
  'guardrails-core/src/verify/index.ts':
    'needs one time stamp, and answers from that one look',
  'guardrails-core/src/verify/npm-peers-adapter.ts':
    'asks only whether there is an npm lockfile',
  'guardrails-core/src/workspaces.ts':
    'asks only which directory has a package.json',
  'scripts/live-codex-fixtures.mjs': 'works in directories it made itself',
  'scripts/live-codex-observe.mjs': 'works in directories its test made',
  'scripts/live-codex.mjs': 'works in directories it made itself',
  'scripts/smoke-tarball.mjs': 'works in directories it made itself',
};

const LOOKS = new Set(['existsSync', 'statSync', 'lstatSync', 'accessSync']);
const PROMISED_LOOKS = new Set(['stat', 'lstat', 'access']);

/** What a module gives: its own calls, or the promised ones. */
const MODULES = new Map([
  ['fs', 'fs'],
  ['node:fs', 'fs'],
  ['fs/promises', 'promises'],
  ['node:fs/promises', 'promises'],
]);

function isLook(kind, name) {
  return (kind === 'fs' ? LOOKS : PROMISED_LOOKS).has(name);
}

/** The name a specifier, a property or a member is read by, when it is fixed. */
function nameOf(node, isComputed = false) {
  if (node.type === 'Identifier') return isComputed ? undefined : node.name;
  return node.type === 'Literal' ? String(node.value) : undefined;
}

export const oneLook = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      look:
        '`{{name}}` looks at a path that can change before it is used. Use ' +
        'textIfPresent, withRegularFile, realPathIfPresent, entryNames or ' +
        'writeIfAbsent from guardrails-core/src/open-once.ts, which look ' +
        'once. If nothing is done with the path afterwards, add the file to ' +
        'MAY_LOOK in scripts/one-look.mjs with the reason.',
    },
  },
  create(context) {
    const { sourceCode } = context;

    function report(node, name) {
      context.report({ node, messageId: 'look', data: { name } });
    }

    /** What `node` evaluates to: `fs`, its promises, or neither. */
    function kindOf(node) {
      switch (node?.type) {
        case 'AwaitExpression': {
          return kindOf(node.argument);
        }
        case 'ImportExpression': {
          return MODULES.get(node.source.value);
        }
        case 'CallExpression': {
          return node.callee.type === 'Identifier' &&
            node.callee.name === 'require'
            ? MODULES.get(node.arguments[0]?.value)
            : undefined;
        }
        case 'MemberExpression': {
          return kindOf(node.object) === undefined
            ? undefined
            : memberKind(kindOf(node.object), memberName(node));
        }
        case 'Identifier': {
          return kindOfVariable(node);
        }
        default: {
          return undefined;
        }
      }
    }

    function memberName(node) {
      return nameOf(node.property, node.computed);
    }

    function memberKind(kind, name) {
      if (name === 'default') return kind;
      return kind === 'fs' && name === 'promises' ? 'promises' : undefined;
    }

    function kindOfVariable(identifier) {
      let scope = sourceCode.getScope(identifier);
      while (scope !== null && !scope.set.has(identifier.name)) {
        scope = scope.upper;
      }
      const [definition] = scope?.set.get(identifier.name)?.defs ?? [];
      if (definition?.type === 'ImportBinding') {
        const kind = MODULES.get(definition.parent.source.value);
        return definition.node.type === 'ImportSpecifier' && kind !== undefined
          ? memberKind(kind, nameOf(definition.node.imported))
          : kind;
      }
      return definition?.type === 'Variable' &&
        definition.node.id.type === 'Identifier'
        ? kindOf(definition.node.init)
        : undefined;
    }

    /** Each look a `{ … }` takes out of a value of this kind. */
    function checkPattern(pattern, kind) {
      for (const property of pattern.properties) {
        if (property.type !== 'Property') continue;
        const name = nameOf(property.key, property.computed);
        if (isLook(kind, name)) report(property, name);
        const inner = memberKind(kind, name);
        if (inner !== undefined && property.value.type === 'ObjectPattern') {
          checkPattern(property.value, inner);
        }
      }
    }

    function checkSpecifiers(node, imported) {
      const kind = MODULES.get(node.source?.value);
      if (kind === undefined) return;
      for (const specifier of node.specifiers) {
        const name = specifier[imported] && nameOf(specifier[imported]);
        if (isLook(kind, name)) report(specifier, name);
      }
    }

    return {
      ImportDeclaration(node) {
        checkSpecifiers(node, 'imported');
      },
      ExportNamedDeclaration(node) {
        checkSpecifiers(node, 'local');
      },
      ExportAllDeclaration(node) {
        if (MODULES.has(node.source.value)) report(node, '*');
      },
      VariableDeclarator(node) {
        const kind =
          node.id.type === 'ObjectPattern' ? kindOf(node.init) : undefined;
        if (kind !== undefined) checkPattern(node.id, kind);
      },
      MemberExpression(node) {
        const name = memberName(node);
        const kind = kindOf(node.object);
        if (kind !== undefined && isLook(kind, name)) report(node, name);
      },
    };
  },
};
