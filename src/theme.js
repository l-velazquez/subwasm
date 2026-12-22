export function bindTheme() {
  const button = document.getElementById('theme-button');
  function setTheme(dark) {
    document.documentElement.classList.toggle('dark', dark);
    button.setAttribute('aria-pressed', String(dark));
    document.querySelector('meta[name="theme-color"]').content = dark ? '#161622' : '#f7f8fd';
  }
  try { setTheme(localStorage.getItem('theme') === 'dark'); } catch { /* Storage is optional. */ }
  button.addEventListener('click', () => {
    const dark = !document.documentElement.classList.contains('dark');
    setTheme(dark);
    try { localStorage.setItem('theme', dark ? 'dark' : 'light'); } catch { /* Session only. */ }
  });
}
