// «О tapty»: короткий заголовок, текст, который слово за словом светлеет при прокрутке, и вопросы без лишних плашек.
import { lang } from '../i18n.js';
import { icon } from '../icons.js';
import { esc } from '../ui.js';
import { reveal } from '../reveal.js';

const TEXT = {
  ru: {
    crumbs: ['Главная', 'О tapty'],
    label: 'О tapty',
    title: ['Находите нужное,', 'продавайте ненужное'],
    sub: 'Бесплатные объявления Казахстана',
    post: 'Подать объявление',
    catalog: 'Смотреть объявления',
    parts: [
      ['О сервисе', 'tapty — площадка объявлений, где частные продавцы и небольшие магазины встречают своих покупателей. Мы убрали всё лишнее: нашли вещь, написали продавцу, договорились о встрече. Без посредников и без сложных шагов.'],
      ['Как это работает', 'Покупателю достаточно найти товар, посмотреть фотографии и написать продавцу в чат. Продавцу — добавить фото, цену и описание, дождаться проверки и отвечать на сообщения. У магазинов есть своя витрина, а подписчики видят новые объявления в одном месте.'],
      ['Принципы', 'Мы за честность: объявления проверяет модерация, а жалобы рассматриваются. Мы за простоту: объявление создаётся за пару минут. Мы за близость: выберите свой город и смотрите то, что продают рядом с вами.'],
    ],
    faqTitle: 'Частые вопросы',
    faq: [
      ['Что такое tapty?', 'Это площадка объявлений: здесь люди и магазины размещают товары и услуги, а покупатели находят их и связываются напрямую.'],
      ['Участвует ли tapty в сделках?', 'Нет. Площадка только соединяет продавца и покупателя. Об оплате и передаче товара вы договариваетесь сами, поэтому проверяйте товар при встрече.'],
      ['Как разместить объявление?', 'Войдите в аккаунт, нажмите «Подать объявление», добавьте фото, цену и описание. После проверки оно появится в каталоге.'],
      ['Как пожаловаться на объявление?', 'Откройте объявление и нажмите «Пожаловаться». Мы рассмотрим жалобу и скроем нарушение.'],
      ['Как связаться с поддержкой?', 'Напишите нам в Telegram: ссылка есть в профиле в разделе «Поддержка».'],
    ],
    ctaTitle: 'Начните сегодня',
    ctaText: 'Разместите первое объявление или найдите что-то нужное рядом.',
  },
  kk: {
    crumbs: ['Басты бет', 'tapty туралы'],
    label: 'tapty туралы',
    title: ['Қажеттіні табыңыз,', 'қажетсізді сатыңыз'],
    sub: 'Қазақстанның тегін хабарландырулары',
    post: 'Хабарландыру беру',
    catalog: 'Хабарландыруларды көру',
    parts: [
      ['Қызмет туралы', 'tapty — жеке сатушылар мен шағын дүкендер сатып алушыларымен кездесетін хабарландыру алаңы. Біз артық нәрсенің бәрін алып тастадық: затты таптыңыз, сатушыға жаздыңыз, кездесуге келістіңіз. Делдалсыз және күрделі қадамсыз.'],
      ['Қалай жұмыс істейді', 'Сатып алушыға тауарды тауып, суреттерін көріп, сатушыға чатта жазу жеткілікті. Сатушыға — сурет, баға және сипаттама қосып, тексеруді күтіп, хабарламаларға жауап беру. Дүкендердің өз витринасы бар, ал жазылушылар жаңа хабарландыруларды бір жерден көреді.'],
      ['Қағидаттар', 'Біз адалдық үшін: хабарландыруларды модерация тексереді, шағымдар қаралады. Біз қарапайымдылық үшін: хабарландыру бір-екі минутта жасалады. Біз жақындық үшін: қаланы таңдап, қасыңызда сатылатынды көріңіз.'],
    ],
    faqTitle: 'Жиі қойылатын сұрақтар',
    faq: [
      ['tapty деген не?', 'Бұл хабарландыру алаңы: адамдар мен дүкендер тауар мен қызмет орналастырады, сатып алушылар тікелей байланысады.'],
      ['tapty мәмілеге қатысады ма?', 'Жоқ. Алаң тек сатушы мен сатып алушыны байланыстырады. Төлем мен тауар беруді өзіңіз келісесіз.'],
      ['Хабарландыруды қалай орналастырамын?', 'Аккаунтқа кіріп, «Хабарландыру беру» түймесін басыңыз. Тексерістен кейін ол каталогта шығады.'],
      ['Хабарландыруға қалай шағымданамын?', 'Хабарландыруды ашып, «Шағымдану» түймесін басыңыз.'],
      ['Қолдау қызметіне қалай жазамын?', 'Telegram-ға жазыңыз: сілтеме профильдегі «Қолдау» бөлімінде.'],
    ],
    ctaTitle: 'Бүгін бастаңыз',
    ctaText: 'Алғашқы хабарландыруды орналастырыңыз немесе қасыңыздан керегін табыңыз.',
  },
};

