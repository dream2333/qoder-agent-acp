import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    printWidth: 120,
    sortPackageJson: false,
  },
  lint: {
    categories: { correctness: "error" },
    options: {
      typeAware: true,
      typeCheck: true,
    },
    rules: {
      "typescript/no-explicit-any": "error",
      "typescript/ban-ts-comment": ["error", { "ts-expect-error": "allow-with-description" }],
    },
    overrides: [
      {
        files: ["src/**/*.ts"],
        excludeFiles: ["src/tests/**"],
        rules: {
          "typescript/no-unsafe-argument": "error",
          "typescript/no-unsafe-assignment": "error",
          "typescript/no-unsafe-call": "error",
          "typescript/no-unsafe-member-access": "error",
          "typescript/no-unsafe-return": "error",
        },
      },
    ],
  },
  test: {
    include: ["src/tests/**/*.test.ts"],
    testTimeout: 15_000,
  },
});
