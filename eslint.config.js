// ESLint flat config.
// - ts/src: typed linting (recommendedTypeChecked + explicit no-unsafe-*).
//   Catches `any` leaking from JSON.parse / js-yaml / fetch().json(), which
//   tsc's noImplicitAny cannot see.
// - ts/test (.mjs): non-typed rules only; type safety there is enforced by
//   `tsc -p tsconfig.test.json` (checkJs), since the tests import the built
//   dist/index.d.ts and typed linting would couple linting to a prior build.
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**"] },
  {
    files: ["ts/src/**/*.ts"],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: ["./tsconfig.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/await-thenable": "error",
    },
  },
  {
    files: ["ts/test/**/*.mjs"],
    extends: [...tseslint.configs.recommended],
    rules: {
      // Deliberate loose typing in the guard-mutation harness (invalid configs).
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
);
