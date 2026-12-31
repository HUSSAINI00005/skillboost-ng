'use strict';
// SkillBoost NG - free learning site. Server-rendered pages (good for Google, AdSense and Facebook previews).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const SITE_NAME = process.env.SITE_NAME || 'SkillBoost NG';
const TAGLINE = 'Learn Skills. Build Your Future.';
const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const ADSENSE_CLIENT = (process.env.ADSENSE_CLIENT || '').trim();
const ADSENSE_SLOT = (process.env.ADSENSE_SLOT || '').trim();
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

const TYPES = {
    course: { label: 'Courses', one: 'Course', path: 'courses', blurb: 'Step-by-step courses to build practical digital skills.' },
    ebook: { label: 'Ebooks', one: 'Ebook', path: 'ebooks', blurb: 'Free ebooks you can read and download.' },
    lesson: { label: 'Lessons', one: 'Lesson', path: 'lessons', blurb: 'Short lessons you can finish in one sitting.' },
    article: { label: 'Articles', one: 'Article', path: 'articles', blurb: 'Tips, guides and news for digital learners.' },
};
const TYPE_BY_PATH = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v.path, k]));

// ---------- helpers ----------
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clip = (s, n) => String(s || '').trim().slice(0, n);
const httpsUrl = (u) => { try { return new URL(u).protocol === 'https:'; } catch (e) { return false; } };
const slugify = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'item';
const fmtDate = (t) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const hmac = (s) => crypto.createHmac('sha256', SESSION_SECRET).update(s).digest('hex');

function inline(s) { return esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>'); }
function fmtBody(body) {
    return String(body || '').replace(/\r\n/g, '\n').split(/\n{2,}/).map((b) => {
        const t = b.trim();
        if (!t) return '';
        if (/^###\s+/.test(t)) return '<h3>' + inline(t.replace(/^###\s+/, '')) + '</h3>';
        if (/^##\s+/.test(t)) return '<h2>' + inline(t.replace(/^##\s+/, '')) + '</h2>';
        const lines = t.split('\n');
        if (lines.every((l) => /^[-*]\s+/.test(l))) return '<ul>' + lines.map((l) => '<li>' + inline(l.replace(/^[-*]\s+/, '')) + '</li>').join('') + '</ul>';
        return '<p>' + lines.map(inline).join('<br>') + '</p>';
    }).join('\n');
}

function videoHtml(u) {
    if (!u) return '';
    let id = '';
    try {
        const x = new URL(u);
        if (x.hostname.endsWith('youtube.com')) id = x.searchParams.get('v') || (x.pathname.match(/^\/(?:embed|shorts)\/([\w-]{6,20})/) || [])[1] || '';
        else if (x.hostname === 'youtu.be') id = x.pathname.slice(1);
    } catch (e) { return ''; }
    id = id.replace(/[^\w-]/g, '');
    if (id) return '<div class="video"><iframe src="https://www.youtube-nocookie.com/embed/' + esc(id) + '" title="Video" loading="lazy" allowfullscreen></iframe></div>';
    if (/\.(mp4|webm)(\?|$)/i.test(u)) return '<video class="vid" controls playsinline preload="none" src="' + esc(u) + '"></video>';
    return '<p><a class="btn ghost" href="' + esc(u) + '" target="_blank" rel="noopener">Watch the video</a></p>';
}

// ---------- storage (Postgres if DATABASE_URL is set, otherwise JSON files) ----------
function makeStore() {
    if (process.env.DATABASE_URL) {
        const { Pool } = require('pg');
        const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false } });
        return {
            kind: 'postgres',
            async init() {
                await pool.query('CREATE TABLE IF NOT EXISTS content (id TEXT PRIMARY KEY, data JSONB NOT NULL); CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL); CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, data BYTEA NOT NULL)');
            },
            async list() { return (await pool.query('SELECT data FROM content')).rows.map((r) => r.data); },
            async put(it) { await pool.query('INSERT INTO content (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = $2', [it.id, it]); },
            async del(id) { await pool.query('DELETE FROM content WHERE id = $1', [id]); },
            async settings() { const o = {}; (await pool.query('SELECT k, v FROM settings')).rows.forEach((r) => { o[r.k] = r.v; }); return o; },
            async setSettings(o) { for (const [k, v] of Object.entries(o)) await pool.query('INSERT INTO settings (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = $2', [k, v]); },
            async putImage(id, buf) { await pool.query('INSERT INTO images (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = $2', [id, buf]); },
            async getImage(id) { const r = await pool.query('SELECT data FROM images WHERE id = $1', [id]); return r.rows[0] ? r.rows[0].data : null; },
            async delImage(id) { await pool.query('DELETE FROM images WHERE id = $1', [id]); },
        };
    }
    const file = path.join(DATA_DIR, 'data.json');
    const imgDir = path.join(DATA_DIR, 'img');
    let db = { content: [], settings: {} };
    const save = () => { const t = file + '.tmp'; fs.writeFileSync(t, JSON.stringify(db)); fs.renameSync(t, file); };
    return {
        kind: 'file',
        async init() {
            fs.mkdirSync(imgDir, { recursive: true });
            if (fs.existsSync(file)) db = JSON.parse(fs.readFileSync(file, 'utf8'));
        },
        async list() { return db.content.slice(); },
        async put(it) { const i = db.content.findIndex((x) => x.id === it.id); if (i >= 0) db.content[i] = it; else db.content.push(it); save(); },
        async del(id) { db.content = db.content.filter((x) => x.id !== id); save(); },
        async settings() { return Object.assign({}, db.settings); },
        async setSettings(o) { Object.assign(db.settings, o); save(); },
        async putImage(id, buf) { fs.writeFileSync(path.join(imgDir, id + '.jpg'), buf); },
        async getImage(id) { const p = path.join(imgDir, id + '.jpg'); return fs.existsSync(p) ? fs.readFileSync(p) : null; },
        async delImage(id) { const p = path.join(imgDir, id + '.jpg'); if (fs.existsSync(p)) fs.unlinkSync(p); },
    };
}
const store = makeStore();

