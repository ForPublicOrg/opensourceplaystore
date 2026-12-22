#!/usr/bin/env node
/*
 * Open Source Play Store: static site generator.
 * Zero dependencies: reads data/, writes dist/. Run: node build.js
 *
 * Every page is fully pre-rendered (works with JavaScript disabled).
 * CSS is inlined so first paint costs exactly one request.
 * GitHub data (stars, APK links) comes from data/live.json, produced by
 * scripts/sync.js, so the browser never needs the GitHub API to browse.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { rawImageUrl } = require('./scripts/lib/image-url');
const { sprite, icon: ic } = require('./scripts/lib/icons');
const { weeklyGain } = require('./scripts/lib/stars');
const { forgeOf } = require('./scripts/lib/forges');
const { drawIcon, APP_ICONS } = require('./scripts/lib/app-icon');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');

/* Script URLs carry a content hash (?v=abc123) so a browser's long-lived
   /js/* cache can never pair an old script with newer HTML: the URL
   changes whenever the file does. */
const assetHashes = new Map();
function versioned(urlPath) {
  if (!assetHashes.has(urlPath)) {
    const file = fs.readFileSync(path.join(ROOT, 'public', ...urlPath.split('/').filter(Boolean)));
    assetHashes.set(urlPath, crypto.createHash('sha256').update(file).digest('hex').slice(0, 8));
  }
  return `${urlPath}?v=${assetHashes.get(urlPath)}`;
}

/* ---------------- data ---------------- */

const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'site.config.json'), 'utf8'));
const categories = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'categories.json'), 'utf8'));
/* The display face is preloaded from the page head and referenced from the
   inlined CSS; both use the same content-hashed URL. */
const FONT_URL = versioned('/fonts/bricolage-grotesque.woff2');
const CSS = fs.readFileSync(path.join(ROOT, 'public', 'css', 'site.css'), 'utf8').replaceAll('__FONT_URL__', FONT_URL);

const registryReady = !config.registryRepo.includes('YOUR_GITHUB_USERNAME');
const registryUrl = `https://github.com/${config.registryRepo}`;

let live = { fetchedAt: null, apps: {} };
try {
  live = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'live.json'), 'utf8'));
} catch {
  console.log('note: no data/live.json, building with fallback links (run scripts/sync.js for live data)');
}

/* Daily star counts, from scripts/sync.js: how Trending knows what an app
   gained this week. With no history there is no Trending strip, and the
   Trending sort falls back to stars. */
let starHistory = { days: {} };
try {
  starHistory = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'star-history.json'), 'utf8'));
} catch {
  console.log('note: no data/star-history.json, building without Trending (scripts/sync.js starts it)');
}

/* Download counts, from scripts/downloads.js. With no snapshot every count is
   0: the "Most downloaded" sort falls back to stars and the home page leaves
   the total out until there is one. */
let downloads = { total: 0, apps: {} };
try {
  downloads = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'downloads.json'), 'utf8'));
} catch {
  console.log('note: no data/downloads.json, building without download counts (run scripts/downloads.js)');
}
/* /js/app.js counts Download taps only when the button names a database. */
const counterOn = Boolean(config.firestoreProject);

const allApps = fs.readdirSync(path.join(ROOT, 'data', 'apps'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'apps', f), 'utf8')));

/* A repo whose owner deleted it (or went private) is flagged `missing` by
   scripts/sync.js. Every link on its page would be a 404 and its download
   button would go nowhere, so it is dropped from the build rather than
   shipped broken. The manifest stays in data/apps so the listing comes
   back by itself if the repo returns. */
const missingRepo = allApps.filter((a) => live.apps[a.id] && live.apps[a.id].missing);
const apps = allApps.filter((a) => !(live.apps[a.id] && live.apps[a.id].missing));
if (missingRepo.length) {
  console.log(`note: skipped ${missingRepo.length} listing(s) whose repo no longer exists: ${missingRepo.map((a) => a.id).join(', ')}`);
}

const catById = Object.fromEntries(categories.map((c) => [c.id, c]));
const liveOf = (app) => live.apps[app.id] || {};
const downloadsOf = (app) => downloads.apps[app.id] || 0;

/* Fail fast, loudly and clearly, on data that would corrupt the build:
   ids become file paths, categories are dereferenced everywhere, and URL
   fields land in href attributes, so the generator defends itself even if
   scripts/validate.js never ran (a javascript: URI must never reach a href). */
const SAFE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SAFE_URL = /^https:\/\//;
const REPO_URL = /^https:\/\/(github\.com|gitlab\.com|codeberg\.org|bitbucket\.org)\/[^/\s]+\/[^/\s]+$/;
const seenIds = new Set();
for (const app of apps) {
  if (!SAFE_ID.test(app.id)) {
    throw new Error(`data/apps: app id "${app.id}" is not a safe slug (lowercase letters, numbers, dashes)`);
  }
  if (seenIds.has(app.id)) {
    throw new Error(`data/apps: duplicate app id "${app.id}": two manifests would overwrite each other's page`);
  }
  seenIds.add(app.id);
  if (!catById[app.category]) {
    throw new Error(`data/apps/${app.id}.json: unknown category "${app.category}"; must be one of: ${categories.map((c) => c.id).join(', ')}`);
  }
  if (!REPO_URL.test(app.repo)) {
    throw new Error(`data/apps/${app.id}.json: repo must be an https URL on github.com, gitlab.com, codeberg.org or bitbucket.org`);
  }
  for (const field of ['website', 'download', 'icon']) {
    if (app[field] !== undefined && !SAFE_URL.test(app[field])) {
      throw new Error(`data/apps/${app.id}.json: ${field} must be an https:// URL`);
    }
  }
  for (const s of app.screenshots || []) {
    if (!SAFE_URL.test(s)) throw new Error(`data/apps/${app.id}.json: screenshots entries must be https:// URLs`);
  }
}
for (const cat of categories) {
  if (!SAFE_ID.test(cat.id)) throw new Error(`data/categories.json: unsafe category id "${cat.id}"`);
}

/* ---------------- helpers ---------------- */

const esc = (s) => String(s)
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');

