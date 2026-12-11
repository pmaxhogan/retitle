import { fileURLToPath } from "node:url";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const configPath = fileURLToPath(import.meta.resolve("./wrangler.jsonc"));

// Dummy secrets, bound last so a developer's .dev.vars can never leak into a test.
const TEST_SECRETS: Record<string, string> = {
  ADMIN_TOKEN: "test-admin-token",
  ANTHROPIC_API_KEY: "",
  ACCESS_TEAM_DOMAIN: "",
  ACCESS_AUD: "",
};

export default defineConfig({
  test: {
    coverage: {
      // Istanbul: code that runs inside workerd is only measurable by instrumentation.
      provider: "istanbul",
      reportsDirectory: "coverage",
      include: ["src/**/*.ts"],
    },
    projects: [
      {
        // Plain Node for the pure modules: much faster than workerd.
        test: { name: "unit", environment: "node", include: ["test/unit/**/*.test.ts"] },
      },
      {
        // Real workerd and a real Durable Object, driven from wrangler.jsonc.
        plugins: [
          // remoteBindings off: the AI binding would otherwise open a real session.
          cloudflareTest({
            remoteBindings: false,
            wrangler: { configPath },
            miniflare: { bindings: TEST_SECRETS },
          }),
        ],
        test: { name: "integration", include: ["test/integration/**/*.test.ts"] },
      },
    ],
  },
});