// ---------- layout ----------
const CSS = ':root{--bg:#f4faf5;--card:#fff;--ink:#12261a;--mute:#4d6656;--green:#16a34a;--deep:#0f6b33;--line:#cfe5d6;--on:#fff}@media(prefers-color-scheme:dark){:root{--bg:#0d1a12;--card:#14261b;--ink:#e8f5ec;--mute:#9bb8a5;--green:#22c55e;--deep:#86efac;--line:#244433;--on:#06210f}}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:400 17px/1.7 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}a{color:var(--deep);font-weight:600}main,header>div,footer>div{max-width:760px;margin:0 auto;padding:0 18px}header{border-bottom:1px solid var(--line);background:var(--card)}header>div{display:flex;flex-wrap:wrap;gap:8px 18px;align-items:center;justify-content:space-between;padding-top:12px;padding-bottom:12px}.brand{font-weight:800;font-size:1.15rem;text-decoration:none;color:var(--deep)}nav{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:.95rem}h1{font-size:clamp(1.9rem,7vw,2.8rem);line-height:1.15;margin:26px 0 10px;letter-spacing:-.02em}h2{font-size:1.4rem;margin:34px 0 10px}h3{font-size:1.15rem;margin:24px 0 8px}.lead{color:var(--mute);max-width:52ch}.btn{display:inline-block;background:var(--green);color:var(--on);font-weight:800;text-decoration:none;padding:13px 20px;border-radius:12px;border:2px solid var(--green);cursor:pointer;font:inherit;font-weight:800}.btn.ghost{background:transparent;color:var(--deep)}.row{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0}.grid{display:grid;gap:14px}.card{display:block;background:var(--card);border:1px solid var(--line);border-radius:16px;overflow:hidden;text-decoration:none;color:var(--ink);font-weight:400}.card img{width:100%;height:auto;display:block;aspect-ratio:3/2;object-fit:cover;background:var(--line)}.card .in{padding:14px 16px}.card b{display:block;font-size:1.05rem}.tag{font-size:.78rem;font-weight:700;color:var(--deep);text-transform:uppercase;letter-spacing:.04em}.meta{color:var(--mute);font-size:.88rem}.card p{margin:6px 0 0;color:var(--mute);font-size:.95rem}.cover{width:100%;height:auto;border-radius:16px;margin:14px 0}.video{position:relative;padding-top:56.25%;margin:16px 0}.video iframe{position:absolute;inset:0;width:100%;height:100%;border:0;border-radius:14px}.vid{width:100%;border-radius:14px;margin:16px 0;background:#000}.ad{margin:24px 0;text-align:center;min-height:90px}.ad small{display:block;color:var(--mute);font-size:.72rem}article ul{padding-left:22px}details{border-top:1px solid var(--line);padding:12px 0}summary{cursor:pointer;font-weight:700}footer{margin-top:50px;border-top:1px solid var(--line);padding:22px 0;font-size:.88rem;color:var(--mute)}footer nav{margin-bottom:10px}input,textarea,select{width:100%;font:inherit;color:var(--ink);background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px}textarea{min-height:240px}label{display:block;font-weight:700;margin:14px 0 4px;font-size:.92rem}.note{color:var(--mute);font-size:.88rem}.msg{background:var(--card);border:1px solid var(--green);border-radius:10px;padding:10px 14px;margin:14px 0}.err{border-color:#b91c1c;color:#b91c1c}.tbl{width:100%;border-collapse:collapse}.tbl td{padding:10px 6px;border-top:1px solid var(--line);vertical-align:top}a:focus-visible,button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,summary:focus-visible{outline:3px solid var(--green);outline-offset:2px}';

