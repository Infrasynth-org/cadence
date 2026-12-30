import assert from "node:assert/strict";
import test from "node:test";

import { createE2eSelector } from "../ci/e2e-impact.mjs";

const available = ["flows.spec.ts", "review-ux.spec.ts", "brand-kit.spec.ts", "settings.spec.ts"];

function selector(extra = {}) {
  return createE2eSelector(
    {
      specDir: "frontend/e2e",
      relevantPaths: ["frontend/"],
      groups: {
        review: {
          specs: ["review-*.spec.ts"],
          smoke: ["review-ux.spec.ts"],
          paths: ["frontend/src/components/review/"],
        },
        brand: {
          specs: ["brand-*.spec.ts"],
          smoke: ["brand-kit.spec.ts"],
          paths: ["frontend/src/components/brand-kit/"],
        },
      },
      crossSmoke: {
        "frontend/src/editor/ReviewSection.tsx": ["review-ux.spec.ts"],
        "frontend/src/components/comments/": ["review-ux.spec.ts"],
      },
      buildConfigPaths: ["frontend/package.json"],
      buildSmoke: ["flows.spec.ts"],
      globalPaths: ["frontend/src/main.tsx"],
      flowSpec: "flows.spec.ts",
      ...extra,
    },
    {
      root: "/repo",
      readdir: () => available,
    },
  );
}

test("maps an area change to its smoke spec", () => {
  const result = selector().select(["frontend/src/components/review/Thread.tsx"]);
  assert.equal(result.full, false);
  assert.deepEqual(result.specs, ["frontend/e2e/review-ux.spec.ts"]);
});

test("maps a build-config change to the configured build smoke set", () => {
  const result = selector().select(["frontend/package.json"]);
  assert.equal(result.full, false);
  assert.deepEqual(result.specs, ["frontend/e2e/flows.spec.ts"]);
});

test("a shared app file or unknown path runs every spec", () => {
  assert.equal(selector().select(["frontend/src/main.tsx"]).full, true);
  assert.equal(selector().select(["frontend/src/unknown/thing.tsx"]).full, true);
});

test("editing a spec runs itself, editing a helper runs everything", () => {
  assert.deepEqual(selector().select(["frontend/e2e/brand-kit.spec.ts"]).specs, ["frontend/e2e/brand-kit.spec.ts"]);
  assert.equal(selector().select(["frontend/e2e/helpers/auth.ts"]).full, true);
});

test("cross-smoke directory prefixes match files inside them", () => {
  const result = selector().select(["frontend/src/components/comments/Thread.tsx"]);
  assert.equal(result.full, false);
  assert.deepEqual(result.specs, ["frontend/e2e/review-ux.spec.ts"]);
});

test("stateful input is never shared between selectors", () => {
  const result = selector().select(["ci/run.mjs"]);
  assert.deepEqual(result.specs, []);
});

test("self-check catches an unassigned spec and missing group pattern", () => {
  const check = selector({
    groups: { review: { specs: ["review-*.spec.ts", "missing-*.spec.ts"], smoke: ["review-ux.spec.ts"], paths: ["frontend/src/review/"] } },
  });
  const result = check.selfCheck();
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("unassigned specs")));
  assert.ok(result.errors.some((error) => error.includes("matches no spec")));
});
