/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        orbit: {
          bg: 'var(--orbit-bg)',
          surface: 'var(--orbit-surface)',
          border: 'var(--orbit-border)',
          gold: 'var(--orbit-yellow)',
          blue: 'var(--orbit-blue)',
          text: 'var(--orbit-textHi)',
          muted: 'var(--orbit-textMuted)',
          accent: 'var(--orbit-amber)',
        },
      },
    },
  },
  plugins: [],
}
