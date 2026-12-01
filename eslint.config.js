import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    // host/ is ExtendScript (ES3) and panel/ runs inside CEP; both have their own
    // syntax gate in scripts/build-host.mjs instead of ESLint.
    ignores: ["dist/**", "node_modules/**", "host/**", "panel/**", ".ci/**", "coverage/**", ".claude-backups/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        Buffer: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        URL: "readonly",
        fetch: "readonly",
        AbortSignal: "readonly",
        WebSocket: "readonly",
        TextDecoder: "readonly",
        TextEncoder: "readonly",
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
);
