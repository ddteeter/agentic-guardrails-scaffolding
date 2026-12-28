/**
`tool-config-escape` (GR-04): an added line in a Swift tool's own config
that switches a check off. These files are not source, so no line
signature applies; what matters is which key an added line sits under.
*/

import { describe, expect, it } from 'vitest';

import { toolConfigAuditor } from '../src/audit-tool-config.js';

/**
The post-change file could not be read, so what is above the hunk is unknown.
*/
const UNREADABLE = 'unreadable';

function noLines(): string[] {
  return [];
}

/**
The post-change file itself could not be read.
*/
function noSource(): undefined {
  return;
}

/**
Feed `lines` (each `+added` or ` context`) through the auditor for `file`,
given the post-change lines above the hunk, and answer the added lines it
called a weakening, as `audit.ts` does.
*/
function flagged(
  file: string,
  lines: readonly string[],
  before: readonly string[] | typeof UNREADABLE = [],
): string[] {
  const auditor = toolConfigAuditor(
    file,
    () => (before === UNREADABLE ? undefined : before),
    noSource,
  );
  if (auditor === undefined) {
    throw new Error(`${file} has no tool-config auditor`);
  }
  // Every line is read, in order; only an added one can be a finding.
  return lines.filter(
    (line) => auditor.line(line.slice(1)) && line.startsWith('+'),
  );
}

describe('which files have a tool-config rule', () => {
  it.each([
    '.swiftlint.yml',
    'ios/.swiftlint.yml',
    'ios/Packages/DialedDomain/.swiftlint.yml',
    '.swiftformat',
    'ios/.swiftformat',
    '.periphery.yml',
    'ios/.periphery.yml',
    'guardrails-imports.json',
    'ios/guardrails-imports.json',
    'guardrails.config.json',
    'sgconfig.yml',
    'ios/sgconfig.yml',
    '.jscpd.json',
    'ios/.jscpd.json',
    '.config/jscpd.json',
    'ios/.config/jscpd.json',
    'ios/.config/.jscpd.json',
    'package.json',
    'ios/package.json',
  ])('%s does', (file) => {
    expect(toolConfigAuditor(file, noLines, noSource)).toBeDefined();
  });

  it.each([
    'ios/App/Model.swift',
    'swiftlint.yml',
    'ios/.swiftlint.yml.bak',
    'ios/not.swiftformat',
    'project.yml',
    'ios/guardrails.config.json',
    'my-guardrails.config.json',
    'ios/my-guardrails-imports.json',
    'ios/guardrails-imports.json.bak',
    'jscpd.json',
    'ios/jscpd.json',
    'ios/config/jscpd.json',
    'ios/my.config/jscpd.json',
    'ios/.config/my-jscpd.json',
    'ios/.jscpd.json.bak',
    'ios/.jscpdrc',
    'ios/my-package.json',
    'package-lock.json',
  ])('%s does not', (file) => {
    expect(toolConfigAuditor(file, noLines, noSource)).toBeUndefined();
  });
});

/**
A reader of the lines above a hunk that counts how often it is asked.
*/
function counting(): { above: () => string[]; calls: () => number } {
  let calls = 0;
  return {
    above: () => {
      calls += 1;
      return [];
    },
    calls: () => calls,
  };
}

describe('the lines above the hunk', () => {
  it.each([
    ['not asked for when the file is no tool config', 'src/a.ts', 0],
    [
      'not asked for by .swiftformat, whose lines stand alone',
      '.swiftformat',
      0,
    ],
    [
      'not asked for by the import rules, where every added line counts',
      'guardrails-imports.json',
      0,
    ],
    ['asked for once by a YAML config', '.swiftlint.yml', 1],
    [
      'not asked for by .periphery.yml, where every added line counts',
      '.periphery.yml',
      0,
    ],
    ['asked for once by guardrails’ own config', 'guardrails.config.json', 1],
    [
      'not asked for by a jscpd config, where every added line counts',
      'ios/.config/jscpd.json',
      0,
    ],
    ['asked for once by a package.json', 'package.json', 1],
  ])('are %s', (_label, file, asked) => {
    const probe = counting();
    toolConfigAuditor(file, probe.above, noSource);
    expect(probe.calls()).toBe(asked);
  });
});

describe('guardrails-imports.json', () => {
  const file = 'ios/guardrails-imports.json';

  it('flags every added line that holds something: the file is the stack’s boundaries', () => {
    expect(
      flagged(file, [
        ' {',
        '   "layers": {',
        '+    "domain": ["DialedDomain", "DialedAdapters"],',
        '   },',
        '   "forbidden": [',
        '+    { "name": "domain-has-no-ui", "from": "domain", "modules": [] }',
        '   ]',
        ' }',
      ]),
    ).toEqual([
      '+    "domain": ["DialedDomain", "DialedAdapters"],',
      '+    { "name": "domain-has-no-ui", "from": "domain", "modules": [] }',
    ]);
  });

  it('does not flag an added blank line, or a context line', () => {
    expect(flagged(file, ['+', '+   ', ' "layers": {}'])).toEqual([]);
  });
});