function layout(ctx, o) {
    const base = ctx.base;
    const canonical = base + (o.path || '/');
    const title = o.title ? o.title + ' | ' + SITE_NAME : SITE_NAME + ' | Learn Digital Skills';
    const desc = o.desc || 'Learn practical digital skills, including content creation, Canva design, and digital marketing.';
    const image = o.image ? (o.image.startsWith('http') ? o.image : base + o.image) : base + '/img/site.jpg';
    const ads = ADSENSE_CLIENT ? '<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=' + esc(ADSENSE_CLIENT) + '" crossorigin="anonymous"></script>' : '';
    const nav = Object.values(TYPES).map((t) => '<a href="/' + t.path + '">' + t.label + '</a>').join('') + '<a href="/about">About</a><a href="/contact">Contact</a>';
    const head = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>' + esc(title) + '</title><meta name="description" content="' + esc(desc) + '">' +
        (o.noindex ? '<meta name="robots" content="noindex,nofollow">' : '<link rel="canonical" href="' + esc(canonical) + '">') +
        '<meta property="og:site_name" content="' + esc(SITE_NAME) + '"><meta property="og:title" content="' + esc(o.title ? o.title + ' | ' + SITE_NAME : SITE_NAME + ' | Learn Digital Skills') + '">' +
        '<meta property="og:description" content="' + esc(desc) + '"><meta property="og:type" content="' + (o.ogType || 'website') + '"><meta property="og:url" content="' + esc(canonical) + '">' +
        '<meta property="og:image" content="' + esc(image) + '"><meta name="twitter:card" content="summary_large_image">' +
        '<link rel="icon" type="image/png" href="/favicon.png"><link rel="apple-touch-icon" href="/favicon.png"><link rel="alternate" type="application/rss+xml" title="' + esc(SITE_NAME) + '" href="/feed.xml">' +
        (o.jsonld ? '<script type="application/ld+json">' + JSON.stringify(o.jsonld).replace(/</g, '\\u003c') + '</script>' : '') +
        ads + '<style>' + CSS + '</style></head><body>';
    const foot = '<footer><div><nav><a href="/about">About</a><a href="/contact">Contact</a><a href="/faq">FAQ</a><a href="/terms">Terms</a><a href="/privacy">Privacy Policy</a></nav>' +
        '<p>' + esc(SITE_NAME) + ' is an independent, free learning site. It is not affiliated with or endorsed by Meta or Google. Lessons are educational and we do not promise any income or job outcome. Advertisements may be shown.</p></div></footer></body></html>';
    return head + '<header><div><a class="brand" href="/">' + esc(SITE_NAME) + '</a><nav aria-label="Main">' + nav + '</nav></div></header><main>' + o.body + '</main>' + foot;
}

const adSlot = () => (ADSENSE_CLIENT && ADSENSE_SLOT)
    ? '<div class="ad"><small>Advertisement</small><ins class="adsbygoogle" style="display:block" data-ad-client="' + esc(ADSENSE_CLIENT) + '" data-ad-slot="' + esc(ADSENSE_SLOT) + '" data-ad-format="auto" data-full-width-responsive="true"></ins><script>(adsbygoogle=window.adsbygoogle||[]).push({});</script></div>'
    : '';

const coverSrc = (it) => it.coverImage ? '/img/' + it.coverImage + '.jpg' : (it.coverUrl || '');
const itemPath = (it) => '/' + TYPES[it.type].path + '/' + it.slug;

function card(it) {
    const img = coverSrc(it);
    return '<a class="card" href="' + esc(itemPath(it)) + '">' + (img ? '<img src="' + esc(img) + '" alt="' + esc(it.title) + '" loading="lazy">' : '') +
        '<div class="in"><span class="tag">' + esc(TYPES[it.type].one) + (it.category ? ' - ' + esc(it.category) : '') + '</span><b>' + esc(it.title) + '</b><span class="meta">' + fmtDate(it.updatedAt || it.createdAt) + '</span><p>' + esc(it.summary) + '</p></div></a>';
}

