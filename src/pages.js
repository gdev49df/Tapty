// Страницы, которым нужны свои заголовок, описание и превью до запуска скриптов:
// ссылки в мессенджерах и поиск читают только то, что пришло в самом html.

export const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Общая оболочка сайта: из неё скрипты строят любую страницу.
export const shell = (env, url) => env.ASSETS.fetch(new Request(new URL('/', url)));

// Подставляет в оболочку заголовок, описание, превью и, если нужно, содержимое для поисковиков.
// canonical и alternates — полные адреса; robots — например 'noindex'; html — то, что окажется внутри <main>.
export function render(response, { title, description, url, image, lang, canonical, alternates = [], robots, html }) {
  const meta = {
    'og:title': title,
    'og:description': description,
    'og:url': url,
    ...(image && { 'og:image': image }),
  };
  const head =
    (canonical ? `<link rel="canonical" href="${escHtml(canonical)}">` : '') +
    alternates.map(([code, href]) => `<link rel="alternate" hreflang="${code}" href="${escHtml(href)}">`).join('') +
    (robots ? `<meta name="robots" content="${escHtml(robots)}">` : '') +
    '<meta name="twitter:card" content="summary_large_image">';
  const rewriter = new HTMLRewriter()
    .on('html', { element: (el) => lang && el.setAttribute('lang', lang) })
    .on('title', { element: (el) => el.setInnerContent(title) })
    .on('meta[name="description"]', { element: (el) => el.setAttribute('content', description) })
    .on('meta[property^="og:"]', {
      element: (el) => {
        const value = meta[el.getAttribute('property')];
        if (value) el.setAttribute('content', value);
      },
    })
    .on('head', { element: (el) => el.append(head, { html: true }) });
  if (html) rewriter.on('main#view', { element: (el) => el.setInnerContent(html, { html: true }) });
  return rewriter.transform(response);
}