describe('.swiftlint.yml', () => {
  const file = 'ios/.swiftlint.yml';

  it('leaves alone a rule turned on: an item or a list under opt_in_rules or analyzer_rules', () => {
    const lines = [
      '+opt_in_rules:',
      '+  - force_unwrapping',
      '+analyzer_rules: [unused_import, unused_declaration]',
      '+opt_in_rules: [',
      '+  empty_count,',
      '+]',
      '+"opt_in_rules":',
      '+  - force_try',
      "+'analyzer_rules':",
      '+  - capture_variable',
    ];
    expect(flagged(file, lines)).toEqual([]);
  });

  it('leaves `strict: true` alone, and nothing else that key can say', () => {
    expect(
      flagged(file, [
        '+strict: true',
        '+strict : true # every finding blocks',
        '+strict: false',
        '+strict:',
        '+  true',
        '+strict: yes',
      ]),
    ).toEqual(['+strict: false', '+strict:', '+  true', '+strict: yes']);
  });

  it.each([
    'disabled_rules: [force_cast]',
    'excluded: [Pods]',
    'only_rules: [colon]',
    'child_config: loose.yml',
    'parent_config: ../loose.yml',
    'included: [Sources/Empty]',
    'lenient: true',
    'baseline: baseline.json',
    'warning_threshold: 500',
    'force_cast: warning',
    'line_length: 400',
    'custom_rules:',
    'not_opt_in_rules: [a]',
    'opt_in_rules_extra: [a]',
  ])(
    'flags the added key line %j: it is not one that only turns a rule on',
    (line) => {
      expect(flagged(file, [`+${line}`])).toEqual([`+${line}`]);
    },
  );

  it.each([
    '"disabled_rules": [force_cast]',
    "'disabled_rules': [force_cast]",
    '"excluded":',
    '"strict": false',
  ])('reads the quoted key of %j as the key it is', (line) => {
    expect(flagged(file, [' opt_in_rules:', '   - a', `+${line}`])).toEqual([
      `+${line}`,
    ]);
  });

  it('flags every line under a key it flags, to the next key', () => {
    expect(
      flagged(file, [
        ' disabled_rules:',
        '   - line_length',
        '+  - force_cast',
        ' identifier_name:',
        '+  excluded:',
        '+    - id',
        ' opt_in_rules:',
        '+  - force_try',
      ]),
    ).toEqual(['+  - force_cast', '+  excluded:', '+    - id']);
  });

  it.each([
    '  - {disabled_rules: [a]}',
    '  ? disabled_rules',
    '  - a: b',
    '  - "a"',
    '  - a # b',
    '  - *anchor',
  ])(
    'under a rule list, leaves alone only what is rule names and list punctuation: %j',
    (line) => {
      const isPlain = line === '  - a # b';
      expect(flagged(file, [' opt_in_rules:', `+${line}`])).toEqual(
        isPlain ? [] : [`+${line}`],
      );
    },
  );

  it('flags a rule list’s own line when it holds more than rule names', () => {
    expect(flagged(file, ['+opt_in_rules: {disabled_rules: [a]}'])).toEqual([
      '+opt_in_rules: {disabled_rules: [a]}',
    ]);
  });

  it('reads a context line as well as an added one to know the key', () => {
    expect(
      flagged(file, [' opt_in_rules:', ' excluded:', '+  - Pods']),
    ).toEqual(['+  - Pods']);
    expect(
      flagged(file, [' excluded:', ' opt_in_rules:', '+  - force_try']),
    ).toEqual([]);
  });

  it('leaves a blank or comment-only line alone, and keeps its place', () => {
    expect(
      flagged(file, [
        ' disabled_rules:',
        '+',
        '+   ',
        '+  # opt_in_rules: not a key, a comment',
        '+# nor is this',
        '+  - todo',
      ]),
    ).toEqual(['+  - todo']);
  });

  it('takes the key above the hunk from the file when it can be read', () => {
    expect(flagged(file, ['+  - todo'], ['disabled_rules:', '  - a'])).toEqual([
      '+  - todo',
    ]);
    expect(flagged(file, ['+  - todo'], ['opt_in_rules:', '  - a'])).toEqual(
      [],
    );
    expect(
      flagged(
        file,
        ['+  - todo'],
        ['disabled_rules:', '  - a', 'opt_in_rules:'],
      ),
    ).toEqual([]);
  });

  it('takes a key only from the start of a line: a `name:` inside an item is no key', () => {
    // The item holds a colon, so it is flagged itself; what matters is that
    // it does not move the key, so the next item is still under opt_in_rules.
    expect(
      flagged(file, [' opt_in_rules:', '   - x: y', '+  - force_try']),
    ).toEqual([]);
    // Positive control: a real key line does move the key.
    expect(
      flagged(file, [' opt_in_rules:', ' x: y', '+  - force_try']),
    ).toEqual(['+  - force_try']);
  });

  it('flags a list item at the top of a file, where it is under no key', () => {
    expect(flagged(file, ['+  - todo'], [])).toEqual(['+  - todo']);
  });

  it('flags a list item whose key it cannot know: over-match rather than miss', () => {
    // Documented limit: without the post-change file, a hunk that begins
    // inside a list could be under any key.
    expect(flagged(file, ['+  - todo'], UNREADABLE)).toEqual(['+  - todo']);
    // A key line settles it either way.
    expect(
      flagged(file, ['+opt_in_rules:', '+  - force_try'], UNREADABLE),
    ).toEqual([]);
  });
});

