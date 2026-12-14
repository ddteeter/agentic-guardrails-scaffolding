/**
 * Deriving the sanction for a false clone, WITHOUT installing it (#365).
 *
 * `sanction-proposal.ts` derives from a suppression already in the source. A
 * clone's suppression has not been written yet, so there was nothing for it
 * to find: `sanction --from=<clone manifest>` said "no suppression in scope
 * needs a grant", and whoever sanctioned a false clone worked out by hand
 * which line the directive goes on, its key and its count.
 *
 * Each of those is derived here from fallow's current report and the
 * auditor's own lexer:
 *
 * - **The line.** fallow's `fallow-ignore-next-line code-duplication` covers
 *   the one line below it, so the directive goes directly above the
 *   instance's reported start line. That can be a field inside an interface
 *   rather than its declaration, and one line off the directive hides
 *   nothing and is reported stale, which fails `fallow --fail-on-issues`.
 * - **The key and count.** Every bare directive in one file shares one key,
 *   so they are read off the source as it WOULD be, with the directive
 *   inserted, through `auditSource` and `findingKey`. A second directive in a
 *   file that already holds one is a raise of that entry's count.
 * - **How many.** A group of N instances is gone once N-1 of them carry a
 *   directive. A placement annotates every instance but one; the suggested
 *   one leaves bare the last instance fallow lists.
 *
 * Pure on purpose: `cli-core.ts` runs fallow and reads the manifest, and this
 * module takes what they return. Like `sanction-proposal.ts`, it never writes.
 */

import { auditSource, findingKey } from './audit.js';
import type { CloneGroup, CloneSpan } from './clone-evidence.js';
import type { SanctionedSuppression } from './config.js';
import {
  closingLines,
  COST,
  entryLines,
  grantTerms,
  type SanctionDerivation,
  type SanctionProposalContext,
  suppressionBody,
} from './sanction-proposal.js';
import {
  CLONE_RESHAPED_RULE,
  DUPLICATION_RULE,
  type Violation,
} from './violation.js';

/**
fallow's next-line marker for a clone instance, in the bare form every grant uses.
*/
export const CLONE_DIRECTIVE = '// fallow-ignore-next-line code-duplication';

/**
Where one instance's directive goes: above `line`, whose trimmed text is `text`.
*/
interface OpenAnchor {
  file: string;
  line: number;
  text: string;
  /**
  The exact line to insert, indented like the line below it.
  */
  directive: string;
  blocked?: undefined;
}

/**
An instance that cannot carry a directive, and why.
*/
interface BlockedAnchor {
  file: string;
  line: number;
  blocked: string;
}

type Anchor = OpenAnchor | BlockedAnchor;

function lineAt(source: string, line: number): string {
  return source.split('\n')[line - 1] ?? '';
}

function indentOf(text: string): string {
  return text.slice(0, text.length - text.trimStart().length);
}

/**
 * `source` with the directive inserted directly above each of `lines`
 * (1-based, in the original numbering), bottom-up so that every earlier line
 * number still names its line.
 */
export function withDirectives(
  source: string,
  lines: readonly number[],
): string {
  const result = source.split('\n');
  const bottomUp = lines.toSorted((first, second) => second - first);
  for (const line of bottomUp) {
    result.splice(
      line - 1,
      0,
      indentOf(lineAt(source, line)) + CLONE_DIRECTIVE,
    );
  }
  return result.join('\n');
}

/**
One keyed entry the inserted directives need, and its count in the file.
*/
interface DerivedEntry {
  key: string;
  count: number;
}

/**
 * The keys the auditor gives the directives inserted above `lines`, each
 * with its occurrences in the file as it would be. The auditor reads a
 * leading directive on any line, so this is the key `sanctions-check` will
 * re-derive, wherever the line sits.
 */
export function entriesFor(
  file: string,
  source: string,
  lines: readonly number[],
): DerivedEntry[] {
  const findings = auditSource(file, withDirectives(source, lines));
  const inserted = new Set(
    lines
      .toSorted((first, second) => first - second)
      .map((line, index) => line + index),
  );
  const keys = new Set(
    findings
      .filter((finding) => inserted.has(finding.line))
      .map((finding) => findingKey(finding)),
  );
  return [...keys].map((key) => ({
    key,
    count: findings.filter((finding) => findingKey(finding) === key).length,
  }));
}

