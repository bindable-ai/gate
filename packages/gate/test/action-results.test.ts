/**
 * The digest of an action's result, against the cases the Python Gate is held to
 * as well (tests/contract/test_contract_action_results.py).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalJson, canonicalSha256 } from "../src/canonical.js";

const FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "tests", "vectors", "contract", "action-results.json");

interface Shared {
  cases: { name: string; result: string; canonical: string; digest: string }[];
  no_digest: { name: string; result: string }[];
}

const shared = JSON.parse(readFileSync(FILE, "utf8")) as Shared;

describe("the digest of an action's result", () => {
  it.each(shared.cases.map((c) => [c.name, c] as const))("is the one both sides give: %s", (_name, c) => {
    const result: unknown = JSON.parse(c.result);
    expect(canonicalJson(result)).toBe(c.canonical);
    expect(canonicalSha256(result)).toBe(c.digest);
  });

  it.each(shared.no_digest.map((c) => [c.name, c] as const))("has no canonical form: %s", (_name, c) => {
    expect(() => canonicalSha256(JSON.parse(c.result))).toThrow();
  });
});
