// Only erasable TypeScript syntax: Node.js loads this file with type stripping (Node.js >= 22.18)
import { defineConfig } from 'oxlint';
import type { DummyRuleMap } from 'oxlint';
import stylistic from '@stylistic/eslint-plugin';

// Formatting: the recommended rules of @stylistic (no formatter: `oxlint --fix` applies them)
const stylisticRules = stylistic.configs.customize({
    indent: 4,
    semi: true,
    braceStyle: '1tbs',
    jsx: false,
}).rules;

// Rules of the pedantic, style and restriction categories (off by default), chosen one by one
const selectedRules: DummyRuleMap = {
    // Bugs
    'eqeqeq': 'error',
    'array-callback-return': 'error',
    'default-case-last': 'error',
    'default-param-last': 'error',
    'no-case-declarations': 'error',
    'no-constructor-return': 'error',
    'no-fallthrough': 'error',
    'no-loop-func': 'error',
    'no-param-reassign': 'error',
    'no-promise-executor-return': 'error',
    'no-redeclare': 'error',
    'no-return-assign': 'error',
    'no-self-compare': 'error',
    'no-sequences': 'error',
    'no-template-curly-in-string': 'error',
    'no-throw-literal': 'error',
    'no-use-before-define': ['error', { functions: false, classes: true, variables: true }],
    'prefer-promise-reject-errors': 'error',
    'radix': 'error',
    'symbol-description': 'error',
    'oxc/bad-bitwise-operator': 'error',
    'unicorn/no-instanceof-array': 'error',
    'unicorn/no-new-buffer': 'error',
    'unicorn/no-this-assignment': 'error',
    'unicorn/no-unnecessary-array-flat-depth': 'error',
    'unicorn/no-unnecessary-array-splice-count': 'error',
    'unicorn/no-unnecessary-slice-end': 'error',
    'unicorn/no-length-as-slice-end': 'error',
    'unicorn/require-array-join-separator': 'error',
    'unicorn/require-number-to-fixed-digits-argument': 'error',

    // Library hygiene: no output, no exit, no env, no blocking import, no mutable exports
    'no-console': 'error',
    'no-new-func': 'error',
    'no-script-url': 'error',
    'unicorn/no-process-exit': 'error',
    'node/no-process-env': 'error',
    'node/no-new-require': 'error',
    'node/no-path-concat': 'error',
    'node/no-top-level-await': 'error',
    'import/no-mutable-exports': 'error',

    // ESM only, explicit file extensions, named exports
    'unicorn/prefer-module': 'error',
    'unicorn/prefer-node-protocol': 'error',
    'unicorn/prefer-import-meta-properties': 'error',
    'import/no-commonjs': 'error',
    'import/no-amd': 'error',
    'import/no-dynamic-require': 'error',
    'import/extensions': ['error', 'always', { ignorePackages: true }],
    'import/no-default-export': 'error',
    'import/first': 'error',
    'import/newline-after-import': 'error',
    'import/no-duplicates': 'error',
    'import/no-named-default': 'error',
    'import/no-cycle': 'error',

    // Errors
    'unicorn/catch-error-name': 'error',
    'unicorn/custom-error-definition': 'error',
    'unicorn/error-message': 'error',
    'unicorn/throw-new-error': 'error',
    'unicorn/prefer-type-error': 'error',
    'unicorn/prefer-optional-catch-binding': 'error',
    'unicorn/no-useless-error-capture-stack-trace': 'error',

    // Promises: async/await, no chains
    'promise/catch-or-return': 'error',
    'promise/no-nesting': 'error',
    'promise/no-return-wrap': 'error',
    'promise/param-names': 'error',
    'promise/prefer-await-to-then': 'error',
    'promise/prefer-catch': 'error',
    'unicorn/no-useless-promise-resolve-reject': 'error',

    // JSDoc: a JSDoc block lists all the params and the return value, with their types
    'jsdoc/require-property-description': 'off', // property names and types are often enough
    'jsdoc/require-param': 'error',
    'jsdoc/require-param-name': 'error',
    'jsdoc/require-param-type': 'error',
    'jsdoc/require-returns': 'error',
    'jsdoc/require-returns-type': 'error',
    'jsdoc/require-yields-type': 'error',
    'jsdoc/check-access': 'error',
    'jsdoc/empty-tags': 'error',
    'jsdoc/no-blank-blocks': 'error',

    // Readability
    'curly': ['error', 'multi-line'],
    'func-style': ['error', 'declaration', { allowArrowFunctions: true }],
    'max-depth': ['error', 4],
    'max-nested-callbacks': ['error', 4],
    'max-params': ['error', 4],
    'new-cap': 'error',
    'no-else-return': 'error',
    'no-labels': 'error',
    'no-lone-blocks': 'error',
    'no-lonely-if': 'error',
    'no-multi-assign': 'error',
    'no-multi-str': 'error',
    'no-nested-ternary': 'error',
    'no-useless-computed-key': 'error',
    'no-useless-return': 'error',
    'one-var': ['error', 'never'],
    'yoda': 'error',
    'unicorn/filename-case': ['error', { case: 'snakeCase' }],
    'unicorn/no-array-for-each': 'error',
    'unicorn/no-array-reduce': ['error', { allowSimpleOperations: false }],
    'unicorn/no-unreadable-array-destructuring': 'error',
    'unicorn/no-static-only-class': 'error',
    'unicorn/no-object-as-default-parameter': 'error',
    'unicorn/prefer-logical-operator-over-ternary': 'error',

    // Modern syntax and APIs (most are auto-fixable)
    'no-var': 'error',
    'prefer-const': 'error',
    'no-array-constructor': 'error',
    'no-new-wrappers': 'error',
    'no-object-constructor': 'error',
    'object-shorthand': 'error',
    'operator-assignment': 'error',
    'prefer-arrow-callback': 'error',
    'prefer-exponentiation-operator': 'error',
    'prefer-numeric-literals': 'error',
    'prefer-object-has-own': 'error',
    'prefer-object-spread': 'error',
    'prefer-regex-literals': 'error',
    'prefer-rest-params': 'error',
    'prefer-spread': 'error',
    'prefer-template': 'error',
    'unicorn/consistent-date-clone': 'error',
    'unicorn/consistent-existence-index-check': 'error',
    'unicorn/escape-case': 'error',
    'unicorn/new-for-builtins': 'error',
    'unicorn/no-array-method-this-argument': 'error',
    'unicorn/no-typeof-undefined': 'error',
    'unicorn/no-useless-collection-argument': 'error',
    'unicorn/no-useless-switch-case': 'error',
    'unicorn/no-zero-fractions': 'error',
    'unicorn/number-literal-case': 'error',
    'unicorn/numeric-separators-style': 'error',
    'unicorn/prefer-array-flat': 'error',
    'unicorn/prefer-array-index-of': 'error',
    'unicorn/prefer-array-some': 'error',
    'unicorn/prefer-at': 'error',
    'unicorn/prefer-class-fields': 'error',
    'unicorn/prefer-code-point': 'error',
    'unicorn/prefer-date-now': 'error',
    'unicorn/prefer-default-parameters': 'error',
    'unicorn/prefer-export-from': 'error',
    'unicorn/prefer-global-this': 'error',
    'unicorn/prefer-includes': 'error',
    'unicorn/prefer-math-min-max': 'error',
    'unicorn/prefer-math-trunc': 'error',
    'unicorn/prefer-modern-math-apis': 'error',
    'unicorn/prefer-native-coercion-functions': 'error',
    'unicorn/prefer-negative-index': 'error',
    'unicorn/prefer-number-properties': 'error',
    'unicorn/prefer-object-from-entries': 'error',
    'unicorn/prefer-prototype-methods': 'error',
    'unicorn/prefer-regexp-test': 'error',
    'unicorn/prefer-string-replace-all': 'error',
    'unicorn/prefer-string-slice': 'error',
    'unicorn/prefer-string-trim-start-end': 'error',
    'unicorn/prefer-structured-clone': 'error',
    'unicorn/text-encoding-identifier-case': 'error',

    // Lint comments: a disable comment names its rules
    'unicorn/no-abusive-eslint-disable': 'error',

    // Tests
    'vitest/consistent-test-filename': 'error',
    'vitest/consistent-test-it': ['error', { fn: 'test', withinDescribe: 'test' }],
    'vitest/max-nested-describe': ['error', { max: 3 }],
    'vitest/no-alias-methods': 'error',
    'vitest/no-conditional-in-test': 'error',
    'vitest/no-duplicate-hooks': 'error',
    'vitest/no-identical-title': 'error',
    'vitest/no-import-node-test': 'error',
    'vitest/no-test-prefixes': 'error',
    'vitest/no-test-return-statement': 'error',
    'vitest/prefer-comparison-matcher': 'error',
    'vitest/prefer-equality-matcher': 'error',
    'vitest/prefer-expect-resolves': 'error',
    'vitest/prefer-hooks-in-order': 'error',
    'vitest/prefer-hooks-on-top': 'error',
    'vitest/prefer-importing-vitest-globals': 'error',
    'vitest/prefer-spy-on': 'error',
    'vitest/prefer-strict-equal': 'error',
    'vitest/prefer-to-be': 'error',
    'vitest/prefer-to-contain': 'error',
    'vitest/prefer-to-have-length': 'error',
    'vitest/prefer-todo': 'error',
};

