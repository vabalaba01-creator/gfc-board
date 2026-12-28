/* Доска на двух языках (28.12.2026). Данные и таблица остаются на русском, меняется только показ.
   Слой работает поверх готовой страницы: находит русские тексты в DOM и подставляет английские.
   Откуда берётся перевод:
     1) EN_UI из i18n/en.js — интерфейс, темы, авторы, яппинг (публичное);
     2) refs/en.json и formats/en.json — подгружаются вместе со своими вкладками (публичное);
     3) сервер, лист «Переводы» — тексты карточек, задач и всё новое. Репозиторий публичный, поэтому тексты из таблицы в файлы сайта НЕ класть.
   Не переводится: всё внутри [data-no-i18n], .ru-only, .yru и содержимое полей ввода (под ними показывается перевод). */
(() => {
  const CY = /[А-Яа-яЁё]/, NUM = /\d+(?:[.,:]\d+)*/g, SKIP = '[data-no-i18n],.ru-only,.yru,script,style,textarea';
  const ATTRS = ['title', 'placeholder', 'aria-label'];
  const UI = window.EN_UI || {}, STATIC = {}, SERVER = {};
  let lang = 'en'; try { lang = localStorage.getItem('gfc-lang') === 'ru' ? 'ru' : 'en'; } catch(e){}
  try { Object.assign(SERVER, JSON.parse(localStorage.getItem('gfc-en-dict') || '{}')); } catch(e){}

  const seen = new WeakMap();        // текстовый узел → {src, out}
  const seenAttr = new WeakMap();    // элемент → {атрибут: {src, out}}
  const queue = new Set(), failed = new Set();
  let sending = false, sendTimer = 0, scanTimer = 0, serverReady = false;

  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k) ? o[k] : null;
  // Числа в ключах заменены на {n}: «строка {n}» → «row {n}». В переводе {n} — по порядку, {0}, {1} — по номеру
  function byNumber(s){
    const nums = s.match(NUM); if (!nums) return null;
    const v = own(UI, s.replace(NUM, '{n}')); if (v == null) return null;
    let i = 0; return v.replace(/\{(n|\d)\}/g, (_, k) => k === 'n' ? nums[i++] : nums[+k]);
  }
  const soft = s => { const r = find(s); return r == null ? s : r; };   // не нашли — оставить как есть
  const RULES = [
    [/^«([\s\S]+)» → (.+)$/, m => `“${soft(m[1])}” → ${soft(m[2])}`],
    [/^Точно → «(.+)»\? Нажмите ещё раз$/, m => `Move to “${soft(m[1])}”? Press again`],
    [/^Вернуть на этап «(.+)»$/, m => `Move back to “${soft(m[1])}”`],
    [/^(←|→|✓|🎞|📁|⚠️|💡) ([\s\S]+)$/, m => { const r = find(m[2]); return r == null ? null : `${m[1]} ${r}`; }],
    [/^Пост уже сделан: ([\s\S]+?)( · выложен)?$/, m => `Post already made: ${soft(m[1])}${m[2] ? ' · posted' : ''}`],
    [/^Прислал\(а\): ([\s\S]+)$/, m => `Sent by: ${soft(m[1])}`],
    [/^(Ролик (\d+)|Пост|Рилс на паузу)( — ([\s\S]+))?$/, m => {   // подпись готового: «Ролик 31 — First Hour (ролик + обложка)»
      const name = m[4] ? label(m[4]) : ''; if (name == null) return null;   // хвост незнакомый — целиком на сервер
      return (m[2] ? `Video ${m[2]}` : m[1] === 'Пост' ? 'Post' : 'Pause reel') + (name ? ` — ${name}` : ''); }],
    [/^(@[\w.]+) в Holst ↗$/, m => `${m[1]} on Holst ↗`],
    [/^(Ошибка|Не удалось загрузить|Задачи не загрузились|Отметки не загрузились|Не сохранилось|Комментарии не собрались|Темы не получились|Скопировано|Текст|Кадры|Свернуть|Увеличить кадр): ([\s\S]+)$/,
      m => `${UI[m[1] + ':'] || UI[m[1]] || m[1]}: ${soft(m[2])}`],
    [/^· ([\s\S]+)$/, m => { const r = find(m[1]); return r == null ? null : `· ${r}`; }],
    [/^([\s\S]+) ·$/, m => { const r = find(m[1]); return r == null ? null : `${r} ·`; }],
    [/^(Изменено|обновлено|Вышел|до) ([\d.:\- ,/]+)$/, m => ({'Изменено':'Changed', 'обновлено':'updated', 'Вышел':'Posted', 'до':'until'})[m[1]] + ' ' + m[2]],
    [/^(♥ |💬 )?([\d.,]+) тыс\.?( ответов)?$/, m => (m[1] || '') + m[2].replace(',', '.') + 'K' + (m[3] ? ' replies' : '')],
    [/^посты: ([\s\S]+)$/, m => `posts: ${soft(m[1])}`],
    [/^([\s\S]+): пример (\d+)$/, m => `${soft(m[1])}: example ${m[2]}`],
    [/^— ([\s\S]+)$/, m => { const r = find(m[1]); return r == null ? null : `— ${r}`; }],
  ];
  const TAIL = [[/слайд(ов|а)?(?= \d)/g, 'slide'], [/(\b1) слайд(?![а-я])/g, '$1 slide'], [/слайд(ов|а)?/g, 'slides'], [/ролик/g, 'video'], [/обложк[аи]/g, m => m.endsWith('и') ? 'covers' : 'cover'],
    [/варианта музыки/g, 'music options'], [/варианта/g, 'versions'], [/спокойная музыка/g, 'calm music'], [/бит(?![а-я])/g, 'beat'], [/НУЖНО ДОДЕЛАТЬ/g, 'TO FINISH'], [/Даша/g, 'Dasha']];
  function label(s){
    const i = s.lastIndexOf(' ('), head = i > 0 ? s.slice(0, i) : s; let tail = i > 0 ? s.slice(i) : '';
    TAIL.forEach(([re, to]) => tail = tail.replace(re, to));
    const h = find(head); return h == null || CY.test(tail) ? null : h + tail;
  }
  function find(s){
    if (!CY.test(s)) return s;
    let r = own(UI, s) ?? own(STATIC, s) ?? own(SERVER, s); if (r != null) return r;
    const flat = s.replace(/\s+/g, ' ');
    r = own(UI, flat) ?? byNumber(flat); if (r != null) return r;
    for (const [re, fn] of RULES) { const m = s.match(re); if (m) { r = fn(m); if (r != null) return r; } }
    if (s.includes(' · ')) { const p = s.split(' · ').map(x => find(x.trim())); if (p.every(x => x != null)) return p.join(' · '); }
    if (s.includes(' — ')) { const p = s.split(' — ').map(x => find(x.trim())); if (p.every(x => x != null)) return p.join(' — '); }
    return null;
  }
  function translate(raw){
    if (!CY.test(raw)) return raw;
    const core = raw.trim(), r = find(core);
    if (r != null) return raw.slice(0, raw.indexOf(core)) + r + raw.slice(raw.indexOf(core) + core.length);
    ask(core); return raw;
  }

  /* ----- Сервер: всё, чего нет в словарях ----- */
  function ask(s){ if (failed.has(s) || s.length > 9000) return; queue.add(s); if (serverReady) schedule(); }
  function schedule(){ clearTimeout(sendTimer); sendTimer = setTimeout(send, 500); }
  function remember(d){
    Object.assign(SERVER, d); for (const k in d) queue.delete(k);
    try { localStorage.setItem('gfc-en-dict', JSON.stringify(SERVER)); } catch(e){}
    rescan();
  }
  async function send(){
    if (sending || lang !== 'en' || !queue.size || !PASS) return;
    sending = true;
    const part = []; let n = 0;
    for (const s of queue) { if (part.length && (part.length >= 30 || n + s.length > 6000)) break; part.push(s); n += s.length; }
    try {
      const d = (await api({action:'translate', texts: part})).dict || {};
      part.forEach(s => { queue.delete(s); if (!(s in d)) failed.add(s); });
      remember(d);
    } catch(e){ part.forEach(s => { queue.delete(s); failed.add(s); }); console.warn('перевод:', e.message); }   // остаётся русский текст, до перезагрузки не повторяем
    sending = false; if (queue.size) schedule();
  }
  async function loadServer(){
    if (serverReady || !PASS) return;
    try { remember((await api({action:'enDict'})).dict || {}); } catch(e){ console.warn('словарь:', e.message); }
    serverReady = true; rescan(); if (queue.size) schedule();
  }

  /* ----- Подстановка ----- */
  function doText(n){
    const cur = n.data, rec = seen.get(n), src = rec && cur === rec.out ? rec.src : cur;
    const out = lang === 'en' ? translate(src) : src;
    if (rec || out !== src) seen.set(n, {src, out});
    if (cur !== out) n.data = out;
  }
  function doAttrs(el){
    if (el.closest('[data-no-i18n]')) return;
    for (const a of ATTRS) {
      const cur = el.getAttribute(a); if (cur == null) continue;
      const all = seenAttr.get(el) || {}, rec = all[a], src = rec && cur === rec.out ? rec.src : cur;
      let out = src;
      if (lang === 'en' && CY.test(src)) out = el.matches('.yhook') ? '' : translate(src);   // у хуков подсказка — русский перевод, в английском она не нужна
      if (rec || out !== src) { all[a] = {src, out}; seenAttr.set(el, all); }
      if (cur !== out) el.setAttribute(a, out);
    }
  }
  // Поле правки хранит русский оригинал (он уходит в таблицу), перевод — плашкой под полем
  function doArea(ta){
    let box = ta.nextElementSibling; if (!box || !box.matches('.entr')) box = null;
    const src = (ta.defaultValue || '').trim();
    if (lang !== 'en' || !CY.test(src) || ta.closest('[data-no-i18n]')) { if (box) box.remove(); return; }
    const r = find(src); if (r == null) { ask(src); return; }
    if (!box) { box = document.createElement('div'); box.className = 'entr'; box.setAttribute('data-no-i18n', ''); ta.after(box); }
    const t = 'English: ' + r; if (box.textContent !== t) box.textContent = t;
  }
  function scan(root){
    if (root.nodeType === 3) { if (root.parentElement && !root.parentElement.closest(SKIP)) doText(root); return; }
    if (root.nodeType !== 1 || root.closest('[data-no-i18n],.ru-only,.yru,script,style')) return;
    if (root.matches('textarea')) { doAttrs(root); doArea(root); return; }
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, { acceptNode: n =>
      n.nodeType === 1 ? (n.matches(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP) : NodeFilter.FILTER_ACCEPT });
    const nodes = []; while (w.nextNode()) nodes.push(w.currentNode); nodes.forEach(doText);
    doAttrs(root); root.querySelectorAll('[title],[placeholder],[aria-label]').forEach(doAttrs);
    root.querySelectorAll('textarea').forEach(doArea);
  }
  function rescan(){ clearTimeout(scanTimer); scanTimer = setTimeout(() => { if (lang === 'en') scan(document.body); }, 30); }

  const obs = new MutationObserver(list => {
    for (const m of list) {
      if (m.type === 'childList') m.addedNodes.forEach(n => { if (n.isConnected) scan(n); });
      else if (m.type === 'characterData') scan(m.target);
      else doAttrs(m.target);
    }
    obs.takeRecords();   // свои же правки не разбираем второй раз
  });
  function watch(on){ obs.disconnect(); if (on) obs.observe(document.body, {subtree:true, childList:true, characterData:true, attributes:true, attributeFilter: ATTRS}); }

  let docTitle = '';
  function apply(){
    document.documentElement.lang = lang;
    docTitle = docTitle || document.title; document.title = lang === 'en' ? soft(docTitle) : docTitle;
    const b = document.getElementById('langBtn');
    if (b) { b.textContent = lang === 'en' ? 'Русский' : 'English'; b.title = lang === 'en' ? 'Показать доску на русском' : 'Show the board in English'; }
    watch(false); scan(document.body); watch(lang === 'en');
    if (lang === 'en') loadServer();
  }

  window.I18N = {
    get lang(){ return lang; },
    toggle(){ lang = lang === 'en' ? 'ru' : 'en'; try { localStorage.setItem('gfc-lang', lang); } catch(e){} apply(); },
    start(){ const b = document.getElementById('langBtn'); if (b) b.onclick = () => window.I18N.toggle(); apply(); },
    ready(){ if (lang === 'en') loadServer(); },   // пароль принят, можно спрашивать сервер
    async add(url){ try { const r = await fetch(url); if (r.ok) Object.assign(STATIC, await r.json()); } catch(e){} },
    // Поиск: к русским полям добавляются их переводы, чтобы искать на обоих языках
    hay(parts){ return parts.map(p => { const s = String(p ?? ''); if (lang !== 'en' || !CY.test(s)) return s; const r = find(s.trim()); return r == null ? s : s + ' ' + r; }).join(' '); },
    missing(){ return [...queue, ...failed]; },
  };
})();