// ---------- public pages ----------
async function published() {
    return (await store.list()).filter((x) => x.published).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

async function pageHome(ctx) {
    const all = await published();
    let body = '<h1>Learn Digital Skills. Build Your Future.</h1><p class="lead">' + esc(SITE_NAME) + ' is a free place to learn practical digital skills, such as content creation, Canva design and digital marketing, right from your phone.</p>' +
        '<div class="row"><a class="btn" href="#latest">Explore Lessons</a><a class="btn ghost" href="/ebooks">Browse Ebooks</a></div>';
    if (all.length === 0) {
        body += '<p class="msg">New free lessons, courses and ebooks are being added. Please check back soon.</p>';
    } else {
        body += '<h2 id="latest">Recently added</h2><div class="grid">' + all.slice(0, 6).map(card).join('') + '</div>';
        for (const [k, t] of Object.entries(TYPES)) {
            const list = all.filter((x) => x.type === k).slice(0, 3);
            if (list.length) body += '<h2>' + t.label + '</h2><p class="lead">' + esc(t.blurb) + '</p><div class="grid">' + list.map(card).join('') + '</div><p><a href="/' + t.path + '">See all ' + t.label.toLowerCase() + '</a></p>';
        }
    }
    return layout(ctx, { path: '/', body, jsonld: { '@context': 'https://schema.org', '@type': 'WebSite', name: SITE_NAME, url: ctx.base + '/' } });
}

async function pageList(ctx, type, query) {
    const t = TYPES[type];
    const all = (await published()).filter((x) => x.type === type);
    const cats = Array.from(new Set(all.map((x) => x.category).filter(Boolean))).sort();
    const c = query.get('c') || '';
    const list = c ? all.filter((x) => x.category === c) : all;
    let body = '<h1>' + t.label + '</h1><p class="lead">' + esc(t.blurb) + '</p>';
    if (cats.length) body += '<p>' + ['<a href="/' + t.path + '">All</a>'].concat(cats.map((x) => '<a href="/' + t.path + '?c=' + encodeURIComponent(x) + '">' + esc(x) + '</a>')).join(' &middot; ') + '</p>';
    body += list.length ? '<div class="grid">' + list.slice(0, 100).map(card).join('') + '</div>' : '<p class="msg">Nothing here yet. Please check back soon.</p>';
    return layout(ctx, { path: '/' + t.path, title: t.label, desc: t.blurb, body, noindex: Boolean(c) });
}

async function pageItem(ctx, type, slug) {
    const t = TYPES[type];
    const all = await published();
    const it = all.find((x) => x.type === type && x.slug === slug);
    if (!it) return null;
    const img = coverSrc(it);
    const related = all.filter((x) => x.type === type && x.id !== it.id).slice(0, 3);
    let body = '<article><span class="tag">' + esc(t.one) + (it.category ? ' - ' + esc(it.category) : '') + '</span><h1>' + esc(it.title) + '</h1><p class="meta">Updated ' + fmtDate(it.updatedAt || it.createdAt) + '</p>' +
        (it.summary ? '<p class="lead">' + esc(it.summary) + '</p>' : '') +
        (img ? '<img class="cover" src="' + esc(img) + '" alt="' + esc(it.title) + '">' : '') + videoHtml(it.videoUrl) + adSlot() + fmtBody(it.body) +
        (it.fileUrl ? '<p><a class="btn" href="' + esc(it.fileUrl) + '" target="_blank" rel="noopener">' + (type === 'ebook' ? 'Download the ebook' : 'Open the file') + '</a></p>' : '') + adSlot() + '</article>' +
        '<p class="row"><a class="btn ghost" href="https://wa.me/?text=' + encodeURIComponent(it.title + ' ' + ctx.base + itemPath(it)) + '" target="_blank" rel="noopener">Share on WhatsApp</a><a class="btn ghost" href="https://www.facebook.com/sharer/sharer.php?u=' + encodeURIComponent(ctx.base + itemPath(it)) + '" target="_blank" rel="noopener">Share on Facebook</a></p>';
    if (related.length) body += '<h2>More ' + t.label.toLowerCase() + '</h2><div class="grid">' + related.map(card).join('') + '</div>';
    return layout(ctx, {
        path: itemPath(it), title: it.title, desc: it.summary || it.title, image: img, ogType: 'article', body,
        jsonld: { '@context': 'https://schema.org', '@type': 'Article', headline: it.title, description: it.summary || '', datePublished: new Date(it.createdAt).toISOString(), dateModified: new Date(it.updatedAt || it.createdAt).toISOString(), mainEntityOfPage: ctx.base + itemPath(it) },
    });
}

async function pageStatic(ctx, name) {
    const s = await store.settings();
    const pages = {
        about: ['About ' + SITE_NAME, '<p>' + esc(SITE_NAME) + ' is a free learning website for people in Nigeria and beyond who want practical digital skills. We publish courses, ebooks, lessons and articles on topics such as content creation, Canva design and digital marketing.</p><h2>How it works</h2><p>Everything on the site is free to read and learn from. The site is supported by advertising, so you may see ads next to the content.</p><h2>Our promise</h2><p>We aim to publish useful, honest content. We do not promise income, jobs or specific results from any lesson, and we never ask for your passwords, BVN, NIN, OTP or card details.</p>'],
        faq: ['Frequently Asked Questions', ['Is ' + SITE_NAME + ' free?|Yes. All lessons, courses and ebooks are free to use.', 'How do you make money?|The site shows advertisements. We never charge you to learn.', 'Do I need an account?|No. You can read everything without signing up.', 'Do you ask for my BVN, NIN, OTP or bank password?|Never. Do not share these with anyone claiming to be us.', 'Will I earn money after finishing a lesson?|We cannot promise any income. The lessons teach skills; results depend on your effort and circumstances.', 'How do I contact you?|Use the Contact page.'].map((q) => { const [a, b] = q.split('|'); return '<details><summary>' + esc(a) + '</summary><p>' + esc(b) + '</p></details>'; }).join('')],
        terms: ['Terms and Conditions', '<p>By using ' + esc(SITE_NAME) + ' you agree to these terms.</p><h2>Using the site</h2><p>The content is provided free for personal learning. Do not copy and resell our content, misuse the site or try to break it.</p><h2>No guarantees</h2><p>Content is educational. We do not guarantee any income, job or specific result, and we may change or remove content at any time.</p><h2>Advertising and links</h2><p>The site may show advertisements and link to other websites. We are not responsible for third-party sites.</p><h2>Changes</h2><p>We may update these terms. The current version is always on this page.</p>'],
        privacy: ['Privacy Policy', '<h2>What we collect</h2><p>You can browse without an account. Our servers keep ordinary technical logs, such as pages requested, to run and protect the site. If you contact us, we keep your message and contact details so we can reply.</p><h2>Advertising and cookies</h2><p>We use Google AdSense to show ads. Google and its partners may use cookies to show ads based on your visits to this and other sites. You can learn how Google uses data from sites that use its services at <a href="https://policies.google.com/technologies/partner-sites" rel="noopener">policies.google.com/technologies/partner-sites</a>, and manage personalised ads at <a href="https://adssettings.google.com" rel="noopener">adssettings.google.com</a>.</p><h2>What we never ask for</h2><p>We never ask for your BVN, NIN, OTP, card numbers or bank passwords.</p><h2>Your choices</h2><p>You can ask us to correct or delete any information you sent us through the <a href="/contact">Contact page</a>.</p>'],
    };
    if (name === 'contact') {
        const digits = (s.whatsappNumber || '').replace(/\D/g, '');
        let b = '<p>Questions, feedback or a correction? Get in touch.</p>';
        if (s.contactEmail) b += '<p>Email: <a href="mailto:' + esc(s.contactEmail) + '">' + esc(s.contactEmail) + '</a></p>';
        const btns = (/^\d{8,15}$/.test(digits) ? '<a class="btn" href="https://wa.me/' + digits + '" target="_blank" rel="noopener">Chat on WhatsApp</a>' : '') +
            (s.whatsappChannel && httpsUrl(s.whatsappChannel) ? '<a class="btn ghost" href="' + esc(s.whatsappChannel) + '" target="_blank" rel="noopener">Follow our WhatsApp channel</a>' : '') +
            (s.facebookUrl && httpsUrl(s.facebookUrl) ? '<a class="btn ghost" href="' + esc(s.facebookUrl) + '" target="_blank" rel="noopener">Follow us on Facebook</a>' : '');
        if (!s.contactEmail && !btns) b += '<p>Our contact details will be shown here soon.</p>';
        b += '<div class="row">' + btns + '</div><p class="note">Please do not send passwords, OTPs, BVN, NIN or card details.</p>';
        return layout(ctx, { path: '/contact', title: 'Contact Us', body: '<h1>Contact Us</h1>' + b });
    }
    const p = pages[name];
    if (!p) return null;
    return layout(ctx, { path: '/' + name, title: p[0], body: '<h1>' + esc(p[0]) + '</h1>' + p[1] });
}

async function sitemap(ctx) {
    const all = await published();
    const urls = ['/', '/about', '/contact', '/faq', '/terms', '/privacy'].concat(Object.values(TYPES).map((t) => '/' + t.path)).map((u) => ({ u, d: '' }))
        .concat(all.map((it) => ({ u: itemPath(it), d: new Date(it.updatedAt || it.createdAt).toISOString().slice(0, 10) })));
    return '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + urls.map((x) => '<url><loc>' + esc(ctx.base + x.u) + '</loc>' + (x.d ? '<lastmod>' + x.d + '</lastmod>' : '') + '</url>').join('') + '</urlset>';
}

async function feed(ctx) {
    const all = (await published()).slice(0, 20);
    return '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>' + esc(SITE_NAME) + '</title><link>' + esc(ctx.base) + '/</link><description>' + esc(TAGLINE) + '</description>' +
        all.map((it) => '<item><title>' + esc(it.title) + '</title><link>' + esc(ctx.base + itemPath(it)) + '</link><guid>' + esc(ctx.base + itemPath(it)) + '</guid><pubDate>' + new Date(it.createdAt).toUTCString() + '</pubDate><description>' + esc(it.summary) + '</description></item>').join('') + '</channel></rss>';
}

// ---------- admin ----------
const attempts = new Map();
function clientIp(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }
function parseCookies(req) { const o = {}; String(req.headers.cookie || '').split(';').forEach((p) => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }); return o; }
function sessionOk(req) {
    const v = parseCookies(req).sb_admin || '';
    const [ts, sig] = v.split('.');
    if (!ts || !sig || sig !== hmac('s' + ts)) return '';
    return Date.now() - Number(ts) < 7 * 864e5 ? v : '';
}
const csrf = (session) => hmac('c' + session);

