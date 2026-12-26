import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

// 模組界線只管正式程式；測試可以跨層組裝。
const testFiles = ['**/__tests__/**', '**/*.{test,spec}.{ts,tsx}', 'src/test/**']

/** 指向 `src/` 下某個目錄或模組的相對路徑（套件名稱不算，`firebase/firestore` 是 SDK 不是本專案目錄）。 */
const localPaths = (...names) => `^(\\.{1,2}/)+(${names.join('|')})(\\.tsx?)?(/|$)`
// 畫面與組裝 React 的那一層；domain 和 firebase 都不能引用。
const UI = ['components', 'auth', 'providers', 'App']
const FIREBASE_SDK = '^(@firebase/|firebase(/|$))'

const restrictImports = (...patterns) => ({
  '@typescript-eslint/no-restricted-imports': ['error', { patterns }],
})

const domainLayers = {
  regex: localPaths('firebase', 'store', 'hooks', ...UI),
  message: 'domain 不依賴 firebase、畫面、store、hooks；需要的型別放在 domain。',
}
const domainSdk = {
  regex: FIREBASE_SDK,
  allowTypeImports: true,
  message: 'domain 不使用 Firebase SDK 的值。',
}

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
    },
  },
  {
    // 需要型別資訊的規則只能用在某個 tsconfig 涵蓋的檔案。
    files: ['src/**/*.{ts,tsx}'],
    ignores: testFiles,
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
    },
  },
  {
    files: ['src/domain/**/*.{ts,tsx}'],
    ignores: testFiles,
    rules: restrictImports(domainLayers, domainSdk),
  },
  {
    // 既有設計：命令 payload 與刷臉橋接資料直接用 SDK 的 Timestamp。
    files: ['src/domain/cloudCommandSchema.ts', 'src/domain/faceBridge.ts'],
    rules: restrictImports(domainLayers, {
      ...domainSdk,
      regex: '^(@firebase/|firebase$|firebase/(?!firestore$))',
    }, {
      regex: '^firebase/firestore$',
      allowImportNames: ['Timestamp'],
      allowTypeImports: true,
      message: 'domain 只能使用 Firebase SDK 的 Timestamp。',
    }),
  },
  {
    files: ['src/firebase/**/*.{ts,tsx}'],
    ignores: testFiles,
    rules: restrictImports({
      regex: localPaths('store', 'hooks', ...UI),
      message: 'firebase 不依賴畫面、store、hooks；需要的行為由呼叫端傳入。',
    }),
  },
  {
    files: ['src/components/**/*.{ts,tsx}', 'src/auth/**/*.{ts,tsx}', 'src/App.tsx'],
    ignores: testFiles,
    rules: restrictImports({
      regex: FIREBASE_SDK,
      allowTypeImports: true,
      message: '畫面只能引用 Firebase SDK 的型別；呼叫 SDK 放在 src/firebase/。',
    }),
  },
])