function githubSlug(repoUrl) {
  const m = repoUrl.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

function ownerOf(app) {
  const l = liveOf(app);
  if (l.owner) return l.owner;
  const m = app.repo.match(/^https:\/\/[^/]+\/([^/]+)\//);
  return m ? m[1] : '';
}

function iconUrl(app, size) {
  if (app.icon) return rawImageUrl(app.icon);
  const l = liveOf(app);
  if (l.icon) return rawImageUrl(l.icon);
  const gh = githubSlug(app.repo);
  if (gh) return `https://github.com/${gh.split('/')[0]}.png?size=${size}`;
  // GitLab, Codeberg and Bitbucket have no avatar-by-name URL, so sync.js records the repo's.
  if (l.avatar) return l.avatar;
  return '/favicon.svg';
}

function screenshotsOf(app) {
  const shots = app.screenshots && app.screenshots.length
    ? app.screenshots
    : liveOf(app).screenshots || [];
  return shots.map(rawImageUrl);
}

function fmtStars(n) {
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k';
  return String(n);
}

/* App totals are shown as ever-growing "350+" style counts, never exact
   numbers that go stale the moment a listing merges. Tiny collections
   (<10) stay exact, since "5+" would just look odd. */
function fmtCount(n) {
  if (n < 10) return String(n);
  const base = n < 100 ? Math.floor(n / 10) * 10 : Math.floor(n / 50) * 50;
  return `${base.toLocaleString('en-US')}+`;
}

function fmtSize(bytes) {
  return (bytes / (1024 * 1024)).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1) + ' MB';
}

function timeAgo(iso) {
  if (!iso) return null;
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return 'just now';
  const m = s / 60;
  if (m < 90) return `${Math.round(m)} minutes ago`;
  const h = m / 60;
  if (h < 36) return `${Math.round(h)} hours ago`;
  const d = h / 24;
  if (d < 45) return `${Math.round(d)} days ago`;
  const mo = d / 30.4;
  if (mo < 18) return `${Math.round(mo)} months ago`;
  return `${Math.round(d / 365)} years ago`;
}

/* "Last active" = the most recent sign of life, whichever it is. A repo can
   push code for years after its last tagged release (and, rarely, publish a
   release without a push showing), so taking releaseDate first would rank a
   still-active project by a date from several years ago. */
const lastActiveOf = (app) => {
  const l = liveOf(app);
  const dates = [l.releaseDate, l.pushedAt].filter(Boolean);
  return dates.length ? dates.sort().at(-1) : null;
};

/* GitHub stars gained over the past week, { gain, before }, or null while
   an app has too little history (see scripts/lib/stars.js). */
const weeklyCache = new Map();
function weeklyOf(app) {
  if (!weeklyCache.has(app.id)) {
    const l = liveOf(app);
    weeklyCache.set(app.id, weeklyGain(starHistory, app.id, l.stars, l.syncedAt));
  }
  return weeklyCache.get(app.id);
}

/* "Trending": new GitHub stars this week, weighed against how many the app
   already had. Raw gains crown the same giants every week, since a 100k-star
   repo picks up hundreds a week just by being famous, so the gain is divided
   by the square root of the app's size: a 3k-star app adding 375 outranks a
   125k one adding 560, while a 40-star app adding 15 still counts for little.
   The giants still make the list in a week they really take off. */
const TREND_MIN_GAIN = 10;
function trendScore(app) {
  const w = weeklyOf(app);
  return w ? w.gain / Math.sqrt(w.before + 500) : null;
}

/* "In testing": the maker says so in the manifest (status: "testing"), or the
   latest release is a GitHub prerelease / carries a prerelease-style tag. */
const PRERELEASE_RE = /(^|[^a-z])(alpha|beta|rc|pre|preview|dev|nightly|unstable|canary|snapshot|experimental)([^a-z]|$)/i;
function isTesting(app) {
  if (app.status === 'testing') return true;
  const l = liveOf(app);
  return l.prerelease === true || PRERELEASE_RE.test(l.releaseTag || '');
}

/* Virtual collection, browsable like a category at /testing/. */
const TESTING_CAT = {
  id: 'testing',
  name: 'In testing',
  icon: 'flask',
  blurb: 'Early versions (help by trying them)',
  hue: 55,
};

/* Catalog sort orders. Every order is pre-rendered as static pages, so
   sorting never needs JavaScript. ISO date strings compare lexicographically. */
const CMP = {
  top: (a, b) => (liveOf(b).stars ?? -1) - (liveOf(a).stars ?? -1) || a.name.localeCompare(b.name),
  trending: (a, b) => (trendScore(b) ?? -1e9) - (trendScore(a) ?? -1e9) || CMP.top(a, b),
  downloads: (a, b) => downloadsOf(b) - downloadsOf(a) || CMP.top(a, b),
  new: (a, b) => String(b.added || '').localeCompare(String(a.added || '')) || CMP.top(a, b),
  fresh: (a, b) => String(liveOf(b).createdAt || '').localeCompare(String(liveOf(a).createdAt || '')) || CMP.top(a, b),
  updated: (a, b) => String(lastActiveOf(b) || '').localeCompare(String(lastActiveOf(a) || '')) || CMP.top(a, b),
  maker: (a, b) => ownerOf(a).localeCompare(ownerOf(b), 'en', { sensitivity: 'base' }) || a.name.localeCompare(b.name),
  az: (a, b) => a.name.localeCompare(b.name),
};

/* `note` explains the order in plain words. Two of these tabs are about
   "new" in different senses, and the label alone can't carry that. */
const SORTS = [
  { id: 'top', label: 'Top', note: 'Most GitHub stars first' },
  { id: 'trending', label: 'Trending', note: 'Gaining GitHub stars fastest this week, for their size' },
  { id: 'downloads', label: 'Most downloaded', note: 'Downloaded most from this site first' },
  { id: 'new', label: 'Just added', note: 'Newest listings on this site first' },
  { id: 'fresh', label: 'New projects', note: 'Youngest projects first, recently started' },
  { id: 'updated', label: 'Updated', note: 'Worked on most recently first' },
  { id: 'maker', label: 'Maker', note: 'Grouped by who makes them, A–Z' },
  { id: 'az', label: 'A–Z', note: 'By name, A to Z' },
];

const PER_PAGE = 24;

/* /apps/ · /apps/updated/2/ · /category/games/az/3/ · /testing/ */
function catalogUrl(catId, sortId, pageNum = 1) {
  const base = !catId ? '/apps/'
    : catId === TESTING_CAT.id ? '/testing/'
      : `/category/${catId}/`;
  return base + (sortId !== 'top' ? `${sortId}/` : '') + (pageNum > 1 ? `${pageNum}/` : '');
}

const sortedApps = [...apps].sort(CMP.top);

/* ---------------- page shell ---------------- */

/* The browser bar (and, in the installed app, the phone's status bar) takes
   the page colour from theme-color. The meta tags follow the system theme;
   the scripts below repaint them when the site's own toggle disagrees. */
const BAR_COLOR = { light: '#f5f4f0', dark: '#141413' };
const PAINT_BAR = `function(t){var m=document.querySelectorAll('meta[name="theme-color"]');for(var i=0;i<m.length;i++)m[i].content=t==='dark'?'${BAR_COLOR.dark}':'${BAR_COLOR.light}'}`;

const THEME_BOOT = `<script>(function(){var t;try{t=localStorage.getItem('osps-theme')}catch(e){}
if(t!=='dark'&&t!=='light')t=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';
document.documentElement.setAttribute('data-theme',t);(${PAINT_BAR})(t);
try{if(localStorage.getItem('osps-banner')==='off')document.documentElement.setAttribute('data-banner','off')}catch(e){}})();</script>`;

/* Every icon on the site, once per page, referenced by <use>. */
const SPRITE = sprite();

/* The mark: an outlined ("open") play triangle. Coloured by CSS so it
   follows the theme; the favicon is the same drawing with fixed colours. */
const LOGO_MARK = '<svg class="logo-mark" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="16"/><path d="M25 18.5v27L47.5 32z"/></svg>';

/* Site-wide alert banner (keepandroidopen.org). Dismiss persists in localStorage;
   THEME_BOOT applies it before first paint so there is no flash. */
const BANNER = `<div class="site-banner" id="site-banner">
  <p>${ic('alert')}<span>Google is changing how Android installs apps, and stores like this one are at risk. <a href="https://keepandroidopen.org/" rel="noopener">keepandroidopen.org</a></span></p>
  <button class="banner-close" id="banner-close" type="button" aria-label="Hide this message">${ic('x')}</button>
</div>`;

const BANNER_JS = `<script>(function(){var b=document.getElementById('banner-close');if(!b)return;
b.addEventListener('click',function(){document.documentElement.setAttribute('data-banner','off');
try{localStorage.setItem('osps-banner','off')}catch(e){}
var n=document.querySelector('.site-header .logo');if(n)n.focus();});})();</script>`;

/* The button holds both a sun and a moon; CSS shows the one for the theme
   you would switch to, so the script only has to keep the label honest. */
const THEME_TOGGLE = `<script>(function(){var b=document.getElementById('theme-toggle');if(!b)return;
function cur(){return document.documentElement.getAttribute('data-theme')==='dark'?'dark':'light'}
function draw(){b.setAttribute('aria-label',cur()==='dark'?'Switch to light colors':'Switch to dark colors')}
b.addEventListener('click',function(){var n=cur()==='dark'?'light':'dark';document.documentElement.setAttribute('data-theme',n);(${PAINT_BAR})(n);
try{localStorage.setItem('osps-theme',n)}catch(e){}draw()});draw()})();</script>`;

/* The offer to install the site as an app, on phones. /js/install.js shows
   it only when the browser can install in one tap; the picture is the icon
   it will have on the home screen. */
const INSTALL_CARD = `<aside class="install-card" id="install-card" aria-label="Get the app" hidden>
  <img src="/favicon.svg" alt="" width="48" height="48" loading="lazy">
  <div>
    <p class="install-title">Get this store as an app</p>
    <p class="install-text">Open it from your home screen, like your other apps.</p>
  </div>
  <div class="install-actions">
    <button class="btn btn-primary" id="install-yes" type="button">Install</button>
    <button class="btn btn-secondary" id="install-no" type="button">Not now</button>
  </div>
</aside>`;

/* Vercel Web Analytics. Served first-party from our own origin, cookieless,
   and no-op unless Analytics is enabled for the project in Vercel. Not run
   through versioned(): the path is provided by the platform, not public/. */
const ANALYTICS = '<script defer src="/_vercel/insights/script.js"></script>';

/* Google AdSense: one quiet unit per app page, well below the Download button
   (ads there tend to imitate one), and nowhere else. The meta tag on every
   page only proves to Google who owns the site; it loads nothing.
   The unit needs its id from AdSense (adsenseSlot in site.config.json); until
   that is set no space is held for it. If the script is blocked, `no-ads`
   folds the space away. */
const adsOn = Boolean(config.adsenseClient);
const ADS_META = adsOn ? `<meta name="google-adsense-account" content="${esc(config.adsenseClient)}">\n` : '';
const ADS_SCRIPT = adsOn
  ? `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${esc(config.adsenseClient)}" crossorigin="anonymous" onerror="document.documentElement.classList.add('no-ads')"></script>`
  : '';
const AD_UNIT = adsOn && config.adsenseSlot
  ? `<aside class="ad-slot" aria-label="Advertisement">
  <p>Advertisement</p>
  <ins class="adsbygoogle" data-ad-client="${esc(config.adsenseClient)}" data-ad-slot="${esc(config.adsenseSlot)}"></ins>
  <script>(window.adsbygoogle=window.adsbygoogle||[]).push({});</script>
</aside>`
  : '';

/* `key` is matched exactly against the page's `active` id, never derived
   from the href, so no substring surprises. The mobile Search tab shares the
   catalog's key on purpose: it opens /apps/, so it lights up there. */
const NAV_ITEMS = [
  { href: '/', icon: 'home', label: 'Home', key: 'home' },
  { href: '/apps/?focus=search', icon: 'search', label: 'Search', key: 'apps', tabOnly: true },
  { href: '/apps/', icon: 'apps', label: 'All apps', key: 'apps', navOnly: true },
  { href: '/publish/', icon: 'upload', label: 'Publish', key: 'publish' },
  { href: '/help/', icon: 'help', label: 'Help', key: 'help' },
];

/* Compact search in the header for pages that have no search box of their own.
   /js/search.js fills the listbox as you type; Enter without a highlighted row
   falls back to the plain GET to /apps/?q=…, which applies the query there. */
const NAV_SEARCH = `<form class="nav-search" action="/apps/" role="search">
        ${ic('search')}
        <input type="search" name="q" placeholder="Search apps" aria-label="Search apps" autocomplete="off"
               role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="nav-search-results">
        <kbd aria-hidden="true">/</kbd>
        <div class="nav-results" id="nav-search-results" role="listbox" aria-label="Search results" hidden></div>
      </form>`;

function page({ title, description, urlPath, active, content, scripts = [], bodyAttrs = '', navSearch = true, head = '', image = '', analytics = false, mainClass = '', installCard = true }) {
  const fullTitle = urlPath === '/' ? `${config.siteName} · ${config.tagline}` : `${title} · ${config.siteName}`;
  const canonical = config.baseUrl + urlPath;
  const current = (item) => (active && item.key === active ? ' aria-current="page"' : '');
  /* The header search needs the same script the hero box uses. Pages that
     already ship it (home, /apps/) render their own box instead. Every page
     ends with the one that makes the site installable. */
  const pageScripts = (navSearch && scripts.indexOf('/js/search.js') === -1
    ? ['/js/search.js'].concat(scripts)
    : scripts).concat('/js/install.js');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(canonical)}">
${ADS_META}<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<link rel="manifest" href="/site.webmanifest">
<link rel="preload" href="${FONT_URL}" as="font" type="font/woff2" crossorigin>
<meta name="theme-color" content="${BAR_COLOR.light}" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="${BAR_COLOR.dark}" media="(prefers-color-scheme: dark)">
<meta property="og:title" content="${esc(fullTitle)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:type" content="website">
${image ? `<meta property="og:image" content="${esc(image)}">\n` : ''}${head ? head + '\n' : ''}${THEME_BOOT}
<noscript><style>.search-box,.nav-search,.ad-slot{display:none}</style></noscript>
<style>${CSS}</style>
</head>
<body${bodyAttrs}>
${SPRITE}
${BANNER}
<header class="site-header">
  <div class="wrap">
    <a class="logo" href="/">${LOGO_MARK}<span>Open Source Play Store</span></a>
    <nav class="top-nav" aria-label="Main">
      ${navSearch ? NAV_SEARCH : ''}
      ${NAV_ITEMS.filter((n) => !n.tabOnly).map((n) =>
        `<a class="nav-link" href="${n.href}"${current(n)}>${n.label}</a>`
      ).join('\n      ')}
      <button class="install-btn" type="button" data-install hidden>${ic('install')}Install app</button>
      <button class="icon-btn theme-btn" id="theme-toggle" type="button" aria-label="Switch colors">${ic('moon', { cls: 'i-moon' })}${ic('sun', { cls: 'i-sun' })}</button>
    </nav>
  </div>
</header>
<main class="wrap${mainClass ? ' ' + mainClass : ''}" id="main">
${content}
</main>
<footer class="site-footer">
  <div class="wrap">
    <p class="footmark">© ${new Date().getFullYear()} ${esc(config.siteName)}${registryReady ? `&nbsp;·&nbsp;<a href="${esc(registryUrl)}" rel="noopener">Open source</a>` : ''}&nbsp;·&nbsp;<a class="athena-mark" href="https://tryathena.dev" rel="noopener"><img src="/athena.svg" alt="" width="18" height="18"> Built using Athena</a></p>
    <nav class="footer-links" aria-label="Footer">
      <a href="/apps/">All apps</a>
      <a href="/about/">How this site works</a>
      <a href="/help/">Help</a>
      <a href="/privacy/">Privacy</a>
      <a href="/publish/">Publish an app</a>
      <a class="browser-only" href="/help/#app">Get the app</a>
    </nav>
    <p class="footer-note">We don’t host apps; downloads come from each app’s own page.</p>
  </div>
</footer>
<nav class="tab-bar" aria-label="Quick tabs">
  ${NAV_ITEMS.filter((n) => !n.navOnly).map((n) =>
    `<a href="${n.href}"${current(n)}><span class="tab-ic">${ic(n.icon)}</span>${n.label}</a>`
  ).join('\n  ')}
</nav>
${installCard ? INSTALL_CARD + '\n' : ''}<div class="toast" id="toast" role="status" aria-live="polite"></div>
${THEME_TOGGLE}
${BANNER_JS}
${pageScripts.map((s) => `<script src="${versioned(s)}" defer></script>`).join('\n')}${analytics ? '\n' + ANALYTICS : ''}
</body>
</html>
`;
}

/* ---------------- components ---------------- */

/* GitHub stars on a card, or "New" for an app that has none yet. */
function starsHtml(app) {
  const l = liveOf(app);
  if (typeof l.stars === 'number') {
    return `<span class="stars">${ic('star-solid')}<span>${fmtStars(l.stars)}</span></span>`;
  }
  return '<span class="badge badge-new">New</span>';
}

/* The same fact as a tag in an app page's header. /js/app.js refreshes the
   count in place, so the number lives in its own span. */
function starsTag(app) {
  const l = liveOf(app);
  if (typeof l.stars === 'number') {
    return `<span class="tag" id="stars-pill">${ic('star-solid', { cls: 'star' })}<span id="stars-count">${fmtStars(l.stars)}</span>&nbsp;${forgeOf(app.repo).label} stars</span>`;
  }
  return `<span class="tag" id="stars-pill">${ic('star', { cls: 'star' })}New here</span>`;
}

/* Downloads from this site, beside the stars. The baked-in count is up to a
   few hours old, so /js/app.js fetches the live one and ticks it up on a tap.
   Hidden until the first download ("0 downloads" on a fresh listing says
   nothing kind) and revealed by the script the moment there is one. */
function downloadsTag(app) {
  if (!counterOn) return '';
  const n = downloadsOf(app);
  return `<span class="tag" id="dl-pill" title="Downloads from this site"${n > 0 ? '' : ' hidden'}>${ic('download')}<span id="dl-count">${n.toLocaleString('en-US')}</span></span>`;
}

/* `maker: true` swaps the category tag for the maker's name; without it the
   maker sort just looks like a shuffled list. `downloads: true` likewise puts
   the download count first, in the category's place; the stars stay, since
   they order the many apps nobody has downloaded yet. `trending: true` does
   the same with the stars gained this week, for apps that gained any. */
function appCard(app, opts = {}) {
  const cat = catById[app.category];
  const testing = isTesting(app) ? `<span class="badge badge-warn">${ic('flask')}Testing</span>` : '';
  const gained = opts.trending && weeklyOf(app) && weeklyOf(app).gain > 0 ? weeklyOf(app).gain : 0;
  const tag = opts.maker
    ? `<span class="cat-tag">${ic('user')}${esc(ownerOf(app))}</span>`
    : opts.downloads || gained ? ''
      : `<span class="cat-tag">${ic(cat.icon)}${esc(cat.name)}</span>`;
  const dl = opts.downloads
    ? `<span class="stars dl-count" title="Downloads from this site">${ic('download')}<span>${fmtStars(downloadsOf(app))}</span></span>`
    : gained
      ? `<span class="stars gain" title="New GitHub stars this week">${ic('trending-up')}<span>+${fmtStars(gained)}</span></span>` : '';
  return `<a class="card" style="--cat:${cat.hue}" href="/app/${app.id}/">
  <img class="card-icon" src="${esc(iconUrl(app, 128))}" alt="" width="56" height="56" loading="lazy" decoding="async">
  <span class="card-name">${esc(app.name)}</span>
  <span class="card-tagline">${esc(app.tagline)}</span>
  <span class="card-meta">${dl}${starsHtml(app)}${testing}${tag}</span>
</a>`;
}

/* Section heading, a one-line explanation under it, and an optional
   "See all" link on the right. */
function sectionHead(title, seeAllHref, seeAllLabel, sub) {
  const link = seeAllHref
    ? `<a class="see-all" href="${seeAllHref}">${esc(seeAllLabel || 'See all')}${ic('arrow-right')}</a>` : '';
  return `<div class="section-head">
  <div><h2>${esc(title)}</h2>${sub ? `<p>${esc(sub)}</p>` : ''}</div>
  ${link}
</div>`;
}

/* Horizontal strip of compact cards, hidden while searching. */
function cardStrip(title, appsList, seeAllHref, sub, cardOpts) {
  if (!appsList.length) return '';
  return `<section data-hide-on-search>
  ${sectionHead(title, seeAllHref, 'See all', sub)}
  <div class="card-strip">
${appsList.map((a) => appCard(a, cardOpts)).join('\n')}
  </div>
</section>`;
}

/* One tab per sort order: plain links to pre-rendered pages. */
function sortTabs(catId, activeId) {
  return `<nav class="sort-tabs" aria-label="Sort order">
  ${SORTS.map((s) =>
    `<a class="sort-tab" href="${catalogUrl(catId, s.id)}"${s.id === activeId ? ' aria-current="true"' : ''}>${s.label}</a>`
  ).join('\n  ')}
</nav>`;
}

/* Numbered pagination: 1 2 … n-1 n n+1 … last, plus Previous/Next. */
function paginationNav(catId, sortId, cur, total) {
  if (total <= 1) return '';
  const url = (p) => catalogUrl(catId, sortId, p);
  const wanted = new Set([1, 2, cur - 1, cur, cur + 1, total - 1, total]);
  const parts = [];
  let prev = 0;
  for (let n = 1; n <= total; n++) {
    if (!wanted.has(n)) continue;
    if (n - prev > 1) parts.push('<span class="page-gap" aria-hidden="true">…</span>');
    parts.push(`<a class="page-link" href="${url(n)}"${n === cur ? ' aria-current="page"' : ''} aria-label="Page ${n}">${n}</a>`);
    prev = n;
  }
  return `<nav class="pagination" aria-label="More pages">
  ${cur > 1 ? `<a class="page-link page-step" rel="prev" href="${url(cur - 1)}">${ic('chevron-left')}Previous</a>` : ''}
  ${parts.join('\n  ')}
  ${cur < total ? `<a class="page-link page-step" rel="next" href="${url(cur + 1)}">Next${ic('chevron-right')}</a>` : ''}
</nav>`;
}

/* Search UI (hero variant) + the containers client-side results render into. */
function searchBox() {
  return `<div class="search-box" role="search" aria-label="Search apps">
    ${ic('search')}
    <input id="search-input" type="search" placeholder="Search apps" aria-label="Search for an app" autocomplete="off">
    <kbd aria-hidden="true">/</kbd>
    <button class="search-clear" type="button" aria-label="Clear search">${ic('x')}</button>
  </div>
  <p class="meta-line result-count" id="result-count" aria-live="polite"></p>`;
}

function searchResults() {
  return `<div class="grid" id="search-results" hidden></div>
<div class="empty-state" id="search-empty" hidden>
  <div class="empty-icon">${ic('search-off')}</div>
  <h2>No apps match</h2>
  <p>Try another word, or maybe you know an app we’re missing?</p>
  <a class="btn btn-primary" href="/publish/">Add an app</a>
</div>`;
}

/* Loved apps that shipped something recently: stars damped by how long ago
   the last release (or push) happened. Orders Hidden gems. */
function activityScore(app) {
  const l = liveOf(app);
  if (typeof l.stars !== 'number') return -1;
  const lastActive = lastActiveOf(app);
  if (!lastActive) return -1;
  const days = Math.max(0, (Date.now() - new Date(lastActive).getTime()) / 86400000);
  return Math.log10(l.stars + 1) / Math.sqrt(days + 2);
}

/* Big card with a real screenshot, used in the "Popular" strip. */
function featureCard(app) {
  const cat = catById[app.category];
  const shot = screenshotsOf(app)[0];
  return `<a class="feature-card" style="--cat:${cat.hue}" href="/app/${app.id}/">
  <img class="feature-shot" src="${esc(shot)}" alt="" loading="lazy" decoding="async">
  <span class="feature-body">
    <img class="feature-icon" src="${esc(iconUrl(app, 128))}" alt="" width="44" height="44" loading="lazy" decoding="async">
    <span>
      <span class="card-name">${esc(app.name)}</span>
      <span class="card-tagline">${esc(app.tagline)}</span>
    </span>
    ${starsHtml(app)}
  </span>
</a>`;
}

function categoryChips(activeId) {
  const cur = (isActive) => (isActive ? ' active" aria-current="page' : '');
  const all = `<a class="chip${cur(!activeId)}" href="/apps/">${ic('apps')}All apps</a>`;
  const testing = `<a class="chip chip-cat${cur(activeId === TESTING_CAT.id)}" style="--cat:${TESTING_CAT.hue}" href="/testing/">${ic(TESTING_CAT.icon)}${esc(TESTING_CAT.name)}</a>`;
  return `<div class="chips">
  ${all}
  ${categories.map((c) =>
    `<a class="chip chip-cat${cur(activeId === c.id)}" style="--cat:${c.hue}" href="/category/${c.id}/">${ic(c.icon)}${esc(c.name)}</a>`
  ).join('\n  ')}
  ${testing}
</div>`;
}

function grid(appList, opts) {
  return `<div class="grid">
${appList.map((a) => appCard(a, opts)).join('\n')}
</div>`;
}

const syncedLine = live.fetchedAt
  ? `<p class="center meta-line">App info comes from GitHub, updated ${timeAgo(live.fetchedAt)}.</p>`
  : '';

/* ---------------- home ---------------- */

const addedPerDay = new Map();
for (const a of apps) if (a.added) addedPerDay.set(a.added, (addedPerDay.get(a.added) || 0) + 1);

/* The catalog's founding import: hundreds of listings share the one date the
   site launched, so calling them "just added" weeks later says nothing about
   any of them. Only the OLDEST date can be that import. A later batch, however
   big, really was added later and belongs in the strip. */
const SEEDED_ON = (() => {
  if (!addedPerDay.size) return new Set();
  const oldest = [...addedPerDay.keys()].sort()[0];
  return addedPerDay.get(oldest) > apps.length / 4 ? new Set([oldest]) : new Set();
})();

/* ...but only for a fortnight. The strip orders a day's listings by stars, so
   a batch of hundreds shows its most famous apps (RustDesk, Immich) as "just
   added" for the whole two months, crowding out the listings that really are
   new. A day that added this many at once is a batch, not a maker's PR. */
const BATCH_SIZE = 20;

function homePage() {
  const popular = sortedApps.filter((a) => screenshotsOf(a).length > 0).slice(0, 8);
  /* An archived app can still pick up stars, but nobody should be steered
     toward one that will never be updated again. */
  const trending = apps
    .filter((a) => weeklyOf(a) && weeklyOf(a).gain >= TREND_MIN_GAIN && !liveOf(a).archived)
    .sort(CMP.trending)
    .slice(0, 8);
  const trendIds = new Set(trending.map((a) => a.id));
  /* Hidden gems: solid but not famous (20–1500 stars), released in the last
     6 months, not already in Trending. Surfaces apps the star sort buries. */
  const HALF_YEAR = 183 * 86400000;
  const gems = [...apps]
    .filter((a) => {
      const stars = liveOf(a).stars;
      if (typeof stars !== 'number' || stars < 20 || stars >= 1500) return false;
      const act = lastActiveOf(a);
      return act && Date.now() - new Date(act).getTime() < HALF_YEAR && !trendIds.has(a.id);
    })
    .sort((a, b) => activityScore(b) - activityScore(a))
    .slice(0, 8);
  const shownIds = new Set([...trending, ...gems].map((a) => a.id));
  /* Just added: listings that went up on this site recently, however old the
     project behind them is. Every other strip ranks by the repo's own history,
     so a fresh listing of a long-running app had nowhere to appear. Empty
     strips render as nothing, so this disappears in a quiet month. */
  const TWO_MONTHS = 61 * 86400000;
  const TWO_WEEKS = 14 * 86400000;
  const justAdded = [...apps]
    .filter((a) => !shownIds.has(a.id) && a.added && !SEEDED_ON.has(a.added)
      && Date.now() - new Date(a.added).getTime()
        < (addedPerDay.get(a.added) >= BATCH_SIZE ? TWO_WEEKS : TWO_MONTHS))
    .sort(CMP.new)
    .slice(0, 8);
  justAdded.forEach((a) => shownIds.add(a.id));
  /* New projects: ones that only started in the last year and are already
     worth a look: the strip the "fresh" sort exists for. */
  const YEAR = 365 * 86400000;
  const QUARTER = 90 * 86400000;
  const brandNew = [...apps]
    .filter((a) => {
      const l = liveOf(a);
      if (shownIds.has(a.id) || !l.createdAt) return false;
      const age = Date.now() - new Date(l.createdAt).getTime();
      if (age >= YEAR) return false;
      /* A repo a few weeks old cannot have earned 20 stars yet, so the traction
         bar only applies once a project has had a quarter to earn them. */
      return age < QUARTER || (typeof l.stars === 'number' && l.stars >= 20);
    })
    .sort(CMP.fresh)
    .slice(0, 8);

  /* The picture next to the headline is the catalog itself: the twelve
     most-starred apps' own icons, each a real link. */
  const shelf = sortedApps.slice(0, 12);

  const content = `
<section class="hero">
  <div class="hero-grid">
    <div>
      <p class="eyebrow">${fmtCount(apps.length)} free Android apps</p>
      <h1>Free apps made by people, for people.</h1>
      <p class="lede">Every app here is open source: anyone can look inside and see exactly how it’s made. No account, no tricks, nothing to pay.</p>
      ${searchBox()}
      <ul class="hero-facts" data-hide-on-search>
        <li>${ic('check-circle')}No account needed</li>
        <li>${ic('code')}Every app shows its code</li>
        <li>${ic('download')}Downloads come from the makers</li>
      </ul>
    </div>
    <div class="mosaic" data-hide-on-search>
      ${shelf.map((a) => `<a href="/app/${a.id}/" title="${esc(a.name)}" aria-label="${esc(a.name)}"><img src="${esc(iconUrl(a, 128))}" alt="" width="96" height="96" loading="lazy" decoding="async"></a>`).join('\n      ')}
    </div>
  </div>
</section>
${categoryChips(null)}
${popular.length ? `<section class="popular" data-hide-on-search>
  ${sectionHead('Popular', '/apps/', 'See all', 'The most-loved apps, with a look inside')}
  <div class="feature-strip">
${popular.map(featureCard).join('\n')}
  </div>
</section>` : ''}
${cardStrip('Trending', trending, catalogUrl(null, 'trending'), 'Gaining GitHub stars fastest this week', { trending: true })}
${cardStrip('Just added', justAdded, '/apps/new/', 'New on this site')}
${cardStrip('New projects', brandNew, '/apps/fresh/', 'Started in the last year and already worth a look')}
${cardStrip('Hidden gems', gems, null, 'Small, active projects the star count hides')}
<section data-hide-on-search>
  ${sectionHead('Top apps', '/apps/', 'See all', 'The most GitHub stars')}
  ${grid(sortedApps.slice(0, 12))}
  <p class="browse-all"><a class="btn btn-secondary" href="/apps/">Browse all ${fmtCount(apps.length)} apps${ic('arrow-right')}</a></p>
</section>
${searchResults()}
<section class="cta-panel" data-hide-on-search>
  <h2>Made an app? List it here.</h2>
  <p>If your Android app is open source, listing it takes about three minutes. It’s free, forever.</p>
  <a class="btn btn-primary" href="/publish/">Publish your app</a>
</section>
${syncedLine}`;
  return page({
    title: config.siteName,
    description: 'Free, open-source Android apps. Download safely from each app’s own GitHub page. No account needed.',
    urlPath: '/',
    active: 'home',
    content,
    scripts: ['/js/search.js', '/js/strips.js'],
    navSearch: false,
    analytics: true,
  });
}

/* ---------------- catalog pages (/apps/ + /category/<id>/, sorted + paginated) ---------------- */

function catalogPage({ cat, sort, pageNum, pageApps, total, totalPages }) {
  const catId = cat ? cat.id : null;
  const isAll = !cat;
  const urlPath = catalogUrl(catId, sort.id, pageNum);
  const first = (pageNum - 1) * PER_PAGE + 1;
  const last = Math.min(total, pageNum * PER_PAGE);

  const heroTitle = isAll ? 'All apps' : esc(cat.name);
  const catMark = cat ? `<div class="cat-mark" style="--cat:${cat.hue}">${ic(cat.icon)}</div>` : '';
  const heroSub = isAll
    ? `${fmtCount(total)} free, open-source Android apps, and growing.`
    : `${esc(cat.blurb)}: ${total >= 10 ? `${fmtCount(total)} apps, ` : ''}all free and open source.`;

  const countText = (total <= PER_PAGE
    ? `${total === 1 ? '1 app' : `${fmtCount(total)} apps`}`
    : `Showing ${first}–${last}`) + ` · ${sort.note}`;

  const body = total === 0
    ? `<div class="empty-state">
  <div class="empty-icon">${ic(cat ? cat.icon : 'apps')}</div>
  <h2>No apps here yet</h2>
  <p>Be the first! Do you make an app like this, or know one?</p>
  <a class="btn btn-primary" href="/publish/">Add an app</a>
</div>`
    : `<div data-hide-on-search>
  <div class="toolbar">
    ${sortTabs(catId, sort.id)}
    <p class="catalog-count">${countText}</p>
  </div>
  ${grid(pageApps, { maker: sort.id === 'maker', downloads: sort.id === 'downloads', trending: sort.id === 'trending' })}
  ${paginationNav(catId, sort.id, pageNum, totalPages)}
</div>`;

  const content = `
<section class="page-head">
  ${catMark}
  <h1>${heroTitle}</h1>
  <p>${heroSub}</p>
  ${isAll ? searchBox() : ''}
</section>
${categoryChips(catId)}
${body}
${isAll ? searchResults() : ''}
${syncedLine}`;

  const sortSuffix = {
    top: '',
    trending: 'trending this week',
    downloads: 'most downloaded',
    new: 'newest listings',
    fresh: 'newest projects',
    updated: 'recently updated',
    maker: 'by maker',
    az: 'A to Z',
  }[sort.id];
  const pageSuffix = pageNum > 1 ? ` · page ${pageNum}` : '';
  let head = '';
  if (pageNum > 1) head += `<link rel="prev" href="${catalogUrl(catId, sort.id, pageNum - 1)}">`;
  if (pageNum < totalPages) head += `<link rel="next" href="${catalogUrl(catId, sort.id, pageNum + 1)}">`;
  /* Re-sorted listings are near-duplicates of the default order, so keep them
     usable and crawlable but out of the index (standard faceted-nav handling). */
  if (sort.id !== 'top') head += '<meta name="robots" content="noindex,follow">';

  const baseDesc = isAll
    ? `Browse ${fmtCount(total)} free, open-source Android apps: sorted, searchable, no account needed.`
    : cat.id === TESTING_CAT.id
      ? 'Early open-source Android apps still in testing. Try them and tell the makers what you find.'
      : `Free, open-source ${cat.name} apps for Android.`;

  return page({
    title: (isAll ? 'All apps' : cat.name) + (sortSuffix ? ` · ${sortSuffix}` : '') + pageSuffix,
    description: baseDesc + (sortSuffix ? ` Sorted: ${sortSuffix}.` : '') + (pageNum > 1 ? ` Page ${pageNum} of ${totalPages}.` : ''),
    urlPath,
    active: isAll ? 'apps' : null,
    content,
    scripts: isAll ? ['/js/search.js', '/js/strips.js'] : ['/js/strips.js'],
    navSearch: !isAll,
    head,
  });
}

/* ---------------- app detail ---------------- */

const ANTI_LABELS = {
  ads: 'shows ads',
  tracking: 'may track how you use it',
  'nonfree-network': 'talks to services that aren’t open source',
  'nonfree-assets': 'contains art or files that aren’t open source',
};

/* "More like this": same category counts a lot, shared tags count more,
   a small star bonus breaks ties toward better-known apps. */
function similarApps(app) {
  const tags = new Set(app.tags || []);
  return sortedApps
    .map((other) => {
      if (other.id === app.id) return null;
      let score = other.category === app.category ? 2 : 0;
      for (const t of other.tags || []) if (tags.has(t)) score += 1.5;
      if (score === 0) return null;
      score += Math.log10((liveOf(other).stars ?? 0) + 1) / 4;
      return { other, score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((x) => x.other);
}

/* Rough mapping of our categories onto schema.org application categories. */
const LD_CATEGORY = {
  games: 'GameApplication',
  media: 'MultimediaApplication',
  social: 'SocialNetworkingApplication',
  tools: 'UtilitiesApplication',
  security: 'SecurityApplication',
  internet: 'CommunicationApplication',
  education: 'EducationalApplication',
  productivity: 'BusinessApplication',
  maps: 'TravelApplication',
  reading: 'ReferenceApplication',
};

function appPage(app) {
  const l = liveOf(app);
  const cat = catById[app.category];
  const forge = forgeOf(app.repo);
  const gh = githubSlug(app.repo);
  const releasesUrl = forge.releases ? `${app.repo}${forge.releases}` : null;

  /* Download chain: baked APK -> manifest download url -> releases page. */
  let dlHref;
  let dlLabel;
  let dlIcon;
  let dlKind;
  let dlMeta;
  let dlNote = `This comes straight from ${esc(app.name)}’s own ${forge.label} page, and it’s free.`;
  if (l.apk) {
    dlHref = l.apk.url;
    dlLabel = 'Download the app';
    dlIcon = 'download';
    dlKind = 'apk';
    const fromFdroid = l.apk.source === 'fdroid';
    dlMeta = [
      'APK file',
      l.releaseTag ? `Version ${esc(l.releaseTag)}` : null,
      l.apk.size ? fmtSize(l.apk.size) : null,
      l.releaseDate ? `updated ${timeAgo(l.releaseDate)}` : null,
      fromFdroid ? 'via F-Droid' : null,
    ].filter(Boolean);
    if (fromFdroid) {
      dlNote = 'This download comes from F-Droid, a trusted library of free open-source apps.';
    }
  } else if (app.download) {
    dlHref = app.download;
    dlLabel = 'Get the app';
    dlIcon = 'arrow-up-right';
    dlKind = 'fallback';
    dlMeta = ['Opens the app’s own download page'];
  } else {
    dlHref = releasesUrl || app.repo;
    dlLabel = `Get it from ${forge.label}`;
    dlIcon = 'arrow-up-right';
    dlKind = 'fallback';
    dlMeta = ['Look for the file ending in <strong>.apk</strong>'];
  }

  const licenseTag = `<span class="tag">${ic('scale')}${esc(l.license || app.license)}</span>`;
  const archivedTag = l.archived
    ? `<span class="tag tag-warn">${ic('archive')}No longer updated</span>` : '';
  const testingTag = isTesting(app)
    ? `<a class="tag tag-warn" href="/testing/">${ic('flask')}In testing</a>` : '';

  const antiHtml = (app.antiFeatures || []).length
    ? `<div class="callout warn">${ic('alert')}<div><strong>Heads up:</strong> the makers say this app ${app.antiFeatures.map((a) => esc(ANTI_LABELS[a] || a)).join(', and ')}.</div></div>`
    : '';

  const testingHtml = isTesting(app)
    ? `<div class="callout warn">${ic('flask')}<div><strong>Early version:</strong> this app is still being built and tested. Things may change or break. Trying it and telling the makers what you find is a big help.</div></div>`
    : '';

  /* Each screenshot stays a real link to the image: with JavaScript off,
     tapping one opens it full size and Back returns here. lightbox.js
     intercepts the click and enlarges it in place instead. */
  const shots = screenshotsOf(app);
  const screenshotsHtml = shots.length
    ? `<h2>What it looks like</h2>
<div class="screenshots" data-lightbox="${esc(app.name)}">
${shots.map((s, i) => `  <a class="shot-link" href="${esc(s)}" aria-label="Picture ${i + 1} of ${shots.length}: see it bigger"><img src="${esc(s)}" alt="" loading="lazy" decoding="async"></a>`).join('\n')}
</div>` : '';

  const descHtml = app.description.split(/\n\s*\n/)
    .map((p) => `<p>${esc(p.trim()).replaceAll('\n', '<br>')}</p>`).join('\n');

  /* Each host keeps these pages at its own paths (GitLab's sit under /-/).
     sync.js notes when a repo's issues are switched off, or kept on another
     site, and a link with nowhere to go is left out rather than shown as a 404. */
  const issuesUrl = l.issuesUrl || (l.hasIssues === false || !forge.issues ? null : `${app.repo}${forge.issues}`);
  const discussionsUrl = l.hasDiscussions ? `${app.repo}/discussions` : issuesUrl;
  const licenseUrl = gh ? `${app.repo}?tab=License-1-ov-file` : l.licenseUrl || app.repo;

  const links = [
    ['code', 'See the code', 'How it’s made, every line is public', app.repo],
    ['chat', 'Questions & comments', 'Talk with the people who make it', discussionsUrl],
    ['bug', 'Report a problem', 'Tell the makers something is broken', issuesUrl],
    ['history', 'All versions', 'Older downloads and what changed', releasesUrl],
    ['scale', 'License', 'The rules for using and sharing it', licenseUrl],
  ].filter((link) => link[3]);
  if (app.website) links.splice(1, 0, ['globe', 'Website', 'The app’s own home page', app.website]);

  const ownerName = ownerOf(app);
  const updatedLine = [
    l.pushedAt ? `Last worked on ${timeAgo(l.pushedAt)}` : null,
    app.added ? `Listed here since ${app.added.slice(0, 4)}` : null,
    l.syncedAt ? `info updated ${timeAgo(l.syncedAt)}` : null,
  ].filter(Boolean).join(' · ');

  const adminLinks = registryReady ? `<p class="admin-links">
  <a href="https://github.com/${config.registryRepo}/edit/${config.registryBranch}/data/apps/${app.id}.json" rel="noopener">${ic('pencil')}Suggest an edit</a>
  <a href="https://github.com/${config.registryRepo}/issues/new?title=${encodeURIComponent(`Report listing: ${app.name} (${app.id})`)}&body=${encodeURIComponent('What is wrong with this listing?\n\n')}" rel="noopener">${ic('flag')}Report this listing</a>
</p>` : '';

  const similar = similarApps(app);
  const similarHtml = similar.length
    ? `<section>
  ${sectionHead('More like this', `/category/${cat.id}/`, `All ${cat.name}`)}
  ${grid(similar)}
</section>` : '';

  const ld = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: app.name,
    description: app.tagline,
    url: `${config.baseUrl}/app/${app.id}/`,
    image: iconUrl(app, 192),
    operatingSystem: 'Android',
    applicationCategory: LD_CATEGORY[app.category] || 'MobileApplication',
    license: l.license || app.license,
    /* downloadUrl means a downloadable file, so only claim it when we
       actually have a direct APK, not a releases/download HTML page. */
    ...(l.apk ? { downloadUrl: l.apk.url } : {}),
    sameAs: app.repo,
    isAccessibleForFree: true,
  };
  const ldScript = `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`;

  const content = `
<a class="back-link" href="/apps/">${ic('arrow-left')}All apps</a>
<section class="app-hero">
  <img class="app-hero-icon" src="${esc(iconUrl(app, 192))}" alt="" width="96" height="96" decoding="async">
  <div>
    <h1>${esc(app.name)}</h1>
    <p class="tagline">${esc(app.tagline)}</p>
    <div class="badge-row">
      ${starsTag(app)}
      ${downloadsTag(app)}
      ${licenseTag}
      <a class="tag tag-cat" style="--cat:${cat.hue}" href="/category/${cat.id}/">${ic(cat.icon)}${esc(cat.name)}</a>
      ${testingTag}
      ${archivedTag}
    </div>
    <p class="maker-line">Made by <a href="${esc(`https://${forge.host}/${ownerName}`)}" rel="noopener">${esc(ownerName)}</a> · free and open source</p>
  </div>
</section>
${testingHtml}
${antiHtml}
<div class="download-box">
  <div class="download-actions">
    <a class="btn btn-primary btn-lg" id="download-btn" data-kind="${dlKind}" data-app="${app.id}"${counterOn ? ` data-db="${esc(config.firestoreProject)}"` : ''} href="${esc(dlHref)}" rel="noopener">${ic(dlIcon)}<span>${dlLabel}</span></a>
    <button class="btn btn-secondary" id="share-btn" type="button" data-share-text="${esc(`${app.name} · ${app.tagline}`)}" hidden>${ic('share')}Share</button>
  </div>
  <p class="download-meta">${dlMeta.map((m) => `<span>${m}</span>`).join('')}</p>
  <p class="download-note">${dlNote} <a href="/help/">Need help installing?</a></p>
</div>
${screenshotsHtml}
<h2>About this app</h2>
<div class="prose">
${descHtml}
</div>
<h2>From the app’s home page</h2>
<ul class="links-list">
${links.map(([name, label, sub, href]) =>
    `  <li><a href="${esc(href)}" rel="noopener"><span class="link-icon">${ic(name)}</span><span>${label}<span class="link-sub">${sub}</span></span>${ic('arrow-up-right', { cls: 'ic-ext' })}</a></li>`
  ).join('\n')}
</ul>
${AD_UNIT}
${similarHtml}
<p class="center meta-line">${updatedLine}</p>
${adminLinks}`;

  return page({
    title: app.name,
    description: `${app.name}: ${app.tagline}. Free and open source.`,
    urlPath: `/app/${app.id}/`,
    active: null,
    content,
    scripts: shots.length
      ? ['/js/app.js', '/js/strips.js', '/js/lightbox.js']
      : ['/js/app.js', '/js/strips.js'],
    bodyAttrs: gh ? ` data-github="${esc(gh)}"` : '',
    head: ldScript + (ADS_SCRIPT ? '\n' + ADS_SCRIPT : ''),
    image: iconUrl(app, 192),
    mainClass: 'app-page',
    /* An "Install" button here would read as this app's Download button. */
    installCard: false,
  });
}

/* ---------------- publish ---------------- */

function publishPage() {
  const antiBoxes = Object.entries(ANTI_LABELS).map(([value, label]) =>
    `<label class="check-row"><input type="checkbox" name="antifeature" value="${value}"> It ${label}</label>`
  ).join('\n      ');

  const registryNote = registryReady ? '' : `
<div class="callout warn">${ic('alert')}<div><strong>A note for the person building this site:</strong> one-click publishing isn’t connected yet. Open <code>site.config.json</code> and set <code>registryRepo</code> to your GitHub repo. Until then, this form gives everyone copy-paste instructions instead.</div></div>`;

  const content = `
<section class="page-head">
  <h1>Add your app</h1>
  <p>Takes about three minutes. Free forever. You just need your app’s code on <strong>GitHub</strong> (public) and a free GitHub account.</p>
</section>
${registryNote}
<form id="publish-form" class="form-card" data-registry="${esc(config.registryRepo)}" data-branch="${esc(config.registryBranch)}" onsubmit="return false">
  <div class="form-field">
    <label for="f-repo">1. Where does your app’s code live?</label>
    <input type="url" id="f-repo" placeholder="https://github.com/you/your-app" autocomplete="off" aria-describedby="f-repo-error">
    <p class="field-error" id="f-repo-error" hidden></p>
    <p class="hint">Paste the link, then let us do the typing:</p>
    <button class="btn btn-secondary" id="fetch-btn" type="button">Fill it in from GitHub</button>
  </div>
  <div class="callout" id="checklist-box" hidden>
    ${ic('check-circle')}
    <div>
      <strong>Quick check</strong>
      <ul class="checklist" id="checklist"></ul>
      <p class="hint">Warnings are okay, your app can still be listed.</p>
    </div>
  </div>
  <div class="form-field">
    <label for="f-name">2. What’s it called?</label>
    <input type="text" id="f-name" maxlength="50" autocomplete="off" aria-describedby="f-name-error">
    <p class="field-error" id="f-name-error" hidden></p>
  </div>
  <div class="form-field">
    <label for="f-tagline">3. Say what it does, in one line</label>
    <input type="text" id="f-tagline" maxlength="80" placeholder="e.g. Watch videos without ads" aria-describedby="f-tagline-error">
    <p class="field-error" id="f-tagline-error" hidden></p>
  </div>
  <div class="form-field">
    <label for="f-description">4. Tell people more about it</label>
    <textarea id="f-description" maxlength="4000" aria-describedby="f-description-error"></textarea>
    <p class="field-error" id="f-description-error" hidden></p>
  </div>
  <div class="form-field">
    <p class="label" id="f-category-label">5. Which group fits best?</p>
    <div class="cat-picker" id="f-category" role="radiogroup" aria-labelledby="f-category-label" aria-describedby="f-category-error">
      ${categories.map((c) =>
        `<label style="--cat:${c.hue}"><input type="radio" name="category" value="${c.id}">${ic(c.icon)}${esc(c.name)}</label>`
      ).join('\n      ')}
    </div>
    <p class="field-error" id="f-category-error" hidden></p>
  </div>
  <div class="form-field">
    <p class="label">6. Is it ready for everyone?</p>
    <label class="check-row"><input type="checkbox" id="f-testing"> Not yet, it’s an early version, still in testing</label>
    <p class="hint">We’ll show a small “In testing” badge so people know what to expect. Easy to remove later.</p>
  </div>
  <details class="extras">
    <summary>Extras (icon, pictures, website…), all optional${ic('chevron-down')}</summary>
    <div class="form-field">
      <label for="f-icon">Icon link</label>
      <input type="url" id="f-icon" placeholder="https://… (a square picture)" aria-describedby="f-icon-error">
      <p class="field-error" id="f-icon-error" hidden></p>
      <p class="hint">Leave empty and we’ll use your GitHub picture.</p>
    </div>
    <div class="form-field">
      <label for="f-screenshots">Screenshot links, one per line</label>
      <textarea id="f-screenshots" placeholder="https://…&#10;https://…"></textarea>
    </div>
    <div class="form-field">
      <label for="f-website">Website</label>
      <input type="url" id="f-website" placeholder="https://…" aria-describedby="f-website-error">
      <p class="field-error" id="f-website-error" hidden></p>
    </div>
    <div class="form-field">
      <label for="f-download">Download page (if your APK isn’t in GitHub releases)</label>
      <input type="url" id="f-download" placeholder="https://…" aria-describedby="f-download-error">
      <p class="field-error" id="f-download-error" hidden></p>
    </div>
    <div class="form-field">
      <label for="f-tags">Search words, separated by commas</label>
      <input type="text" id="f-tags" placeholder="e.g. music, player, offline">
    </div>
    <div class="form-field">
      <p class="label">Be honest: does your app have any of these?</p>
      ${antiBoxes}
      <p class="hint">Saying so builds trust. Most apps here have none.</p>
    </div>
  </details>
  <h2>How it will look</h2>
  <div class="grid preview-grid">
    <span class="card" id="preview-card" style="--cat:145">
      <img class="card-icon" src="/favicon.svg" data-fallback="/favicon.svg" alt="" width="56" height="56">
      <span class="card-name">Your app</span>
      <span class="card-tagline">One line about what it does</span>
      <span class="card-meta"><span class="badge badge-new">New</span><span class="badge badge-warn" id="preview-testing" hidden>${ic('flask')}Testing</span></span>
    </span>
  </div>
  <div class="callout">
    ${ic('info')}
    <div><strong>What happens next?</strong> A page on <strong>GitHub.com</strong> opens with your app’s info already filled in.
    Just press GitHub’s green <em>“Propose new file”</em> button, which asks us to add your app.
    A robot checks it, and your app goes live.</div>
  </div>
  <button class="btn btn-primary btn-lg btn-block" id="publish-btn" type="button">Publish on GitHub${ic('arrow-up-right')}</button>
  <p class="center" style="margin-top:12px"><button class="btn btn-secondary" id="copy-btn" type="button">${ic('copy')}Copy the app info instead</button></p>
  <div class="callout" id="after-publish" hidden>
    ${ic('check-circle')}
    <div><strong>Almost done!</strong> Finish on the GitHub tab that just opened: press the green button there.
    A robot checks your app and adds it. That usually takes a few minutes.</div>
  </div>
  <div id="copy-fallback" hidden>
    <div class="form-field" style="margin-top:14px">
      <label for="manifest-out">Your app’s info file</label>
      <textarea id="manifest-out" readonly rows="10"></textarea>
      <p class="hint">Save this as <code>data/apps/&lt;your-app-id&gt;.json</code> in the site’s GitHub repo and open a pull request.</p>
    </div>
  </div>
</form>
<noscript><div class="callout warn">${ic('alert')}<div>This form needs JavaScript. You can still add your app: create a file under <code>data/apps/</code> in the site’s GitHub repo${registryReady ? `: <a href="${esc(registryUrl)}" rel="noopener">open it here</a>` : ''}.</div></div></noscript>`;

  return page({
    title: 'Publish your app',
    description: 'List your open-source Android app in about 3 minutes. No account on this site, just your GitHub login.',
    urlPath: '/publish/',
    active: 'publish',
    content,
    scripts: ['/js/publish.js'],
    installCard: false,
  });
}

/* ---------------- help ---------------- */

const faq = (q, a) => `<details class="faq"><summary>${q}${ic('chevron-down')}</summary><p>${a}</p></details>`;

function helpPage() {
  const content = `
<section class="page-head">
  <h1>Help</h1>
  <p>Everything you need to know, in plain words.</p>
</section>
<div class="prose">
<h2>How to install an app</h2>
<ol class="steps">
  <li><h3>Tap the big green Download button</h3><p>Your phone downloads a file ending in <strong>.apk</strong>. That file <em>is</em> the app.</p></li>
  <li><h3>Open the downloaded file</h3><p>Pull down from the top of the screen and tap the download. (Or find it in your <strong>Files</strong> app.)</p></li>
  <li><h3>Say yes to your phone’s question</h3><p>Your phone shows a caution message (<strong>that’s normal</strong>). It appears for every app that doesn’t come from the Play Store. Tap <em>Settings</em>, turn on <em>“Allow from this source”</em>, then press back.</p></li>
  <li><h3>Tap Install</h3><p>All done! Open your new app from the home screen.</p></li>
</ol>
<div class="callout warn">${ic('alert')}<div><strong>Stay safe:</strong> only install apps from places you trust. Every app on this site shows its full source code, so anyone in the world can check there’s nothing hidden. If something looks wrong, use the “Report” link on the app’s page.</div></div>
<h2>Questions people ask</h2>
<div class="faq-list">
${faq('What’s an APK?', 'It’s the file format Android apps come in, like <code>.exe</code> on Windows. When you download an APK and open it, your phone installs the app.')}
${faq('Is this safe?', 'Every app here is <strong>open source</strong>: its full recipe (the code) is public. That means experts everywhere can check what it really does, the opposite of hidden. Downloads come straight from each app’s own GitHub page, not from us. Still, only install what you trust, and ask a grown-up if you’re not sure.')}
${faq('Why is everything free?', 'These apps are made by people who share their work for everyone. Some accept donations (you’ll find that on their pages), but nothing here costs money.')}
${faq('What does the “In testing” badge mean?', 'The app’s makers are still building it. You can try it early and tell them what you find (that really helps them), but expect a few rough edges. Everything in testing lives on <a href="/testing/">one page</a>.')}
${faq('Where do the stars and comments come from?', 'Straight from GitHub, the site where the apps are built. Stars show how many people bookmarked an app there. “Questions &amp; comments” takes you to the app’s own community.')}
${faq('The download button showed a page full of files: which one do I pick?', 'Look for a file ending in <strong>.apk</strong>. If there are several, the one with <strong>arm64</strong> (or <strong>universal</strong>) in its name works on most phones.')}
${faq('I make an app, how do I put it here?', 'Wonderful! <a href="/publish/">Go to the Publish page</a>. It takes about three minutes.')}
</div>
<section class="browser-only" id="app">
<h2>Get this store as an app</h2>
<p>Put this store on your home screen and it opens in its own window, like your other apps. It’s still this website, so it’s always up to date and takes up almost no space.</p>
<button class="btn btn-primary install-help" type="button" data-install hidden>${ic('install')}Install the app</button>
<p>To do it from your browser’s menu, look for <strong>Install app</strong> or <strong>Add to Home screen</strong>.</p>
</section>
<p><a href="/about/">Curious how this site works?</a></p>
</div>`;

  return page({
    title: 'Help',
    description: 'How to install an APK on Android, step by step, plus answers to common questions.',
    urlPath: '/help/',
    active: 'help',
    content,
  });
}

/* ---------------- about ---------------- */

function aboutPage() {
  const content = `
<section class="page-head">
  <h1>How this site works</h1>
  <p>A free, open store for open-source Android apps, with no accounts and no servers.</p>
</section>
<div class="prose">
<h2>The whole trick, in three sentences</h2>
<p>1. Every app listing is a tiny public file in ${registryReady ? `<a href="${esc(registryUrl)}" rel="noopener">a GitHub repository</a>` : 'a GitHub repository'}. Anyone can propose one, and a robot checks it.</p>
<p>2. Downloads come <strong>straight from each app’s own releases</strong>; we never host or change the files.</p>
<p>3. Stars and comments are the app’s real GitHub stars and discussions; we don’t invent our own.</p>
<h2>For grown-ups and developers</h2>
<p>This site is a <em>listing</em>, not an app store with review teams. We check automatically that a listed project exists, is public, and declares an open-source license, but <strong>we don’t audit code and we don’t scan APKs</strong>. The honest trust signal is the one open source has always had: the code is public, the community is public, and the download comes from the project itself.</p>
<p>Found something that shouldn’t be here? Every app page has a <strong>Report</strong> link. Reports are public GitHub issues and removals are fast.</p>
<p>Want to list your app? It’s a three-minute form: <a href="/publish/">Publish</a>. Updating a listing is a normal pull request.</p>
<h2>Fast by design</h2>
<p>The whole site is static files, with no accounts and nothing between you and the apps. Pages are tiny and work even with JavaScript switched off.</p>
${counterOn ? `<h2>The one thing we count</h2>
<p>When you tap an app’s Download button, we add one to that app’s download count: just a number per app, nothing about who you are. Those numbers make the “Most downloaded” order${downloads.total > 0 ? ` (${downloads.total.toLocaleString('en-US')} downloads so far)` : ''}.</p>` : ''}
${adsOn ? `<h2 id="ads">Ads and cookies</h2>
<p>App pages can show one ad from Google, marked “Advertisement” and kept away from the Download button.</p>
<p>Google uses cookies to choose ads. <a href="/privacy/">Our Privacy page</a> says what that means and how to turn off personalized ads.</p>` : ''}
</div>`;

  return page({
    title: 'About',
    description: 'How the Open Source Play Store works: static site, GitHub-backed listings, downloads straight from each project.',
    urlPath: '/about/',
    active: 'help',
    content,
  });
}

/* ---------------- privacy ---------------- */

/* Every line here describes something the code does (public/js/app.js,
   install.js, the theme and banner scripts above, ANALYTICS, ADS_SCRIPT).
   Change one, change the other, and move the date. */
const PRIVACY_UPDATED = 'December 23, 2026';

function privacyPage() {
  const content = `
<section class="page-head">
  <h1>Privacy</h1>
  <p>What this site knows about you, in plain words.</p>
</section>
<div class="prose">
<p>There are no accounts here. We never ask for your name, email or phone number.</p>
${adsOn ? `<h2 id="ads">Ads and cookies</h2>
<p>App pages can show an ad from Google AdSense. Other pages don’t load ads.</p>
<p>Third-party vendors, including Google, use cookies to show ads based on your earlier visits to this website or other websites. Google’s advertising cookies let it and its partners do this. To do it, they may also receive details such as your IP address and browser type.</p>
<ul>
  <li>Turn off personalized ads from Google in <a href="https://adssettings.google.com/" rel="noopener">Ads Settings</a>.</li>
  <li>Turn off personalized ads from some other companies at <a href="https://www.aboutads.info/choices/" rel="noopener">aboutads.info</a>.</li>
  <li>Read <a href="https://policies.google.com/technologies/partner-sites" rel="noopener">how Google uses information from sites that use its services</a>.</li>
</ul>` : ''}
<h2>What we count</h2>
${counterOn ? `<p><strong>Downloads.</strong> When you tap an app’s Download button, we add one to that app’s count, which is kept in Google’s Firestore. We send only which app it was, with no cookies.</p>` : ''}
<p><strong>Visits to the home page.</strong> We use Vercel Web Analytics there to see how many people visit. It doesn’t use cookies.</p>
<h2>What stays on your device</h2>
<p>Your browser remembers a few small things for this site: light or dark colors, messages you’ve closed, which apps you downloaded lately (so we don’t count twice), and copies of pages you’ve opened so they work offline. We never see these. Clearing this site’s data in your browser removes them.</p>
<h2>Other companies your browser talks to</h2>
<p>Like any website, the companies that deliver it can see your IP address when your browser asks them for something:</p>
<ul>
  <li><strong>Vercel</strong> hosts this site.</li>
  <li><strong>GitHub, F-Droid and other sites where apps are made</strong> supply app icons, pictures, star counts and downloads.</li>
${counterOn || adsOn ? `  <li><strong>Google</strong> ${[counterOn && 'keeps the download counts', adsOn && 'supplies the ads'].filter(Boolean).join(' and ')}.</li>` : ''}
</ul>
<p>Each one has its own privacy policy. This page covers only this website, not the apps you install.</p>
<h2>If you publish an app</h2>
<p>Publishing happens on GitHub, under your own GitHub account. What you send there, including your GitHub name, is public.</p>
<h2>Questions</h2>
<p>${registryReady ? `Ask us by <a href="${esc(registryUrl)}/issues" rel="noopener">opening an issue on GitHub</a>. Issues are public, so please leave out anything private.` : 'Ask us on the site’s GitHub page.'}</p>
<p class="meta-line">Last updated ${PRIVACY_UPDATED}</p>
</div>`;

  return page({
    title: 'Privacy',
    description: 'What this site counts, what stays on your device, and how ads and cookies work here.',
    urlPath: '/privacy/',
    active: null,
    content,
  });
}

/* ---------------- 404 ---------------- */

function notFoundPage() {
  const content = `
<div class="empty-state">
  <div class="empty-icon">${ic('search-off')}</div>
  <h1>We looked everywhere…</h1>
  <p>…but this page isn’t here. Maybe the app moved, or the link has a typo.</p>
  <p><a class="btn btn-primary" href="/">Back to the home page</a></p>
</div>`;
  return page({
    title: 'Page not found',
    description: 'This page does not exist.',
    urlPath: '/404.html',
    active: null,
    content,
  });
}

/* ---------------- offline ---------------- */

/* What the service worker (public/sw.js) shows, with no internet, for a
   page you haven't opened before. The worker stores it when it installs and
   is versioned by its hash, so it holds no catalog data: a deploy that only
   refreshes the apps must leave this page, and the worker, unchanged. */
function offlinePage() {
  const content = `
<div class="empty-state">
  <div class="empty-icon">${ic('offline')}</div>
  <h1>You’re offline</h1>
  <p>This page needs the internet. Check your Wi-Fi or mobile data, then try again. Pages you’ve opened before still work.</p>
  <p><button class="btn btn-primary" type="button" onclick="location.reload()">Try again</button></p>
</div>`;
  return page({
    title: 'You’re offline',
    description: 'There’s no internet connection right now.',
    urlPath: '/offline/',
    active: null,
    content,
    head: '<meta name="robots" content="noindex">',
    installCard: false,
  });
}

/* ---------------- sitemap, robots, index ---------------- */

function sitemap(catalogRoutes) {
  const urls = [
    '/', '/publish/', '/help/', '/about/', '/privacy/',
    ...catalogRoutes,
    ...apps.map((a) => `/app/${a.id}/`),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${config.baseUrl}${u}</loc></url>`).join('\n')}
