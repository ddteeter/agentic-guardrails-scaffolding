/**
JSON-shaped data in a form whose text does not depend on key order.

The mutation fingerprint hashes a stryker config this way, and the
swift-tools recordings are written this way, and both carried their own copy
until the `dupes` analyzer matched them (#410). One definition of "the same
document, keys in order".
*/

import { isRecord } from './is-record.js';

/**
`value` with every object's keys sorted, at any depth, keeping only the keys
`isKept` accepts; arrays keep their order, since it can matter.
*/
export function withSortedKeys(
  value: unknown,
  isKept: (key: string) => boolean,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => withSortedKeys(item, isKept));
  }
  if (!isRecord(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .filter((key) => isKept(key))
      .toSorted((left, right) => left.localeCompare(right))
      .map((key) => [key, withSortedKeys(value[key], isKept)]),
  );
}