export default defineConfig({
    plugins: ['eslint', 'oxc', 'unicorn', 'import', 'jsdoc', 'node', 'promise', 'vitest'],
    jsPlugins: ['@stylistic/eslint-plugin'],
    env: { node: true, es2024: true },
    categories: {
        correctness: 'error',
        suspicious: 'warn',
        perf: 'warn',
    },
    rules: {
        ...selectedRules,
        ...stylisticRules,
        '@stylistic/max-len': ['error', {
            code: 120,
            tabWidth: 4,
            ignoreUrls: true,
            ignoreStrings: true,
            ignoreTemplateLiterals: true,
        }],
    },
    overrides: [
        {
            // Tools load the default export of their config files
            files: ['*.config.js', '*.config.ts'],
            rules: { 'import/no-default-export': 'off' },
        },
        {
            // The public typedefs, which editors show on hover: every field, parameter and return value says what it
            // is. These rules don't see the members of the Sqlane interface: scripts/check_api_docs.js checks them
            files: ['src/types.js'],
            rules: {
                'jsdoc/require-property-description': 'error',
                'jsdoc/require-param-description': 'error',
                'jsdoc/require-returns-description': 'error',
            },
        },
        {
            // A script: it prints its results
            files: ['bench/**'],
            rules: { 'no-console': 'off', 'node/no-top-level-await': 'off' },
        },
        {
            // The website: VitePress loads the default export of its config and theme, and the build reads its env
            // (scripts/build_site.js passes the base path and the versions)
            files: ['docs/.vitepress/**'],
            rules: { 'import/no-default-export': 'off', 'node/no-process-env': 'off' },
        },
        {
            // A jscodeshift transform: jscodeshift loads its default export
            files: ['scripts/codemod_11.js'],
            rules: { 'import/no-default-export': 'off' },
        },
        {
            // A measurement by hand (pnpm test:scale): its steps go one after the other, it reads its size from the
            // env and prints its results
            files: ['test/scale/**'],
            rules: {
                'no-console': 'off',
                'no-await-in-loop': 'off',
                'node/no-process-env': 'off',
                'vitest/no-conditional-in-test': 'off',
            },
        },
        {
            // The start of the code blocks that name them (scripts/check_doc_blocks.js): the names are used there
            files: ['docs/check/preludes/**'],
            rules: { 'no-unused-vars': 'off' },
        },
        {
            // An app: it prints, reads its env, awaits at the top level and waits for a job in a loop
            files: ['examples/**', 'test/package_smoke/**'],
            rules: {
                'no-console': 'off',
                'no-await-in-loop': 'off',
                'node/no-top-level-await': 'off',
                'node/no-process-env': 'off',
            },
        },
    ],
    ignorePatterns: ['coverage/**', 'types/**'],
});
