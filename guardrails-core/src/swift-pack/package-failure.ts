import path from 'node:path';

import type { Violation } from '../violation.js';

/**
 * The violation for a package whose check did not happen, which is a failed
 * gate and never a clean one. It is filed against the package's manifest,
 * and the caller words the message.
 */
export function packageCheckFailed(
  directory: string,
  message: string,
): Violation {
  return {
    ruleId: 'guardrails/analyzer-failed',
    file: path.posix.join(directory, 'Package.swift'),
    message,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}