describe('.periphery.yml', () => {
  const file = 'ios/.periphery.yml';

  it('flags every added line that holds something: no key of this file tightens the scan', () => {
    const lines = [
      '+retain_public: true',
      '+report_exclude:',
      '+  - "**/*.swift"',
      '+index_exclude: [Sources/**]',
      '+exclude_targets: [Core]',
      '+exclude_tests: true',
      '+targets:',
      '+  - App',
      '+baseline: baseline.json',
      '+"retain_objc_accessible": true',
    ];
    expect(flagged(file, lines)).toEqual(lines);
  });

  it('leaves a blank line, a comment and a context line alone', () => {
    expect(
      flagged(file, ['+', '+   ', '+# report_exclude: x', ' skip_build: true']),
    ).toEqual([]);
  });

  it('needs no lines above the hunk', () => {
    expect(flagged(file, ['+  - App'], UNREADABLE)).toEqual(['+  - App']);
  });
});

describe('.swiftformat', () => {
  const file = 'ios/.swiftformat';

  // Measured with SwiftFormat 0.64.7: of its options, these three narrow
  // what `--lint` reports when a config file holds them. (`--lenient`,
  // `--report`, `--reporter` and `--quiet` are refused in a config file.)
  it('flags an added --disable, --exclude or --rules', () => {
    const lines = [
      '+--disable redundantSelf,trailingCommas',
      '+  --exclude Generated',
      '+--exclude',
      '+--rules indent',
      '+--disable=all',
    ];
    expect(flagged(file, lines)).toEqual(lines);
  });

  it('leaves every other option alone', () => {
    expect(
      flagged(file, [
        '+--indent 2',
        '+--enable isEmpty',
        '+--swift-version 6.2',
        '+--disabled-thing x',
        '+--excluded x',
        '+--rules-of-thumb x',
        '+--unexclude Generated',
        '+--lint-only indent',
        '+# --disable redundantSelf',
        '+--indent 4 # --disable nothing',
      ]),
    ).toEqual([]);
  });

  it('finds the option wherever it stands on the line', () => {
    expect(flagged(file, ['+--indent 2 --disable redundantSelf'])).toEqual([
      '+--indent 2 --disable redundantSelf',
    ]);
  });

  it('needs no lines above the hunk: every line stands alone', () => {
    expect(flagged(file, ['+--disable x'], UNREADABLE)).toEqual([
      '+--disable x',
    ]);
  });
});

describe('sgconfig.yml', () => {
  const file = 'ios/sgconfig.yml';

  it('flags every added line that holds something: the file says which rules ast-grep loads', () => {
    const lines = ['+ruleDirs:', '+  - empty-rules', '+"ruleDirs": [none]'];
    expect(flagged(file, lines)).toEqual(lines);
    expect(flagged('sgconfig.yml', lines)).toEqual(lines);
  });

  it('leaves a blank line, a comment and a context line alone', () => {
    expect(flagged(file, ['+', '+# ruleDirs: x', ' ruleDirs:'])).toEqual([]);
  });
});

describe('an ast-grep rule file', () => {
  const RULE = [
    'id: no-force-try',
    'language: swift',
    'severity: error',
    'rule:',
    '  pattern: try! $A',
  ];

  /**
  The added lines the auditor for `file`, whose text is `source`, flags.
  */
  function flaggedIn(
    file: string,
    source: readonly string[] | undefined,
    lines: readonly string[],
  ): string[] | undefined {
    const auditor = toolConfigAuditor(file, noLines, () => source?.join('\n'));
    return auditor === undefined
      ? undefined
      : lines.filter(
          (line) => auditor.line(line.slice(1)) && line.startsWith('+'),
        );
  }

  it.each(['ios/rules/no-force-try.yml', 'rules/x.yaml', 'a.yml'])(
    'is known by what it holds, wherever it is: %s',
    (file) => {
      const lines = ['+severity: hint', '+ignores:', '+  - Sources/**'];
      expect(flaggedIn(file, [...RULE, ...lines], lines)).toEqual(lines);
    },
  );

  it('flags every added line that holds something, the rule itself included', () => {
    const lines = ['+  pattern: try! $NEVER_MATCHES', '+', '+# note', ' id: x'];
    expect(flaggedIn('rules/a.yml', RULE, lines)).toEqual([
      '+  pattern: try! $NEVER_MATCHES',
    ]);
  });

  it('is known with its keys in quotes, and as one document of several', () => {
    const quoted = ['"id": a', "'language': swift", '"rule":', '  kind: x'];
    expect(flaggedIn('rules/a.yml', quoted, ['+severity: off'])).toEqual([
      '+severity: off',
    ]);
    expect(
      flaggedIn('rules/a.yml', [...RULE, '---', ...RULE], ['+severity: off']),
    ).toEqual(['+severity: off']);
  });

  it('is known with space between a key and its colon', () => {
    const spaced = ['id : a', 'language : swift', 'rule :', '  kind: x'];
    expect(flaggedIn('rules/a.yml', spaced, ['+severity: off'])).toEqual([
      '+severity: off',
    ]);
  });

  it.each([
    ['one with no id', RULE.slice(1)],
    [
      'one with no language',
      RULE.filter((line) => !line.startsWith('language')),
    ],
    ['one with no rule', RULE.slice(0, 3)],
    ['one whose keys are nested', RULE.map((line) => `  ${line}`)],
    ['one that cannot be read', undefined],
  ])('a YAML file is not a rule file: %s', (_label, source) => {
    expect(
      flaggedIn('.github/workflows/ci.yml', source, ['+severity: off']),
    ).toBeUndefined();
  });

  it('is never a file that is not YAML, whatever it holds', () => {
    expect(flaggedIn('rules/a.json', RULE, ['+severity: off'])).toBeUndefined();
    expect(flaggedIn('rules/yml', RULE, ['+severity: off'])).toBeUndefined();
  });

  it('is never a file whose name only begins like a YAML one', () => {
    expect(
      flaggedIn('rules/a.yml.bak', RULE, ['+severity: off']),
    ).toBeUndefined();
    expect(
      flaggedIn('rules/a.yaml.orig', RULE, ['+severity: off']),
    ).toBeUndefined();
    expect(flaggedIn('rules/a.yml', RULE, ['+severity: off'])).toEqual([
      '+severity: off',
    ]);
  });

  it('is not asked for its text when its name already settles the rule', () => {
    let asked = 0;
    const source = (): string => {
      asked += 1;
      return RULE.join('\n');
    };
    for (const file of ['.swiftlint.yml', 'sgconfig.yml', 'src/a.ts']) {
      toolConfigAuditor(file, noLines, source);
    }
    expect(asked).toBe(0);
  });
});

