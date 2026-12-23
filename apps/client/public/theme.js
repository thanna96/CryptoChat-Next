// Runs before the first paint, so a page in dark mode never flashes light. A file and not an
// inline script, because the Content-Security-Policy refuses inline scripts.
try {
  if (localStorage.getItem('cryptochat.theme') === 'dark')
    document.documentElement.dataset.theme = 'dark';
} catch {
  // Storage is blocked: stay light.
}
