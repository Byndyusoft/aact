import path from "node:path";

import { defineConfig } from "vitest/config";

// Slimmed-down config for Stryker mutation runs. The main vitest.config.ts
// declares unit/integration/e2e projects, but @stryker-mutator/vitest-runner
// v9 has no option to select a project subset — it runs everything pointed
// at by `configFile`. Integration tests load real fixtures and e2e spawns
// the built CLI, both unsuitable for mutation. This config exposes only the
// unit suite so mutations are evaluated against fast, hermetic tests.
export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    restoreMocks: true,
    include: ["test/**/*.test.ts"],
    exclude: ["test/e2e/**", "examples/**"],
    // Instrumented code runs several times slower: widen the wall-clock
    // budgets of the "stays linear" tests (test/helpers/timeBudget.ts).
    env: {
      AACT_TIME_BUDGET_SCALE: "10",
      // Stryker's sandbox sits in .stryker-tmp/ inside this repository:
      // stop git at the sandbox so it is not seen as a subdirectory of the
      // checkout (paths would come out relative to the real repo root).
      GIT_CEILING_DIRECTORIES: path.resolve(".."),
    },
  },
});