describe('guardrails.config.json: what Swift mutation testing covers', () => {
  const file = 'guardrails.config.json';

  it('flags an added line under mutate, mutateExclude or operators, and the key’s own line', () => {
    expect(
      flagged(file, [
        ' {',
        '   "stacks": [',
        '     {',
        '       "pack": "swift",',
        '+      "root": "ios",',
        '       "mutate": [',
        '+        "ios/Packages/*/Sources/**",',
        '         "ios/Packages/Features/*/Sources/**"',
        '       ],',
        '+      "mutateExclude": ["ios/Packages/FeatureUI/**"],',
        '       "mutation": {',
        '+        "workers": 4,',
        '         "operators": [',
        '+          "EqualityOperator"',
        '         ]',
        '       },',
        '+      "debugTargets": ["DialedDebugHooks"]',
        '     }',
        '   ]',
        ' }',
      ]),
    ).toStrictEqual([
      '+      "root": "ios",',
      '+        "ios/Packages/*/Sources/**",',
      '+      "mutateExclude": ["ios/Packages/FeatureUI/**"],',
      '+        "workers": 4,',
      '+          "EqualityOperator"',
      '+      "debugTargets": ["DialedDebugHooks"]',
    ]);
  });

  it('flags a line that only closes a list it sits under, and nothing after the next key', () => {
    expect(
      flagged(file, [
        '       "mutateExclude": [',
        '+        "ios/Gen/**"',
        '+      ],',
        '+      "tools": { "swiftlint": "0.65.1" },',
        '+      "packages": ["ios/Packages/*"]',
      ]),
    ).toStrictEqual(['+        "ios/Gen/**"', '+      ],']);
  });

  it('reads the key a hunk begins under from the lines above it', () => {
    const before = ['{', '  "swift": [', '    {', '      "mutate": ['];

    expect(flagged(file, ['+        "ios/More/**",'], before)).toStrictEqual([
      '+        "ios/More/**",',
    ]);
    expect(
      flagged(
        file,
        ['+        "ios/More/**",'],
        [...before, '      ],', '      "packages": ['],
      ),
    ).toStrictEqual([]);
  });

  it('flags nothing in a config that never names those keys', () => {
    expect(
      flagged(file, [
        ' {',
        '+  "baseBranch": "main",',
        '   "sanctionedSuppressions": [',
        '+    { "key": "src/a.ts|cast-any|x as any", "reason": "mutate nothing" }',
        '   ],',
        '+  "analyzers": { "swift-mutate": "required" }',
        ' }',
      ]),
    ).toStrictEqual([]);
  });

  it('does not take a key that merely contains one of the names', () => {
    expect(
      flagged(file, [
        '+  "mutateMore": ["a"],',
        '+  "premutate": ["b"],',
        '+  "operatorsList": ["c"]',
      ]),
    ).toStrictEqual([]);
  });

  it('flags nothing when the lines above the hunk cannot be read: this file is every repository’s, and most have no Swift', () => {
    expect(
      flagged(file, ['+    "ios/More/**",', '+  ],'], UNREADABLE),
    ).toStrictEqual([]);
    // A key inside the hunk is still read.
    expect(
      flagged(
        file,
        ['+    "x",', '+  "mutate": [', '+    "ios/**"'],
        UNREADABLE,
      ),
    ).toStrictEqual(['+  "mutate": [', '+    "ios/**"']);
  });

  it('ignores blank lines', () => {
    expect(flagged(file, ['   "mutate": [', '+', '+   '])).toStrictEqual([]);
  });

  it('flags a stack written on one line that names one of the keys, wherever on the line', () => {
    expect(
      flagged(file, [
        '   "swift": [',
        '+    { "pack": "swift", "root": "ios", "mutate": ["ios/**"] },',
        '+    { "pack": "swift", "root": "mac", "packages": ["mac/*"] }',
        '   ]',
      ]),
    ).toStrictEqual([
      '+    { "pack": "swift", "root": "ios", "mutate": ["ios/**"] },',
    ]);
  });

  it('reads a key with space before its colon, and takes the last key of a line for what follows', () => {
    expect(
      flagged(file, [
        '+  "mutateExclude" : [',
        '+    "ios/Gen/**"',
        '+  ], "packages": [',
        '+    "ios/Packages/*"',
        '+  ], "tools": {}, "operators": [',
        '+    "MethodSwap"',
      ]),
    ).toStrictEqual([
      '+  "mutateExclude" : [',
      '+    "ios/Gen/**"',
      '+  ], "tools": {}, "operators": [',
      '+    "MethodSwap"',
    ]);
  });

  it('flags a line that names one of the keys even when another key follows it, and nothing after', () => {
    expect(
      flagged(file, [
        '+    { "mutate": ["ios/**"], "pack": "swift", "root": "ios" },',
        '+    "ios/Next/**"',
      ]),
    ).toStrictEqual([
      '+    { "mutate": ["ios/**"], "pack": "swift", "root": "ios" },',
    ]);
  });

  it('does not read a name inside a string as a key', () => {
    expect(
      flagged(file, [
        String.raw`+  { "key": "a|b|c", "reason": "see \"mutate\": above, and mutate: too" }`,
      ]),
    ).toStrictEqual([]);
  });
});