/**
 * Where the directive for a clone instance starting at `line` goes, or why it
 * cannot go there.
 *
 * Refused under another suppression: inserted between the two, that one
 * would cover ours instead of its code; inserted above it, ours would cover
 * it and hide nothing (measured on fallow 3.54).
 */
export function directiveFor(
  file: string,
  source: string,
  line: number,
): Anchor {
  const above = auditSource(file, source).find(
    (finding) => finding.line === line - 1,
  );
  if (above !== undefined) {
    return {
      file,
      line,
      blocked:
        `the line above it holds \`${above.text}\`, and a directive ` +
        `between them would break it`,
    };
  }
  const text = lineAt(source, line);
  return {
    file,
    line,
    text: text.trim(),
    directive: indentOf(text) + CLONE_DIRECTIVE,
  };
}

/**
The groups a manifest names, the sites fallow no longer reports, and redirects.
*/
interface NamedGroups {
  groups: CloneGroup[];
  /**
  Duplication sites no current group starts at.
  */
  missing: Violation[];
  /**
  `clone-reshaped` findings, which name no clone to derive from.
  */
  reshaped: number;
}

function isStartOf(instance: CloneSpan, site: Violation): boolean {
  return instance.file === site.file && instance.start === site.line;
}

function isStartedBy(group: CloneGroup, site: Violation): boolean {
  return group.instances.some((instance) => isStartOf(instance, site));
}

/**
 * The current groups a manifest names: one of their instances starts at a
 * duplication violation's file and line, the rule `clone-check.ts` records
 * by. A site no group starts at is listed as missing rather than guessed.
 */
export function namedGroups(
  violations: readonly Violation[],
  current: readonly CloneGroup[],
): NamedGroups {
  const sites = violations.filter(
    (violation) => violation.ruleId === DUPLICATION_RULE,
  );
  return {
    groups: current.filter((group) =>
      sites.some((site) => isStartedBy(group, site)),
    ),
    missing: sites.filter((site) =>
      current.every((group) => !isStartedBy(group, site)),
    ),
    reshaped: reshapedCount(violations),
  };
}

function reshapedCount(violations: readonly Violation[]): number {
  return violations.filter(
    (violation) => violation.ruleId === CLONE_RESHAPED_RULE,
  ).length;
}

/**
 * The derivation for violations that name no clone to look up: no groups,
 * no missing sites, only the `clone-reshaped` redirect. `sanction` takes it
 * without running fallow, for the working diff and for a manifest with no
 * duplication finding.
 */
export function withoutCloneReport(
  violations: readonly Violation[],
): CloneDerivation {
  return { proposals: [], missing: [], reshaped: reshapedCount(violations) };
}

/**
One file's keyed entry within a placement.
*/
interface CloneGrant {
  file: string;
  key: string;
  count: number;
  /**
  The occurrences of `key` the config already grants.
  */
  budget: number;
  entry: SanctionedSuppression;
  mechanismNote: string;
  precedent: number;
  /**
  Whether the count includes directives an earlier group's suggestion adds.
  */
  includesEarlier: boolean;
}

/**
One way to clear a group: a directive on every instance but `bare`.
*/
interface Placement {
  bare: CloneSpan;
  anchors: OpenAnchor[];
  grants: CloneGrant[];
  /**
  Instances of OTHER groups that touch an anchor line, which it hides too.
  */
  alsoHides: CloneSpan[];
}

interface CloneProposal {
  group: CloneGroup;
  /**
  Suggested first; empty when every placement needs a blocked line.
  */
  placements: Placement[];
  blocked: BlockedAnchor[];
  /**
   * The directives an earlier group's suggestion adds that already clear
   * this group; empty unless they do, and then there are no placements.
   */
  coveredBy: OpenAnchor[];
}

export interface CloneDerivation {
  proposals: CloneProposal[];
  missing: Violation[];
  reshaped: number;
}

function anchorFor(
  instance: CloneSpan,
  context: SanctionProposalContext,
): Anchor {
  const source = context.readSource(instance.file);
  if (source === undefined) {
    return {
      file: instance.file,
      line: instance.start,
      blocked: 'its file cannot be read',
    };
  }
  return directiveFor(instance.file, source, instance.start);
}

/**
 * The keyed entry each file of a placement needs. A file an earlier group's
 * suggestion also adds to is counted with those directives too, so the entry
 * printed last for a file is the one that holds.
 */
