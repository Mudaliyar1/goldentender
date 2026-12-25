import js from '@eslint/js';

export default [
  { ignores: ['public/assets/app.css', 'var/**', 'coverage/**'] },
  js.configs.recommended,
  { files: ['src/**/*.js', 'scripts/**/*.js', 'tests/**/*.js'], languageOptions: { globals: {
    AbortController: 'readonly', AbortSignal: 'readonly', Buffer: 'readonly', console: 'readonly', fetch: 'readonly', process: 'readonly',
    clearTimeout: 'readonly', setTimeout: 'readonly', TextDecoder: 'readonly', URL: 'readonly', URLSearchParams: 'readonly',
  } } },
  { files: ['public/assets/app.js', 'tests/browser.test.js'], languageOptions: { globals: {
    window: 'readonly', document: 'readonly', XMLHttpRequest: 'readonly', URL: 'readonly', FormData: 'readonly',
    fetch: 'readonly', location: 'readonly', clearTimeout: 'readonly', setTimeout: 'readonly',
  } } },
  { files: ['public/assets/festival-motion.js'], languageOptions: { globals: {
    document: 'readonly', window: 'readonly', matchMedia: 'readonly', devicePixelRatio: 'readonly',
    requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly', MutationObserver: 'readonly', ResizeObserver: 'readonly',
  } } },
];