describe('guardrails.config.json: everything inside stacks', () => {
  const file = 'guardrails.config.json';

  it.each([
    '"debugTargets": ["Sources"],',
    '"requiredSettings": [],',
    '"allowPluginsIn": ["**"],',
    '"importRules": "Tools/loose.json",',
    '"exclude": ["ios/Sources/Core/**"],',
    '"buildTimeoutMs": 4000,',
    '"tools": { "swiftlint": "0.66.0" },',
    '"pack": "Swift",',
    '"someKeyOfALaterVersion": true,',
    '],',
  ])(
    'flags the added line %j: which way it goes cannot be read off it',
    (line) => {
      expect(
        flagged(file, [
          ' {',
          '   "stacks": [',
          '     {',
          `+      ${line}`,
          '       "root": "ios"',
        ]),
      ).toStrictEqual([`+      ${line}`]);
    },
  );

  it('flags the line that opens stacks and the one that closes it, and nothing outside', () => {
    expect(
      flagged(file, [
        '+{',
        '+  "baseBranch": "main",',
        '+  "stacks": [',
        '+    { "pack": "swift", "root": "ios" }',
        '+  ],',
        '+  "analyzers": { "swiftlint": "required" }',
        '+}',
      ]),
    ).toStrictEqual([
      '+  "stacks": [',
      '+    { "pack": "swift", "root": "ios" }',
      '+  ],',
    ]);
  });

  it('reads a whole stacks block written on one line, and nothing after it', () => {
    expect(
      flagged(file, [
        '+{ "stacks": [{ "pack": "swift", "root": "ios" }] }',
        '+  "x": [',
        '+    1',
      ]),
    ).toStrictEqual(['+{ "stacks": [{ "pack": "swift", "root": "ios" }] }']);
  });

  it('does not count a bracket inside a string', () => {
    expect(
      flagged(file, [
        '   "stacks": [',
        '     { "root": "ios", "exclude": ["ios/[A-Z]*/]]]}}/**"] }',
        '+    , { "root": "mac" }',
        '   ],',
        '+  "baseBranch": "main"',
      ]),
    ).toStrictEqual(['+    , { "root": "mac" }']);
  });

  it('follows a value that starts on a later line than its key', () => {
    expect(
      flagged(file, [
        '+  "stacks":',
        '+',
        '+  [',
        '+    { "root": "ios" }',
        '+  ],',
        '+  "baseBranch": "main"',
      ]),
    ).toStrictEqual([
      '+  "stacks":',
      '+  [',
      '+    { "root": "ios" }',
      '+  ],',
    ]);
  });

  it('reads a stacks key with space between it and its colon', () => {
    expect(
      flagged(file, [
        '+  "stacks" : [',
        '+    { "root": "ios" }',
        '+  ],',
        '+  "baseBranch": "main"',
      ]),
    ).toStrictEqual(['+  "stacks" : [', '+    { "root": "ios" }', '+  ],']);
  });

  it('leaves alone what follows a stacks key whose value is no list', () => {
    expect(
      flagged(file, ['+  "stacks": null,', '+  "baseBranch": "main"']),
    ).toStrictEqual(['+  "stacks": null,']);
  });

  it('knows from the lines above that a hunk is inside stacks, or past it', () => {
    const open = ['{', '  "stacks": [', '    {', '      "pack": "swift",'];
    expect(flagged(file, ['+      "root": "ios"'], open)).toStrictEqual([
      '+      "root": "ios"',
    ]);
    expect(
      flagged(file, ['+  "baseBranch": "main"'], [...open, '    }', '  ],']),
    ).toStrictEqual([]);
  });

  it('flags nothing when the lines above cannot be read and the hunk does not name stacks', () => {
    expect(flagged(file, ['+      "root": "ios"'], UNREADABLE)).toStrictEqual(
      [],
    );
  });

  it('follows a value that starts after a line of only spaces', () => {
    expect(
      flagged(file, [
        '+  "stacks":',
        '+   ',
        '+  [',
        '+    { "root": "ios" }',
        '+  ],',
        '+  "baseBranch": "main"',
      ]),
    ).toStrictEqual([
      '+  "stacks":',
      '+  [',
      '+    { "root": "ios" }',
      '+  ],',
    ]);
  });

  it('ignores a blank line inside stacks', () => {
    expect(flagged(file, ['   "stacks": [', '+', '+   '])).toStrictEqual([]);
  });

  it('does not take a key that merely contains the name, or the name inside a string', () => {
    expect(
      flagged(file, [
        '+  "mystacks": [',
        '+    1',
        '+  ],',
        String.raw`+  "reason": "see \"stacks\": [ above"`,
        '+  "x": 1',
      ]),
    ).toStrictEqual([]);
  });
});

