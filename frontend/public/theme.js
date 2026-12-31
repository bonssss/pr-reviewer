// Runs before the first paint, so a saved dark theme never flashes white.
// Light is the default. The button saves the visitor's choice (see app.js).
try {
  if (localStorage.getItem('theme') === 'dark') {
    document.documentElement.dataset.theme = 'dark';
    document.querySelector('meta[name="theme-color"]').content = '#0d131d';
  }
} catch {
  // Storage is blocked: stay on the light default.
}