function grantsFor(
  anchors: readonly OpenAnchor[],
  earlier: readonly OpenAnchor[],
  context: SanctionProposalContext,
): CloneGrant[] {
  const files = new Set(anchors.map((anchor) => anchor.file));
  return [...files].flatMap((file) => {
    const before = earlier.filter((anchor) => anchor.file === file);
    const lines = [...before, ...anchors]
      .filter((anchor) => anchor.file === file)
      .map((anchor) => anchor.line);
    return entriesFor(file, context.readSource(file) ?? '', lines).map(
      ({ key, count }) => ({
        file,
        key,
        count,
        ...grantTerms(key, count, 'analyzer-ignore', context),
        includesEarlier: before.length > 0,
      }),
    );
  });
}

/**
 * Whether a directive above `anchor` removes `instance`: fallow's next-line
 * marker removes every instance whose span holds the line below it.
 */
function isTouching(instance: CloneSpan, anchor: OpenAnchor): boolean {
  return (
    instance.file === anchor.file &&
    instance.start <= anchor.line &&
    anchor.line <= instance.end
  );
}

function hiddenBy(
  anchors: readonly OpenAnchor[],
  group: CloneGroup,
  current: readonly CloneGroup[],
): CloneSpan[] {
  return current
    .filter((other) => other !== group)
    .flatMap((other) => other.instances)
    .filter((instance) =>
      anchors.some((anchor) => isTouching(instance, anchor)),
    );
}

/**
 * The earlier suggested directives that already clear `group`, which they
 * do when they leave at most one of its instances bare. Empty when they do
 * not.
 */
function coveringOf(
  group: CloneGroup,
  earlier: readonly OpenAnchor[],
): OpenAnchor[] {
  const bare = group.instances.filter((instance) =>
    earlier.every((anchor) => !isTouching(instance, anchor)),
  );
  if (bare.length > 1) return [];
  return earlier.filter((anchor) =>
    group.instances.some((instance) => isTouching(instance, anchor)),
  );
}

function isOpen(anchor: Anchor): anchor is OpenAnchor {
  return anchor.blocked === undefined;
}

function isBlocked(anchor: Anchor): anchor is BlockedAnchor {
  return anchor.blocked !== undefined;
}

function proposalFor(
  group: CloneGroup,
  current: readonly CloneGroup[],
  earlier: readonly OpenAnchor[],
  context: SanctionProposalContext,
): CloneProposal {
  const coveredBy = coveringOf(group, earlier);
  if (coveredBy.length > 0) {
    return { group, placements: [], blocked: [], coveredBy };
  }
  const anchors = group.instances.map((instance) =>
    anchorFor(instance, context),
  );
  const placements = group.instances
    .map((bare, index) => ({
      bare,
      chosen: anchors.filter((_, other) => other !== index),
    }))
    .toReversed()
    .flatMap(({ bare, chosen }) => {
      const open = chosen.filter((anchor) => isOpen(anchor));
      if (open.length < chosen.length) return [];
      return [
        {
          bare,
          anchors: open,
          grants: grantsFor(open, earlier, context),
          alsoHides: hiddenBy(open, group, current),
        },
      ];
    });
  return {
    group,
    placements,
    blocked: anchors.filter((anchor) => isBlocked(anchor)),
    coveredBy: [],
  };
}

/**
 * One proposal per named group, each listing every placement that needs no
 * blocked line, the suggested one first. `current` is the whole report, for
 * the neighbor clones a directive would also hide.
 *
 * Groups are read in order, as if each earlier suggestion were applied:
 * fallow reports overlapping groups, and one directive on a copy they share
 * clears them all (#365's live check found two such groups on `gate.ts`).
 */
export function proposeCloneSanctions(
  named: NamedGroups,
  current: readonly CloneGroup[],
  context: SanctionProposalContext,
): CloneDerivation {
  const proposals: CloneProposal[] = [];
  for (const group of named.groups) {
    const earlier = proposals.flatMap((proposal) =>
      proposal.placements.slice(0, 1).flatMap((placement) => placement.anchors),
    );
    proposals.push(proposalFor(group, current, earlier, context));
  }
  return { proposals, missing: named.missing, reshaped: named.reshaped };
}

const STALE_LATER =
  'If this clone later stops matching, fallow reports the directive as a ' +
  'stale suppression and fails: remove it then, and lower the count.';

const KEEP_EXISTING =
  ' Keep the existing directive(s) where they are; this adds to them.';

const RANGE_BY_HAND =
  '    no line-directive placement: put a ' +
  '`// fallow-ignore-start code-duplication` / ' +
  '`// fallow-ignore-end code-duplication` range around one copy by hand, ' +
  'and ask.';