function readBody(req, limit) {
    return new Promise((resolve, reject) => {
        let size = 0; const chunks = [];
        req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

function adminLayout(ctx, inner, msg, isErr) {
    return layout(ctx, { title: 'Admin', noindex: true, path: '/admin', body: '<h1>Admin</h1>' + (msg ? '<div class="msg' + (isErr ? ' err' : '') + '" role="status">' + esc(msg) + '</div>' : '') + inner });
}

function adminHome(ctx, session, items, msg, isErr) {
    const rows = items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map((it) =>
        '<tr><td><b>' + esc(it.title) + '</b><br><span class="meta">' + esc(TYPES[it.type].one) + ' - ' + (it.published ? 'Published' : 'Draft') + '</span></td><td><a href="/admin/edit/' + esc(it.id) + '">Edit</a><br>' +
        '<form method="post" action="/admin/delete" onsubmit="return confirm(\'Delete this item? This cannot be undone.\')"><input type="hidden" name="csrf" value="' + csrf(session) + '"><input type="hidden" name="id" value="' + esc(it.id) + '"><button class="btn ghost" style="padding:6px 12px">Delete</button></form></td></tr>').join('');
    const counts = 'You have ' + items.length + ' items, ' + items.filter((x) => x.published).length + ' published.';
    return adminLayout(ctx, '<p class="lead">' + counts + '</p><p class="row"><a class="btn" href="/admin/new">Add new content</a><a class="btn ghost" href="/admin/settings">Settings</a></p><table class="tbl">' + rows + '</table>' +
        '<form method="post" action="/admin/logout"><input type="hidden" name="csrf" value="' + csrf(session) + '"><button class="btn ghost">Sign out</button></form>', msg, isErr);
}

function adminForm(ctx, session, it, msg, isErr) {
    it = it || { type: 'lesson', published: false };
    const opt = Object.entries(TYPES).map(([k, t]) => '<option value="' + k + '"' + (it.type === k ? ' selected' : '') + '>' + t.one + '</option>').join('');
    const cur = coverSrc(it);
    const js = '<script>(function(){var f=document.getElementById("coverfile"),h=document.getElementById("coverData"),p=document.getElementById("preview"),n=document.getElementById("cnote");f.onchange=function(){var file=f.files[0];if(!file)return;if(!/^image\\/(jpeg|png|webp)$/.test(file.type)){n.textContent="Choose a JPG, PNG or WebP image.";f.value="";return}var r=new FileReader();r.onload=function(){var im=new Image();im.onload=function(){var s=Math.min(1,1200/Math.max(im.width,im.height)),c=document.createElement("canvas");c.width=Math.round(im.width*s);c.height=Math.round(im.height*s);var g=c.getContext("2d");g.fillStyle="#fff";g.fillRect(0,0,c.width,c.height);g.drawImage(im,0,0,c.width,c.height);var u=c.toDataURL("image/jpeg",.82);h.value=u.split(",")[1];p.src=u;p.style.display="block";n.textContent="New image chosen. It is saved when you tap Save."};im.onerror=function(){n.textContent="Could not read that image."};im.src=r.result};r.readAsDataURL(file)}})()</script>';
    const form = '<form method="post" action="/admin/save"><input type="hidden" name="csrf" value="' + csrf(session) + '"><input type="hidden" name="id" value="' + esc(it.id || '') + '">' +
        '<label for="type">Type</label><select id="type" name="type">' + opt + '</select>' +
        '<label for="title">Title</label><input id="title" name="title" maxlength="120" required value="' + esc(it.title || '') + '">' +
        '<label for="summary">Short summary (shown on cards and in Google)</label><input id="summary" name="summary" maxlength="300" value="' + esc(it.summary || '') + '">' +
        '<label for="category">Category (optional, example: Canva)</label><input id="category" name="category" maxlength="40" value="' + esc(it.category || '') + '">' +
        '<label for="body">Full text</label><textarea id="body" name="body" maxlength="60000">' + esc(it.body || '') + '</textarea><p class="note">Tip: start a line with ## for a heading, - for a bullet list, and put **bold** around words. Leave a blank line between paragraphs.</p>' +
        '<label for="coverfile">Cover image</label><img id="preview" class="cover" alt="Cover preview" style="max-width:320px;' + (cur ? '' : 'display:none') + '" src="' + esc(cur) + '"><input id="coverfile" type="file" accept="image/jpeg,image/png,image/webp"><input type="hidden" id="coverData" name="coverData"><p class="note" id="cnote"></p>' +
        '<label for="coverUrl">Or a cover image link (https://)</label><input id="coverUrl" name="coverUrl" inputmode="url" value="' + esc(it.coverUrl || '') + '">' +
        (it.coverImage ? '<label><input type="checkbox" name="removeCover" value="1" style="width:auto"> Remove the uploaded cover image</label>' : '') +
        '<label for="videoUrl">Video link (YouTube or a direct .mp4 link, https://)</label><input id="videoUrl" name="videoUrl" inputmode="url" value="' + esc(it.videoUrl || '') + '">' +
        '<label for="fileUrl">Download link for an ebook or file (https://)</label><input id="fileUrl" name="fileUrl" inputmode="url" value="' + esc(it.fileUrl || '') + '">' +
        '<label for="slug">Page address (optional, letters and numbers)</label><input id="slug" name="slug" maxlength="80" value="' + esc(it.slug || '') + '">' +
        '<label><input type="checkbox" name="published" value="1" style="width:auto"' + (it.published ? ' checked' : '') + '> Published (visible to everyone)</label>' +
        '<p class="row"><button class="btn">Save</button><a class="btn ghost" href="/admin">Cancel</a></p></form>' + js;
    return adminLayout(ctx, form, msg, isErr);
}

function adminSettings(ctx, session, s, msg, isErr) {
    return adminLayout(ctx, '<form method="post" action="/admin/settings"><input type="hidden" name="csrf" value="' + csrf(session) + '">' +
        '<label for="contactEmail">Contact email (optional)</label><input id="contactEmail" name="contactEmail" type="email" value="' + esc(s.contactEmail || '') + '">' +
        '<label for="whatsappNumber">WhatsApp number with country code, digits only (optional)</label><input id="whatsappNumber" name="whatsappNumber" inputmode="numeric" value="' + esc(s.whatsappNumber || '') + '">' +
        '<label for="whatsappChannel">WhatsApp channel link (https://whatsapp.com/channel/...)</label><input id="whatsappChannel" name="whatsappChannel" inputmode="url" value="' + esc(s.whatsappChannel || '') + '">' +
        '<label for="facebookUrl">Facebook page link (optional)</label><input id="facebookUrl" name="facebookUrl" inputmode="url" value="' + esc(s.facebookUrl || '') + '">' +
        '<p class="row"><button class="btn">Save settings</button><a class="btn ghost" href="/admin">Back</a></p></form>', msg, isErr);
}

async function adminRoute(req, res, ctx, url, parts) {
    const method = req.method;
    const secure = (req.headers['x-forwarded-proto'] || '').startsWith('https');
    if (!ADMIN_PASSWORD) return send(res, 200, adminLayout(ctx, '<p>The admin area is switched off. Set the ADMIN_PASSWORD setting on the server to turn it on.</p>'));
    const session = sessionOk(req);
    if (parts[1] === 'login' && method === 'POST') {
        const ip = clientIp(req); const a = attempts.get(ip) || { n: 0, until: 0 };
        if (a.until > Date.now()) return send(res, 429, adminLayout(ctx, '<p>Too many attempts. Try again in 15 minutes.</p>', '', true));
        const f = new URLSearchParams(await readBody(req, 10000));
        const ok = crypto.timingSafeEqual(sha(f.get('password') || ''), sha(ADMIN_PASSWORD));
        if (!ok) { a.n += 1; if (a.n >= 5) { a.until = Date.now() + 15 * 60000; a.n = 0; } attempts.set(ip, a); return send(res, 401, loginPage(ctx, 'Wrong password.')); }
        attempts.delete(ip);
        const ts = String(Date.now());
        return redirect(res, '/admin', { 'Set-Cookie': 'sb_admin=' + ts + '.' + hmac('s' + ts) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800' + (secure ? '; Secure' : '') });
    }
    if (!session) return send(res, 200, loginPage(ctx, ''));
    if (method === 'POST') {
        const raw = await readBody(req, 1500000);
        const f = new URLSearchParams(raw);
        if (f.get('csrf') !== csrf(session)) return send(res, 403, adminLayout(ctx, '<p>Session check failed. Reload the page and try again.</p>', '', true));
        if (parts[1] === 'logout') return redirect(res, '/admin', { 'Set-Cookie': 'sb_admin=; Path=/; Max-Age=0' });
        if (parts[1] === 'delete') {
            const it = (await store.list()).find((x) => x.id === f.get('id'));
            if (it) { await store.del(it.id); if (it.coverImage) await store.delImage(it.coverImage); }
            return redirect(res, '/admin?msg=Deleted');
        }
        if (parts[1] === 'settings') {
            const s = { contactEmail: clip(f.get('contactEmail'), 120), whatsappNumber: clip(f.get('whatsappNumber'), 20).replace(/\D/g, ''), whatsappChannel: clip(f.get('whatsappChannel'), 300), facebookUrl: clip(f.get('facebookUrl'), 300) };
            const bad = (s.contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.contactEmail)) ? 'That email does not look right.' :
                (s.whatsappNumber && !/^\d{8,15}$/.test(s.whatsappNumber)) ? 'The WhatsApp number must be 8 to 15 digits with the country code.' :
                (s.whatsappChannel && !(httpsUrl(s.whatsappChannel) && /^(www\.)?whatsapp\.com$/.test(new URL(s.whatsappChannel).hostname) && new URL(s.whatsappChannel).pathname.startsWith('/channel/'))) ? 'The WhatsApp channel link must look like https://whatsapp.com/channel/...' :
                (s.facebookUrl && !(httpsUrl(s.facebookUrl) && /(^|\.)(facebook\.com|fb\.com|fb\.me)$/.test(new URL(s.facebookUrl).hostname))) ? 'The Facebook link must be a facebook.com address.' : '';
            if (bad) return send(res, 400, adminSettings(ctx, session, s, bad, true));
            await store.setSettings(s);
            return redirect(res, '/admin?msg=Settings saved');
        }
        if (parts[1] === 'save') return saveItem(res, ctx, session, f);
        return send(res, 404, adminLayout(ctx, '<p>Not found.</p>'));
    }
    if (parts[1] === 'new') return send(res, 200, adminForm(ctx, session, null));
    if (parts[1] === 'edit') {
        const it = (await store.list()).find((x) => x.id === parts[2]);
        return it ? send(res, 200, adminForm(ctx, session, it)) : send(res, 404, adminLayout(ctx, '<p>Not found.</p>'));
    }
    if (parts[1] === 'settings') return send(res, 200, adminSettings(ctx, session, await store.settings()));
    return send(res, 200, adminHome(ctx, session, await store.list(), url.searchParams.get('msg') || ''));
}

function loginPage(ctx, err) {
    return adminLayout(ctx, '<form method="post" action="/admin/login"><label for="password">Admin password</label><input id="password" name="password" type="password" autocomplete="current-password" required><p class="row"><button class="btn">Sign in</button></p></form>', err, Boolean(err));
}

async function saveItem(res, ctx, session, f) {
    const all = await store.list();
    const id = clip(f.get('id'), 60);
    const old = id ? all.find((x) => x.id === id) : null;
    const type = TYPES[f.get('type')] ? f.get('type') : 'lesson';
    const title = clip(f.get('title'), 120);
    const draft = Object.assign({}, old || {}, { type, title, summary: clip(f.get('summary'), 300), category: clip(f.get('category'), 40), body: String(f.get('body') || '').slice(0, 60000), coverUrl: clip(f.get('coverUrl'), 300), videoUrl: clip(f.get('videoUrl'), 300), fileUrl: clip(f.get('fileUrl'), 300), published: f.get('published') === '1' });
    const fail = (m) => send(res, 400, adminForm(ctx, session, draft, m, true));
    if (!title) return fail('Please enter a title.');
    for (const [k, label] of [['coverUrl', 'cover image'], ['videoUrl', 'video'], ['fileUrl', 'download']]) if (draft[k] && !httpsUrl(draft[k])) return fail('The ' + label + ' link must start with https://');
    let slug = slugify(clip(f.get('slug'), 80) || title);
    const base = slug; let n = 2;
    while (all.some((x) => x.type === type && x.slug === slug && x.id !== id)) slug = base + '-' + n++;
    draft.slug = slug;
    const data = f.get('coverData');
    if (data) {
        const buf = Buffer.from(data, 'base64');
        if (buf.length === 0 || buf.length > 900000 || !(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) return fail('That image could not be used. Try another one.');
        const imgId = crypto.randomBytes(8).toString('hex');
        await store.putImage(imgId, buf);
        if (old && old.coverImage) await store.delImage(old.coverImage);
        draft.coverImage = imgId;
    } else if (f.get('removeCover') === '1' && old && old.coverImage) {
        await store.delImage(old.coverImage); draft.coverImage = '';
    }
    const now = Date.now();
    draft.id = old ? old.id : crypto.randomBytes(8).toString('hex');
    draft.createdAt = old ? old.createdAt : now;
    draft.updatedAt = now;
    await store.put(draft);
    return redirect(res, '/admin?msg=Saved');
}

// ---------- server ----------
function send(res, status, body, type, headers) {
    res.writeHead(status, Object.assign({ 'Content-Type': type || 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN', 'Cache-Control': res.getHeader('Cache-Control') || (type || status !== 200 ? 'no-cache' : 'public, max-age=60') }, headers || {}));
    res.end(body);
}
function redirect(res, to, headers) { res.writeHead(302, Object.assign({ Location: to, 'Cache-Control': 'no-store' }, headers || {})); res.end(); }
const baseOf = (req) => BASE_URL || ((req.headers['x-forwarded-proto'] || 'http').split(',')[0] + '://' + req.headers.host);

async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean);
    const ctx = { base: baseOf(req) };
    if (url.pathname === '/healthz') return send(res, 200, 'ok', 'text/plain');
    if (parts[0] === 'admin') { res.setHeader('Cache-Control', 'no-store'); return adminRoute(req, res, ctx, url, parts); }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain');
    if (url.pathname === '/robots.txt') return send(res, 200, 'User-agent: *\nAllow: /\nDisallow: /admin\nSitemap: ' + ctx.base + '/sitemap.xml\n', 'text/plain; charset=utf-8');
    if (url.pathname === '/ads.txt') return ADSENSE_CLIENT ? send(res, 200, 'google.com, ' + ADSENSE_CLIENT.replace(/^ca-/, '') + ', DIRECT, f08c47fec0942fa0\n', 'text/plain; charset=utf-8') : send(res, 404, 'Not found', 'text/plain');
    if (url.pathname === '/sitemap.xml') return send(res, 200, await sitemap(ctx), 'application/xml; charset=utf-8');
    if (url.pathname === '/feed.xml') return send(res, 200, await feed(ctx), 'application/rss+xml; charset=utf-8');
    if (url.pathname === '/img/site.jpg' || url.pathname === '/favicon.png') {
        const f = path.join(__dirname, url.pathname === '/favicon.png' ? 'icon.png' : 'og-image.jpg');
        return fs.existsSync(f) ? send(res, 200, fs.readFileSync(f), url.pathname === '/favicon.png' ? 'image/png' : 'image/jpeg', { 'Cache-Control': 'public, max-age=86400' }) : send(res, 404, 'Not found', 'text/plain');
    }
    if (parts[0] === 'img' && parts[1]) {
        const id = parts[1].replace(/\.jpg$/, '').replace(/[^a-f0-9]/g, '');
        const buf = id ? await store.getImage(id) : null;
        return buf ? send(res, 200, buf, 'image/jpeg', { 'Cache-Control': 'public, max-age=86400' }) : send(res, 404, 'Not found', 'text/plain');
    }
    let html = null;
    if (parts.length === 0) html = await pageHome(ctx);
    else if (parts.length === 1 && TYPE_BY_PATH[parts[0]]) html = await pageList(ctx, TYPE_BY_PATH[parts[0]], url.searchParams);
    else if (parts.length === 2 && TYPE_BY_PATH[parts[0]]) html = await pageItem(ctx, TYPE_BY_PATH[parts[0]], parts[1]);
    else if (parts.length === 1) html = await pageStatic(ctx, parts[0]);
    if (html) return send(res, 200, html);
    return send(res, 404, layout(ctx, { title: 'Page not found', noindex: true, body: '<h1>Page not found</h1><p class="lead">That page does not exist. <a href="/">Go to the home page</a>.</p>' }));
}

store.init().then(() => {
    http.createServer((req, res) => {
        handle(req, res).catch((e) => {
            console.error(e);
            if (!res.headersSent) send(res, 500, '<h1>Something went wrong</h1><p>Please try again.</p>');
        });
    }).listen(PORT, () => console.log('SkillBoost NG listening on ' + PORT + ' (' + store.kind + ' storage)'));
}).catch((e) => { console.error('Storage failed to start', e); process.exit(1); });
