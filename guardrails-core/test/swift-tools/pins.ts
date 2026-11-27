/**
 * The Swift toolchain the recorded fixtures under `fixtures/swift-tools/`
 * came from, and the versions the live suite (`npm run test:swift-live`)
 * insists on. A live run on any other version FAILS rather than skips: a
 * guard that quietly passes on a tool it never measured is the failure the
 * drift rule exists for. Moving a pin is a tool bump: re-record
 * (`SWIFT_RECORD=1 npm run test:swift-live`) and read the fixture diff.
 */

export const XCODE_DEVELOPER_DIR = '/Applications/Xcode.app/Contents/Developer';

/**
`swift --version`'s compiler version.
*/
export const SWIFT_VERSION = '6.3.3';

/**
The pinned tools, as a consumer's `tools` block would name them.
*/
export const TOOL_PINS = {
  swiftlint: '0.65.1',
  swiftformat: '0.64.7',
  'ast-grep': '0.51.3',
  periphery: '3.8.0',
  xcodegen: '2.49.0',
  xcbeautify: '3.2.1',
} as const;

export type PinnedTool = keyof typeof TOOL_PINS;