/**
The lines above a Swift stack's `tools`, from the top of the file.
*/
const ABOVE_SWIFT_TOOLS = [
  '{',
  '  "baseBranch": "main",',
  '  "stacks": [',
  '    {',
  '      "pack": "swift",',
  '      "root": "ios",',
  '      "packages": ["ios/Packages/*"],',
  '      "tools": {',
];

/**
The added lines of a hunk inside the `tools` that `above` opens, closed
by a context line, that the auditor flags.
*/
function flaggedPins(
  added: readonly string[],
  above: readonly string[] = ABOVE_SWIFT_TOOLS,
): string[] {
  return flagged(
    'guardrails.config.json',
    [...added.map((line) => `+        ${line}`), '       },'],
    above,
  );
}

describe('guardrails.config.json: a tool pin moved under a Swift stack’s tools', () => {
  it.each([
    '"swiftlint": "0.66.0",',
    '"periphery": "3.8.0"',
    '"ast-grep": "0.51.3",',
    '"xcodegen":"2.49.0"',
    '"swiftformat" : "10.11.12",',
    '"swiftlint": "0.66.0",  ',
  ])(
    'leaves alone %j: an exact version is a pin, and a pin that is not installed fails the run',
    (line) => {
      expect(flaggedPins([line])).toStrictEqual([]);
    },
  );

  it.each([
    '"swiftlint": "0.66",',
    '"swiftlint": "0.66.0.1",',
    '"swiftlint": "v0.66.0",',
    '"swiftlint": "0.66.0-beta.1",',
    '"swiftlint": "0.66.0+1",',
    '"swiftlint": "^0.66.0",',
    '"swiftlint": "~0.66.0",',
    '"swiftlint": ">=0.66.0",',
    '"swiftlint": "0.66.x",',
    '"swiftlint": "0.66.*",',
    '"swiftlint": "0-66-0",',
    '"swiftlint": "latest",',
    '"swiftlint": "",',
    '"swiftlint": " 0.66.0",',
    '"swiftlint": "0.66.0 ",',
    String.raw`"swiftlint": "0.66\u002e0",`,
    '"swiftlint": 0.66,',
    '"swiftlint": null,',
    '"swiftlint": false,',
    '"swiftlint": "off",',
    '"swiftlint": ["0.66.0"],',
    '"swiftlint": { "version": "0.66.0" },',
  ])(
    'flags %j: a value that is not an exact version is no pin, and may turn the tool off',
    (line) => {
      expect(flaggedPins([line])).toStrictEqual([`+        ${line}`]);
    },
  );

  it.each([
    '"": "0.66.0",',
    '" swiftlint": "0.66.0",',
    '"swift lint": "0.66.0",',
    String.raw`"swift\u006cint": "0.66.0",`,
    '"swiftlint": "0.66.0", "periphery": "off",',
    ', "swiftlint": "0.66.0"',
    '"swiftlint": "0.66.0" },',
    '"swiftlint": "0.66.0"}',
    '"mutate": "1.2.3",',
  ])(
    'flags %j: the line says more than one pin, or names its tool in a way the line alone does not settle',
    (line) => {
      expect(flaggedPins([line])).toStrictEqual([`+        ${line}`]);
    },
  );

  it('flags the lines that open and close tools: only a pin is exempt', () => {
    expect(
      flagged(
        'guardrails.config.json',
        [
          '+      "tools": {',
          '+        "swiftlint": "0.66.0"',
          '+      },',
          '       "root": "ios"',
        ],
        ABOVE_SWIFT_TOOLS.slice(0, -1),
      ),
    ).toStrictEqual(['+      "tools": {', '+      },']);
  });

  it('flags a pin under a stack that is not Swift: the exemption is the Swift stack’s', () => {
    const typescript = ABOVE_SWIFT_TOOLS.with(4, '      "pack": "typescript",');

    expect(flaggedPins(['"swiftlint": "0.66.0"'], typescript)).toStrictEqual([
      '+        "swiftlint": "0.66.0"',
    ]);
  });

  it('flags a pin whose stack names its pack below tools: it is not yet known to be Swift', () => {
    const packBelow = [
      '{',
      '  "stacks": [',
      '    { "pack": "swift", "root": "ios" },',
      '    {',
      '      "root": "mac",',
      '      "tools": {',
    ];

    expect(flaggedPins(['"swiftlint": "0.66.0"'], packBelow)).toStrictEqual([
      '+        "swiftlint": "0.66.0"',
    ]);
  });

  it('knows a Swift stack after a stack of another pack, and a pack on the line that opens the stack', () => {
    const second = [
      '{',
      '  "stacks": [',
      '    {',
      '      "pack": "typescript",',
      '      "tools": { "swiftlint": "0.65.1" },',
      '      "root": "web"',
      '    },',
      '    { "pack": "swift", "root": "ios",',
      '      "tools": {',
    ];

    expect(flaggedPins(['"swiftlint": "0.66.0"'], second)).toStrictEqual([]);
  });

  it('reads pack only as the stack’s own key: not a value that says pack, nor a key inside another value', () => {
    const rootedAtPack = ABOVE_SWIFT_TOOLS.with(5, '      "root": "pack",');
    const nested = ABOVE_SWIFT_TOOLS.with(
      4,
      '      "pack": "typescript", "mutation": { "pack": "swift" },',
    );

    expect(flaggedPins(['"swiftlint": "0.66.0"'], rootedAtPack)).toStrictEqual(
      [],
    );
    expect(flaggedPins(['"swiftlint": "0.66.0"'], nested)).toStrictEqual([
      '+        "swiftlint": "0.66.0"',
    ]);
  });

  it('flags a version anywhere but directly under the stack’s tools', () => {
    const inStack = ABOVE_SWIFT_TOOLS.slice(0, -1);
    const inMutation = [...inStack, '      "mutation": {'];
    const underATool = [...ABOVE_SWIFT_TOOLS, '        "swiftlint": {'];
    const notTopLevel = [
      '{',
      '  "config": {',
      '    "stacks": [',
      '      {',
      '        "pack": "swift",',
      '        "tools": {',
    ];

    for (const above of [inStack, inMutation, underATool, notTopLevel]) {
      expect(flaggedPins(['"swiftlint": "0.66.0"'], above)).toStrictEqual([
        '+        "swiftlint": "0.66.0"',
      ]);
    }
  });
});

