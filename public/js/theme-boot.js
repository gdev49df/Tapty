// Подключается в <head> до стилей, чтобы тёмная тема не мигала светлой при загрузке.
(function () {
  try {
    var mode = JSON.parse(localStorage.getItem('tapty:theme')) || 'auto';
    var dark = mode === 'dark' || (mode === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = dark ? '#17171b' : '#ffffff';
  } catch (e) {}
})();
