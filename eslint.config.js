import js from "@eslint/js";
import tseslint from "@typescript-eslint/eslint-plugin";
import tsparser from "@typescript-eslint/parser";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";

export default [
  // helper/ is the Swift Mac output helper: nothing in it is JavaScript.
  // The public ServiceCue viewer's build output is minified bundles, and wrangler's
  // state is not ours: neither is source.
  {
    ignores: [
      "build/**",
      "node_modules/**",
      "public/**",
      "helper/**",
      "publish/servicecue/public/**",
      "publish/servicecue/.wrangler/**",
    ],
  },
  js.configs.recommended,
  {
    // Plain ESM helpers run by the update scripts — Node globals, no TS parser.
    files: ["**/*.mjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.node },
    },
  },
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      parser: tsparser,
      parserOptions: { ecmaVersion: "latest", sourceType: "module" },
      globals: { ...globals.browser, ...globals.node },
    },
    plugins: {
      "@typescript-eslint": tseslint,
      "react-hooks": reactHooks,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      ...reactHooks.configs.recommended.rules,
      // tsc (strict, noUnusedLocals) already covers these; avoid duplicate noise
      // and the no-undef false positives on type-only references.
      "no-undef": "off",
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "off",
      // `interface Props extends React.XHTMLAttributes<…> {}` is an idiomatic
      // named-props pattern; allow the single-extends form.
      "@typescript-eslint/no-empty-object-type": ["error", { allowInterfaces: "with-single-extends" }],
      // errorMessage() exists to hold this one expression. It was written to
      // sweep 62 copies of it, and three more had already grown back by 1.11 --
      // two in one file, beside a sibling that imports the helper correctly.
      // A lint rule rather than a test, because it fires where the copy is typed
      // rather than in a scan somebody has to go read.
      "no-restricted-syntax": [
        "error",
        {
          // Precisely the shape errorMessage() replaces: `x instanceof Error ?
          // x.message : String(x)`. Deliberately NOT the near-misses -- a custom
          // fallback ("Upload failed") or a bare `: err` says something else, and
          // flagging those would push people to paper over the difference.
          selector:
            "ConditionalExpression[test.operator='instanceof'][test.right.name='Error']" +
            "[consequent.property.name='message']" +
            "[alternate.callee.name='String']",
          message: "Use errorMessage(err) from @main/services/errors instead of re-writing the ternary.",
        },
        {
          // The pathname of a file URL keeps its percent-encoding ("Stage Utility" becomes
          // "Stage%20Utility"), and on Windows a leading slash before the drive. Seven tests
          // read their own folder this way and failed in a checkout whose path has a space.
          selector:
            "MemberExpression[property.name='pathname'][object.type='NewExpression']" +
            ":matches([object.arguments.0.object.type='MetaProperty'], [object.arguments.1.object.type='MetaProperty'])",
          message: "Use fileURLToPath(new URL(..., import.meta.url)) from node:url: URL.pathname keeps %20 and breaks on Windows.",
        },
        {
          // A toast is read by the operator. String(err) on a real Error gives
          // "Error: <message>" (and on a rejected IPC call, a wrapped prefix), so
          // 47 toasts were changed to errorMessage() in one sweep and nothing
          // stopped the 48th. Matches String(<identifier>) anywhere inside a
          // toast call's arguments (directly or inside a template literal) and
          // nothing outside one: `new Error(String(err))` is a different
          // statement and stays legal.
          selector:
            ":matches(CallExpression[callee.name='toast'], CallExpression[callee.object.name='toast'])" +
            " CallExpression[callee.name='String'][arguments.length=1][arguments.0.type='Identifier']",
          message: "Use errorMessage(err) from @main/services/errors in a toast, not String(err): it keeps the \"Error: \" prefix.",
        },
        {
          // `void x` (a statement, `() => void x`, `(void x, y)`) inside a useCallback/useMemo
          // to "depend" on x. The React
          // Compiler drops a dependency that is only a dead read, hoists the
          // callback to module level, and nothing downstream ever sees it change:
          // use-wireless-telemetry.ts stopped re-subscribing, and the History
          // metricsVersion reads were the same shape. Only a bare identifier
          // operand matches; `void el.offsetWidth` and `void somePromise()` stay legal,
          // as do the exhaustiveness checks, which are named below.
          selector:
            "UnaryExpression[operator='void'][argument.type='Identifier']" +
            ":not([argument.name=/^(_.*|never|exhaustive|unhandled)$/])",
          message:
            "A bare `void x` is not a dependency: the React Compiler drops it. Pass the value as a real input, the way useStatusChannel takes resubscribeKey.",
        },
      ],
    },
  },
  {
    // A method-syntax signature takes its parameters bivariantly, so
    // `send(channel: string)` accepts a function that only handles IpcChannel,
    // carrying an unwired channel past invoke()'s type without a cast. The
    // property form is checked strictly. Class and object-literal methods and
    // constructors are bivariant too and out of this rule's reach;
    // api-channels.test.ts refuses a forwarder, or an object holding one, handed
    // on as a value. See IpcChannel in renderer/lib/api.ts.
    files: ["renderer/**/*.{ts,tsx}"],
    rules: { "@typescript-eslint/method-signature-style": ["error", "property"] },
  },
];