// Слова светлеют, когда поднимаются выше отметки на экране. Считаем только то, что изменилось.
function wordsOnScroll(root, onLeave) {
  const blocks = [...root.querySelectorAll('.ab-text')].map((el) => ({ words: [...el.querySelectorAll('.w')], tops: [], lit: 0 }));
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    blocks.forEach((b) => b.words.forEach((w) => w.classList.add('on')));
    return;
  }
  const measure = () => {
    const y = scrollY;
    for (const b of blocks) b.tops = b.words.map((w) => w.getBoundingClientRect().top + y);
    update();
  };
  let frame = 0;
  const update = () => {
    frame = 0;
    const line = scrollY + innerHeight * 0.68;
    for (const b of blocks) {
      let n = b.lit;
      while (n < b.tops.length && b.tops[n] < line) b.words[n++].classList.add('on');
      while (n > 0 && b.tops[n - 1] >= line) b.words[--n].classList.remove('on');
      b.lit = n;
    }
  };
  const tick = () => (frame ||= requestAnimationFrame(update));
  addEventListener('scroll', tick, { passive: true });
  addEventListener('resize', measure);
  document.fonts?.ready.then(measure);
  measure();
  onLeave?.(() => {
    removeEventListener('scroll', tick);
    removeEventListener('resize', measure);
    cancelAnimationFrame(frame);
  });
}

export default function about({ root, onLeave }) {
  const x = TEXT[lang()];
  const words = (s) => s.split(' ').map((w) => `<span class="w">${esc(w)}</span>`).join(' ');
  root.innerHTML = `
    <div class="ab">
      <nav class="crumbs"><a href="/">${esc(x.crumbs[0])}</a><span>/</span><b>${esc(x.crumbs[1])}</b></nav>
      <header class="ab-hero">
        <span class="ab-label">${esc(x.label)}</span>
        <h1>${esc(x.title[0])}<br><em>${esc(x.title[1])}</em></h1>
        <p>${esc(x.sub)}</p>
        <div class="ab-actions"><a class="btn" href="/">${esc(x.catalog)}${icon('next')}</a><a class="btn ghost" href="/new">${esc(x.post)}</a></div>
      </header>
      <div class="ab-photos" aria-hidden="true" data-reveal>
        <img src="/img/about-jacket.webp" alt="" loading="lazy"><img src="/img/about-phone.webp" alt="" loading="lazy"><img src="/img/about-sofa.webp" alt="" loading="lazy">
      </div>
      ${x.parts
        .map(([label, text]) => `<section class="ab-part"><span class="ab-label">${esc(label)}</span><p class="ab-text">${words(text)}</p></section>`)
        .join('')}
      <section class="ab-faq" data-reveal>
        <h2>${esc(x.faqTitle)}</h2>
        ${x.faq
          .map(([q, a], i) => `<div class="faq"><button type="button" aria-expanded="false" aria-controls="faq${i}">${esc(q)}</button><div class="faq-a" id="faq${i}" role="region"><div><p>${esc(a)}</p></div></div></div>`)
          .join('')}
      </section>
      <section class="ab-cta" data-reveal>
        <h2>${esc(x.ctaTitle)}</h2><p>${esc(x.ctaText)}</p>
        <a class="btn" href="/new">${icon('plus')}${esc(x.post)}</a>
      </section>
    </div>`;
  root.querySelector('.ab-faq').onclick = (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const open = btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', open);
    btn.parentElement.classList.toggle('open', open);
  };
  reveal(root);
  wordsOnScroll(root, onLeave);
}
