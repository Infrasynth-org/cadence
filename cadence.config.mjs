import { defineConfig } from "./ci/index.mjs";

export default defineConfig({
  name: "cadence",
  shared: {
    app: [],
    pipeline: ["ci/", ".github/"],
  },
  gates: {
    "deps:node": {
      command: 'npm ci --no-audit --no-fund --cache "$CI_CACHE/npm-cache"',
      slots: 2,
    },
    build: {
      needs: ["deps:node"],
      command: "npm run build",
      slots: 2,
    },
    test: {
      needs: ["deps:node"],
      command: "npm test",
      slots: 2,
    },
  },
});
