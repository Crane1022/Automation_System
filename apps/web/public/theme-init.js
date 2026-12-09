// Applies the saved theme before first paint (kept as a file so CSP can forbid inline scripts).
try {
  var t = localStorage.getItem('wb-theme');
  if (t === 'dark' || (!t && matchMedia('(prefers-color-scheme: dark)').matches)) document.documentElement.classList.add('dark');
  // Someone was signed in on this device: the start-up screen shows the app's outline (public/boot.css).
  if (localStorage.getItem('wb-signed-in') === '1') document.documentElement.classList.add('wb-was-signed-in');
} catch (e) {}
