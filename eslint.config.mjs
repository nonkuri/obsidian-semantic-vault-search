// Uses the same rules as the Community directory's automated review (eslint-plugin-obsidianmd).
// Run from the project root (`npm run lint`) so manifest.json, package.json and LICENSE are checked too.
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  // Build output and Node build/test tooling are not plugin code.
  globalIgnores(["node_modules", "main.js", "esbuild.config.mjs", "eslint.config.mjs", "vitest.config.ts", "docs", ".claude"]),
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ["**/*.ts"],
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-constant-condition": ["error", { checkLoops: false }],
    },
  },
]);
