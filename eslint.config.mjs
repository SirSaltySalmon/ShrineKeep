import nextVitals from "eslint-config-next/core-web-vitals"
import nextTypescript from "eslint-config-next/typescript"
import prettier from "eslint-config-prettier/flat"

// eslint-config-next registers the import, jsx-a11y, react-hooks and
// @typescript-eslint plugins. Reuse those instances: registering a second copy
// of a plugin under the same name is an error in flat config.
const nextBase = nextVitals.find((config) => config.name === "next")
if (!nextBase) throw new Error('eslint-config-next no longer exports a config named "next"; update eslint.config.mjs')
const jsxA11y = nextBase.plugins["jsx-a11y"]

/** Every rule from `rules` at "warn". New rules land as warnings; a later sweep ratchets them. */
function asWarnings(rules) {
  return Object.fromEntries(
    Object.entries(rules).map(([name, setting]) => {
      if (setting === "off" || setting === 0) return [name, setting]
      if (Array.isArray(setting)) return [name, ["warn", ...setting.slice(1)]]
      return [name, "warn"]
    })
  )
}

/** Rules eslint-config-next already sets keep their configured severity. */
function withoutRulesSetIn(rules, config) {
  return Object.fromEntries(Object.entries(rules).filter(([name]) => !(name in config.rules)))
}

const eslintConfig = [
  {
    ignores: [
      ".agents/**",
      ".claude/**",
      "coverage/**",
      "playwright-report/**",
      "test-results/**",
      "app/bones/**",
      "bones/**",
      "www/**",
    ],
  },
  ...nextVitals,
  ...nextTypescript,
  {
    name: "shrinekeep/typescript-recommended-as-warnings",
    rules: asWarnings(
      Object.assign({}, ...nextTypescript.filter((config) => config.rules).map((config) => config.rules))
    ),
  },
  {
    name: "shrinekeep/jsx-a11y-recommended",
    rules: asWarnings(withoutRulesSetIn(jsxA11y.configs.recommended.rules, nextBase)),
  },
  {
    name: "shrinekeep/project",
    rules: {
      "no-console": ["warn", { allow: ["warn", "error"] }],
      "import/order": [
        "warn",
        {
          groups: ["builtin", "external", "internal", "parent", "sibling", "index"],
          pathGroups: [{ pattern: "@/**", group: "internal" }],
          pathGroupsExcludedImportTypes: ["builtin"],
          "newlines-between": "ignore",
        },
      ],
    },
  },
  {
    name: "shrinekeep/typescript",
    files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
    rules: {
      "@typescript-eslint/consistent-type-imports": [
        "warn",
        { prefer: "type-imports", fixStyle: "separate-type-imports" },
      ],
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  {
    name: "shrinekeep/tests-and-tooling",
    files: ["**/*.test.ts", "**/*.test.tsx", "e2e/**", "bench/**", "scripts/**", "supabase/tests/**", ".husky/**"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "no-console": "off",
    },
  },
  prettier,
]

export default eslintConfig
