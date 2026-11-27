/**
 * The keys only a Swift stack has (`guardrails.config.json` `stacks`),
 * parsed in the config's house style: a value of the wrong shape is left
 * out and named in a warning, and never fails the load.
 *
 * Each key is absent from the result when the entry does not set it, so a
 * stack that sets none reads exactly as it did before these keys existed.
 */

import path from 'node:path';

import { isRecord } from '../is-record.js';
import type { SwiftStackKeys } from './pack.js';

const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

interface Parsed<Value> {
  value: Value | undefined;
  warnings: string[];
}

function parseDeveloperDirectory(
  value: unknown,
  label: string,
): Parsed<string> {
  if (value === undefined) {
    return { value: undefined, warnings: [] };
  }
  if (typeof value === 'string' && path.posix.isAbsolute(value.trim())) {
    return { value: value.trim(), warnings: [] };
  }
  return {
    value: undefined,
    warnings: [`${label}: developerDir is not an absolute path; ignored`],
  };
}

/**
 * `tools`: each tool's exact pinned version. A range, a prefix or a
 * pre-release tag is not a pin: the check is equality with what the tool
 * prints, and a pin that can never equal it would fail every run.
 */
function parseTools(
  value: unknown,
  label: string,
): Parsed<Record<string, string>> {
  if (value === undefined) {
    return { value: undefined, warnings: [] };
  }
  if (!isRecord(value)) {
    return {
      value: undefined,
      warnings: [
        `${label}: tools is not an object of tool to version; ignored`,
      ],
    };
  }
  const pins: Record<string, string> = {};
  const warnings: string[] = [];
  for (const [name, version] of Object.entries(value)) {
    const tool = name.trim();
    if (typeof version !== 'string' || !EXACT_VERSION.test(version.trim())) {
      warnings.push(
        `${label}: tools.${tool} is not an exact x.y.z version; ignored`,
      );
    } else if (tool === '') {
      warnings.push(`${label}: tools has a pin with no tool name; ignored`);
    } else {
      pins[tool] = version.trim();
    }
  }
  return { value: pins, warnings };
}

/**
A list of names or globs: the strings of `value` that are not blank.
*/
function parseNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.flatMap((name: unknown) =>
    typeof name === 'string' && name.trim() !== '' ? [name.trim()] : [],
  );
}

/**
 * The Swift keys of one `stacks` entry, and what was dropped from them.
 * `label` names the entry in a warning (`stacks entry 2`).
 */
export function parseSwiftStackKeys(
  entry: Readonly<Record<string, unknown>>,
  label: string,
): { keys: SwiftStackKeys; warnings: string[] } {
  const developerDirectory = parseDeveloperDirectory(entry.developerDir, label);
  const tools = parseTools(entry.tools, label);
  const packages = parseNames(entry.packages);
  const mutate = parseNames(entry.mutate);
  const mutateExclude = parseNames(entry.mutateExclude);
  return {
    keys: {
      ...(developerDirectory.value !== undefined && {
        developerDir: developerDirectory.value,
      }),
      ...(tools.value !== undefined && { tools: tools.value }),
      ...(packages !== undefined && { packages }),
      ...(mutate !== undefined && { mutate }),
      ...(mutateExclude !== undefined && { mutateExclude }),
    },
    warnings: [...developerDirectory.warnings, ...tools.warnings],
  };
}