describe('which files are jscpd’s config, for a caller that knows the Swift stacks', () => {
  const known = { jscpdConfigs: ['ios/.jscpd.json', 'ios/package.json'] };

  it.each(['ios/.jscpd.json', 'ios/package.json'])(
    '%s is one: a stack’s scan reads it',
    (file) => {
      expect(toolConfigAuditor(file, noLines, noSource, known)).toBeDefined();
    },
  );

  it.each(['.jscpd.json', 'package.json', 'web/.config/jscpd.json'])(
    '%s is not: no stack’s scan is run there',
    (file) => {
      expect(toolConfigAuditor(file, noLines, noSource, known)).toBeUndefined();
    },
  );

  it('still knows every other tool’s config by its name', () => {
    expect(
      toolConfigAuditor('web/.swiftlint.yml', noLines, noSource, known),
    ).toBeDefined();
  });

  it('holds none in a repository with no Swift stack', () => {
    expect(
      toolConfigAuditor('.jscpd.json', noLines, noSource, { jscpdConfigs: [] }),
    ).toBeUndefined();
  });
});

describe('a jscpd config file', () => {
  it.each(['.jscpd.json', 'ios/.config/jscpd.json', 'ios/.config/.jscpd.json'])(
    '%s: every added line that holds something is flagged, since the gate’s flags win over every key that could tighten',
    (file) => {
      const lines = [
        '+{',
        '+  "ignore": ["**/Generated/**"],',
        '+  "minTokens": 30,',
        '+',
        ' "maxLines": 10,',
        '+  "ignorePattern": ["#region"]',
        '+}',
      ];

      expect(flagged(file, lines, UNREADABLE)).toStrictEqual([
        '+{',
        '+  "ignore": ["**/Generated/**"],',
        '+  "minTokens": 30,',
        '+  "ignorePattern": ["#region"]',
        '+}',
      ]);
    },
  );
});