</urlset>
`;
}

/* ---------------- write everything ---------------- */

function write(rel, content) {
  const file = path.join(DIST, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

let pageCount = 0;

write('index.html', homePage());
pageCount++;

/* Catalog: /apps/ and every category, in every sort order, paginated. */
const catalogRoutes = [];
const catalogTargets = [
  { cat: null, list: apps },
  ...categories.map((cat) => ({ cat, list: apps.filter((a) => a.category === cat.id) })),
  { cat: TESTING_CAT, list: apps.filter(isTesting) },
];
for (const { cat, list } of catalogTargets) {
  for (const sort of SORTS) {
    const sorted = [...list].sort(CMP[sort.id]);
    const totalPages = Math.max(1, Math.ceil(sorted.length / PER_PAGE));
    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      const urlPath = catalogUrl(cat && cat.id, sort.id, pageNum);
      /* Sitemap lists only the indexable default sort; re-sorts are noindex. */
      if (sort.id === 'top') catalogRoutes.push(urlPath);
      write(`${urlPath.slice(1)}index.html`, catalogPage({
        cat, sort, pageNum,
        pageApps: sorted.slice((pageNum - 1) * PER_PAGE, pageNum * PER_PAGE),
        total: sorted.length,
        totalPages,
      }));
      pageCount++;
    }
  }
}

for (const app of apps) { write(`app/${app.id}/index.html`, appPage(app)); pageCount++; }
write('publish/index.html', publishPage());
write('help/index.html', helpPage());
write('about/index.html', aboutPage());
write('privacy/index.html', privacyPage());
write('404.html', notFoundPage());
const offlineHtml = offlinePage();
write('offline/index.html', offlineHtml);
pageCount += 6;
write('sitemap.xml', sitemap(catalogRoutes));
write('robots.txt', `User-agent: *\nAllow: /\n\nSitemap: ${config.baseUrl}/sitemap.xml\n`);
/* ads.txt names who may sell ads on this domain (Google's fixed seller id). */
if (adsOn) write('ads.txt', `google.com, ${config.adsenseClient.replace(/^ca-/, '')}, DIRECT, f08c47fec0942fa0\n`);
write('index.json', JSON.stringify(
  sortedApps.map((a) => ({ id: a.id, name: a.name, repo: a.repo })), null, 1
));

/* Compact search index fetched on demand by /js/search.js (first keystroke). */
const searchIndex = {
  cats: Object.fromEntries(categories.map((c) => [c.id, { n: c.name, ic: c.icon, h: c.hue }])),
  apps: sortedApps.map((a) => ({
    id: a.id,
    n: a.name,
    t: a.tagline,
    c: a.category,
    s: liveOf(a).stars ?? null,
    i: iconUrl(a, 128),
    g: (a.tags || []).join(' ') + (isTesting(a) ? ' testing beta early' : ''),
    o: ownerOf(a),
    ...(isTesting(a) ? { x: 1 } : {}),
  })),
};
write('search-index.json', JSON.stringify(searchIndex));

/* copy public/ as-is (css is also inlined, but keep the file for reference) */
fs.cpSync(path.join(ROOT, 'public'), DIST, { recursive: true });

/* The app icons the manifest and the iPhone home screen ask for, drawn from
   the favicon's own geometry (scripts/lib/app-icon.js). */
for (const [file, [size, opts]] of Object.entries(APP_ICONS)) write(file, drawIcon(size, opts));

/* The service worker is named after the offline page it stores, so a new
   page shell (styles, scripts) makes browsers install a fresh worker. */
const swVersion = crypto.createHash('sha256').update(offlineHtml).digest('hex').slice(0, 8);
const swSource = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');
if (!swSource.includes("'__VERSION__'")) throw new Error("public/sw.js: the '__VERSION__' placeholder is missing");
write('sw.js', swSource.replace("'__VERSION__'", `'${swVersion}'`));

console.log(`Built ${pageCount} pages for ${apps.length} apps -> dist/`);
console.log(`search-index.json: ${(JSON.stringify(searchIndex).length / 1024).toFixed(1)} KB`);
if (!registryReady) {
  console.log('note: registryRepo is still a placeholder in site.config.json, so publish/report/edit links are limited');
}