function spanText(span: CloneSpan): string {
  return `${span.file}:${span.start}-${span.end}`;
}

function anchorLines(anchor: OpenAnchor): string[] {
  return [
    `      put this on its own line directly above ${anchor.file}:` +
      `${anchor.line} (\`${anchor.text}\`):`,
    `        ${anchor.directive}`,
  ];
}

const REPLACES_EARLIER =
  ' This entry counts the directive(s) suggested above for this file too, ' +
  'and replaces the entry printed with them.';

function grantLines(grant: CloneGrant): string[] {
  const keep = grant.budget > 0 ? KEEP_EXISTING : '';
  const replaces = grant.includesEarlier ? REPLACES_EARLIER : '';
  return [
    `      ${grant.file}:`,
    `        mechanism: sanctionedSuppressions — ${grant.mechanismNote}` +
      `${keep}${replaces}`,
    `        precedent: this repo already holds ${grant.precedent} ` +
      `analyzer-ignore grant(s); this would be number ${grant.precedent + 1}.`,
    '        entry:',
    ...entryLines(grant.entry, ' '.repeat(10)),
  ];
}

function placementLines(placement: Placement, label: string): string[] {
  const annotated = placement.anchors
    .map((anchor) => `${anchor.file}:${anchor.line}`)
    .join(', ');
  const bare = `${placement.bare.file}:${placement.bare.start}`;
  return [
    `    ${label} annotate ${annotated}, leave ${bare} bare.`,
    ...placement.anchors.flatMap((anchor) => anchorLines(anchor)),
    ...placement.alsoHides.map(
      (span) =>
        `      it also hides ${spanText(span)}, another clone that touches ` +
        `that line.`,
    ),
    ...placement.grants.flatMap((grant) => grantLines(grant)),
  ];
}

function groupLine(group: CloneGroup): string {
  const spans = group.instances.map((span) => spanText(span)).join(', ');
  return `  clone group: ${spans}`;
}

function coveredLines(proposal: CloneProposal): string[] {
  const anchors = proposal.coveredBy
    .map((anchor) => `${anchor.file}:${anchor.line}`)
    .join(', ');
  return [
    groupLine(proposal.group),
    `    covered:   the suggested directive at ${anchors} above clears this ` +
      `group too. Add nothing for it.`,
    '',
  ];
}

function proposalLines(proposal: CloneProposal): string[] {
  if (proposal.coveredBy.length > 0) return coveredLines(proposal);
  const [suggested, ...alternatives] = proposal.placements;
  return [
    groupLine(proposal.group),
    `    cost:      ${COST['analyzer-ignore']}. ${STALE_LATER}`,
    ...(suggested === undefined
      ? [RANGE_BY_HAND]
      : placementLines(suggested, 'suggested:')),
    ...alternatives.flatMap((placement) =>
      placementLines(placement, 'alternative:'),
    ),
    ...proposal.blocked.map(
      (anchor) =>
        `    blocked:   ${anchor.file}:${anchor.line}: ${anchor.blocked}.`,
    ),
    '',
  ];
}

function cloneBody(derivation: CloneDerivation): string[] {
  const proposals =
    derivation.proposals.length === 0
      ? []
      : [
          `guardrails: ${derivation.proposals.length} clone group(s) would ` +
            `need a grant.`,
          '',
          ...derivation.proposals.flatMap((proposal) =>
            proposalLines(proposal),
          ),
        ];
  const missing = derivation.missing.map(
    (site) =>
      `guardrails: ${site.file}:${site.line ?? 0} is no longer where fallow ` +
      `reports a clone. Re-run the gate and derive from its new manifest.`,
  );
  const reshaped =
    derivation.reshaped === 0
      ? []
      : [
          `guardrails: ${derivation.reshaped} clone-reshaped finding(s) name ` +
            `no clone to derive from. Restore the original copy first; the ` +
            `next block names a duplication manifest to derive from.`,
        ];
  return [...proposals, ...missing, ...reshaped];
}

/**
 * The whole report: the suppressions, then the clone groups, then one ask, or
 * "Nothing to derive" when neither proposes anything.
 */
export function formatSanctionReport(
  suppressions: SanctionDerivation,
  clones: CloneDerivation,
): string[] {
  const hasProposals =
    suppressions.proposals.length > 0 || clones.proposals.length > 0;
  return [
    ...suppressionBody(suppressions),
    ...cloneBody(clones),
    ...closingLines(hasProposals),
  ];
}
