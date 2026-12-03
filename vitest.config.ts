import { fileURLToPath } from "node:url"
import { configDefaults, defineConfig } from "vitest/config"

// `*.graph.test.ts` need the local Docker stack; they run with `npm run test:graph`.
const exclude = [...configDefaults.exclude, "**/*.graph.test.ts"]

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./", import.meta.url)),
    },
  },
  test: {
    setupFiles: ["./vitest.setup.ts"],
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "node",
          include: ["lib/**/*.test.ts", "app/**/*.test.ts", "components/**/*.test.ts"],
          exclude,
        },
      },
      {
        // Component and hook tests (`*.test.tsx`): React Testing Library in jsdom.
        extends: true,
        test: {
          name: "dom",
          environment: "jsdom",
          include: ["lib/**/*.test.tsx", "app/**/*.test.tsx", "components/**/*.test.tsx"],
          exclude,
          setupFiles: ["./vitest.setup.dom.ts"],
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["lib/**/*.ts"],
      exclude: ["lib/supabase/**"],
    },
  },
})