describe('package.json: the lines of its top-level jscpd value', () => {
  const file = 'package.json';

  it('flags every line of the value, from the bracket that opens it to the one that closes it', () => {
    expect(
      flagged(file, [
        '+{',
        '+  "name": "app",',
        '+  "jscpd": {',
        '+    "ignore": [',
        '+      "**/Views/**"',
        '+    ],',
        '+',
        '+    "maxLines": 10',
        '+  },',
        '+  "scripts": { "test": "vitest" }',
        '+}',
      ]),
    ).toStrictEqual([
      '+  "jscpd": {',
      '+    "ignore": [',
      '+      "**/Views/**"',
      '+    ],',
      '+    "maxLines": 10',
      '+  },',
    ]);
  });

  it('leaves alone a line of only spaces inside the value', () => {
    expect(
      flagged(file, [
        '+{',
        '+  "jscpd": {',
        '+   ',
        '+    "maxLines": 10',
        '+  }',
        '+}',
      ]),
    ).toStrictEqual(['+  "jscpd": {', '+    "maxLines": 10', '+  }']);
  });

  it('reads a value written on one line, wherever the key stands, and nothing after it', () => {
    expect(
      flagged(file, [
        '+{ "name": "app", "jscpd": { "maxLines": 10 }, "private": true,',
        '+  "version": "1.0.0" }',
      ]),
    ).toStrictEqual([
      '+{ "name": "app", "jscpd": { "maxLines": 10 }, "private": true,',
    ]);
  });

  it('follows a value that opens on a later line than its key', () => {
    expect(
      flagged(file, [
        '+{',
        '+  "jscpd"',
        '+  :',
        '+  {',
        '+    "maxLines": 10',
        '+  }',
        '+}',
      ]),
    ).toStrictEqual(['+  {', '+    "maxLines": 10', '+  }']);
  });

  it('leaves alone the dependency of that name: a version is not a config', () => {
    expect(
      flagged(file, [
        '+{',
        '+  "devDependencies": {',
        '+    "jscpd": "5.4.3"',
        '+  },',
        '+  "jscpd": "5.4.3",',
        '+  "name": "app"',
        '+}',
      ]),
    ).toStrictEqual([]);
  });

  it('leaves alone a key of that name that is not at the top level', () => {
    expect(
      flagged(file, [
        '+{',
        '+  "peerDependenciesMeta": {',
        '+    "jscpd": {',
        '+      "optional": true',
        '+    }',
        '+  },',
        '+  "overrides": [{ "jscpd": { "x": 1 } }]',
        '+}',
      ]),
    ).toStrictEqual([]);
  });

  it('does not take a string that is a value, or a key that contains the name', () => {
    expect(
      flagged(file, [
        '+{',
        '+  "name": "jscpd",',
        '+  "keywords": ["jscpd"],',
        '+  "myjscpd": { "maxLines": 10 },',
        '+  "jscpd2": { "maxLines": 10 },',
        String.raw`+  "description": "\"jscpd\": { see",`,
        '+  "private": true',
        '+}',
      ]),
    ).toStrictEqual([]);
  });

  it('takes the name only as a key: in a file that is a list it is an item', () => {
    expect(
      flagged(file, ['+["jscpd", { "maxLines": 10 }, "jscpd"', '+, [1]]']),
    ).toStrictEqual([]);
  });

  it('does not count a bracket inside a string', () => {
    expect(
      flagged(file, [
        '+{',
        '+  "description": "{{[",',
        '+  "jscpd": {',
        '+    "ignorePattern": ["}}}"],',
        '+    "maxLines": 10',
        '+  },',
        '+  "private": true',
        '+}',
      ]),
    ).toStrictEqual([
      '+  "jscpd": {',
      '+    "ignorePattern": ["}}}"],',
      '+    "maxLines": 10',
      '+  },',
    ]);
  });

  it('knows from the lines above that a hunk is inside the value, nested, or past it', () => {
    const open = ['{', '  "name": "app",', '  "jscpd": {', '    "ignore": ['];
    expect(flagged(file, ['+      "**/Views/**"'], open)).toStrictEqual([
      '+      "**/Views/**"',
    ]);
    expect(
      flagged(file, ['+  "private": true'], [...open, '    ]', '  },']),
    ).toStrictEqual([]);
    expect(
      flagged(
        file,
        ['+    "jscpd": { "optional": true }'],
        ['{', '  "peerDependenciesMeta": {'],
      ),
    ).toStrictEqual([]);
  });

  it('flags a key added at the top level of a file read from above', () => {
    expect(
      flagged(file, ['+  "jscpd": { "maxLines": 10 },'], ['{', '  "a": 1,']),
    ).toStrictEqual(['+  "jscpd": { "maxLines": 10 },']);
  });

  it('reads a hunk whose lines above cannot be read as the top of the file: a key inside it is not known to be at the top level', () => {
    expect(
      flagged(file, ['+  "jscpd": { "maxLines": 10 },'], UNREADABLE),
    ).toStrictEqual([]);
    // A whole file audited as one hunk is the top of the file.
    expect(
      flagged(file, ['+{', '+  "jscpd": { "maxLines": 10 }', '+}'], UNREADABLE),
    ).toStrictEqual(['+  "jscpd": { "maxLines": 10 }']);
  });

  it('is held in a package.json at any depth: jscpd reads the one in its working directory', () => {
    expect(
      flagged('ios/package.json', ['+{', '+  "jscpd": { "maxLines": 10 }']),
    ).toStrictEqual(['+  "jscpd": { "maxLines": 10 }']);
  });
});

describe('a long line with a string nothing closes', () => {
  /**
  Read in the square of its length, a line this long takes over a second.
  */
  const unclosed = String.raw`"\"`.padEnd(120_000, String.raw`\"`);

  it.each([
    ['the stacks of guardrails.config.json', 'guardrails.config.json', '{'],
    ['the jscpd value of package.json', 'package.json', '{'],
  ])('is read in time in %s', (_what, file, opening) => {
    const started = performance.now();
    flagged(file, [` "stacks": ${unclosed}`, ` ${unclosed}`], [opening]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('still counts the brackets after it', () => {
    expect(
      flagged(
        'guardrails.config.json',
        [String.raw`+  "stacks": "a\"b [`, '+  "x": 1,', '+  ],', '+  "y": 2'],
        ['{'],
      ),
    ).toStrictEqual([String.raw`+  "stacks": "a\"b [`, '+  "x": 1,', '+  ],']);
  });

  it('still leaves out a bracket in a string that is closed', () => {
    expect(
      flagged(
        'guardrails.config.json',
        [String.raw`+  "stacks": "a\"[",`, '+  "y": 2'],
        ['{'],
      ),
    ).toStrictEqual([String.raw`+  "stacks": "a\"[",`]);
  });
});
