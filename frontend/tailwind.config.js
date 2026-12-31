/**
 * Tailwind supplies the reset and any one-off utilities. The design system
 * itself (tokens and components) lives in styles.css.
 * @type {import('tailwindcss').Config}
 */
export default {
  darkMode: ['selector', '[data-theme="dark"]'],
  content: ['./index.html', './app.js', './js/**/*.js'],
  theme: { extend: {} },
  plugins: [],
};
