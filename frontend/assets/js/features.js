/* =====================================================================
   Cosmos — fonctionnalités ajoutées (chargé après app.js)
   - Appli installable (PWA) et notifications de MP
   - Presse : filtres, « Nouveau », lien de partage, page d'un journal
   - Tension du Cosmos : historique 30 jours + bandeau d'alerte
   - Frise du monde
   Tout est borné en mémoire (caches plafonnés), rien n'est chargé tant
   que l'utilisateur n'ouvre pas la fonctionnalité concernée.
   ===================================================================== */

function safeLocalGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
function safeLocalSet(key, value) { try { localStorage.setItem(key, value); } catch (e) { /* stockage indisponible */ } }
function safeSessionGet(key) { try { return sessionStorage.getItem(key); } catch (e) { return null; } }
function safeSessionSet(key, value) { try { sessionStorage.setItem(key, value); } catch (e) { /* ignore */ } }
function safeSessionRemove(key) { try { sessionStorage.removeItem(key); } catch (e) { /* ignore */ } }

/* ---------------------------------------------------------------------
   1. Appli installable (PWA)
   --------------------------------------------------------------------- */
// Le signal « installable » est capté dans index.html (il arrive avant ce fichier)
const INSTALL_BANNER_DISMISS_KEY = 'cosmos_install_banner_dismissed';

if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', event => {
        if (event.data && event.data.type === 'cosmos-notification-click') handleNotificationTarget(event.data.data || {});
    });
}

function isCosmosAppInstalled() {
    return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
}

function getInstallPlatform() {
    const ua = navigator.userAgent || '';
    if (/FBAN|FBAV|Instagram|Discord|Snapchat|TikTok|Line\//i.test(ua)) return 'inapp';
    if (/iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
    if (/SamsungBrowser/i.test(ua)) return 'samsung';
    if (/Android/i.test(ua)) return 'android';
    return 'desktop';
}

function syncInstallUI() {
    const button = document.getElementById('btn-install-app');
    const banner = document.getElementById('install-app-banner');
    const installed = isCosmosAppInstalled();
    const platform = getInstallPlatform();
    const canPrompt = !!window.__cosmosInstallPrompt;
    // Sur téléphone, toujours proposé (avec mode d'emploi si besoin) ; sur ordi, seulement si le navigateur le permet
    const available = !installed && (canPrompt || platform !== 'desktop');
    button?.classList.toggle('hidden', !available);
    const isPhone = platform !== 'desktop' && window.matchMedia('(max-width: 900px)').matches;
    banner?.classList.toggle('hidden', !(available && isPhone && !safeLocalGet(INSTALL_BANNER_DISMISS_KEY)));
}

window.addEventListener('cosmos-installable', syncInstallUI);
window.addEventListener('appinstalled', () => {
    window.__cosmosInstallPrompt = null;
    safeLocalSet(INSTALL_BANNER_DISMISS_KEY, 'installed');
    syncInstallUI();
});

function dismissInstallBanner() {
    safeLocalSet(INSTALL_BANNER_DISMISS_KEY, String(Date.now()));
    document.getElementById('install-app-banner')?.classList.add('hidden');
}

async function installCosmosApp() {
    if (typeof closeTopNavMenu === 'function') closeTopNavMenu();
    const promptEvent = window.__cosmosInstallPrompt;
    if (promptEvent) {
        window.__cosmosInstallPrompt = null;
        promptEvent.prompt();
        try {
            const choice = await promptEvent.userChoice;
            if (choice && choice.outcome === 'accepted') safeLocalSet(INSTALL_BANNER_DISMISS_KEY, 'installed');
        } catch (e) { /* ignore */ }
        return syncInstallUI();
    }
    openInstallHelp();
}

const INSTALL_HELP = {
    ios: {
        steps: ['Ouvre Cosmos dans <strong>Safari</strong>.', 'Touche le bouton <strong>Partager</strong> <i class="fa-solid fa-arrow-up-from-bracket"></i> en bas de l\'écran.', 'Fais défiler et choisis <strong>« Sur l\'écran d\'accueil »</strong>.', 'Touche <strong>Ajouter</strong> : l\'icône Cosmos apparaît sur ton écran d\'accueil.'],
        note: 'Sur iPhone, l\'installation ne peut se faire que par ce menu : Apple ne permet pas de bouton direct.'
    },
    android: {
        steps: ['Ouvre Cosmos dans <strong>Chrome</strong>.', 'Touche le menu <strong>⋮</strong> en haut à droite.', 'Choisis <strong>« Installer l\'application »</strong> ou <strong>« Ajouter à l\'écran d\'accueil »</strong>.', 'Confirme : l\'icône Cosmos apparaît sur ton écran d\'accueil.'],
        note: 'Si l\'option n\'apparaît pas, recharge la page une fois puis réessaie.'
    },
    samsung: {
        steps: ['Touche le menu <strong>≡</strong> en bas de l\'écran.', 'Choisis <strong>« Ajouter la page à »</strong>.', 'Puis <strong>« Écran d\'accueil »</strong>.'],
        note: ''
    },
    inapp: {
        steps: ['Tu es dans le navigateur intégré d\'une appli (Discord, Instagram…), qui ne permet pas d\'installer.', 'Touche le menu <strong>⋮</strong> ou <strong>…</strong> et choisis <strong>« Ouvrir dans le navigateur »</strong>.', 'Puis touche <strong>Installer</strong> sur le bandeau Cosmos.'],
        note: ''
    },
    desktop: {
        steps: ['Dans Chrome ou Edge, clique sur l\'icône <strong>Installer</strong> à droite de la barre d\'adresse.', 'Ou ouvre le menu <strong>⋮</strong> → <strong>« Installer Cosmos »</strong>.'],
        note: 'Firefox et Safari sur ordinateur ne permettent pas d\'installer un site.'
    }
};

function openInstallHelp() {
    const help = INSTALL_HELP[getInstallPlatform()] || INSTALL_HELP.android;
    document.getElementById('install-help-steps').innerHTML = help.steps.map(step => `<li>${step}</li>`).join('');
    const note = document.getElementById('install-help-note');
    note.textContent = help.note;
    note.classList.toggle('hidden', !help.note);
    document.getElementById('install-help-modal')?.classList.remove('hidden');
}
function closeInstallHelp() { document.getElementById('install-help-modal')?.classList.add('hidden'); }

/* ---------------------------------------------------------------------
   2. Notifications de MP (onglet en arrière-plan)
   --------------------------------------------------------------------- */
const MP_NOTIF_STORAGE_KEY = 'cosmos_mp_notifications';

function mpNotificationsSupported() { return typeof window.Notification === 'function'; }
function mpNotificationsEnabled() {
    return mpNotificationsSupported() && Notification.permission === 'granted' && safeLocalGet(MP_NOTIF_STORAGE_KEY) === 'on';
}

function syncMpNotificationToggle() {
    const button = document.getElementById('char-mp-notif-toggle');
    if (!button) return;
    if (!mpNotificationsSupported()) { button.classList.add('hidden'); return; }
    const enabled = mpNotificationsEnabled();
    button.classList.toggle('is-on', enabled);
    button.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    button.title = enabled ? 'Notifications de MP activées (cliquer pour couper)' : 'Activer les notifications de MP';
    const icon = button.querySelector('i');
    if (icon) icon.className = enabled ? 'fa-solid fa-bell' : 'fa-regular fa-bell-slash';
}

async function toggleMpNotifications() {
    if (!mpNotificationsSupported()) return alert('Ton navigateur ne gère pas les notifications.');
    if (mpNotificationsEnabled()) {
        safeLocalSet(MP_NOTIF_STORAGE_KEY, 'off');
        return syncMpNotificationToggle();
    }
    if (Notification.permission === 'denied') {
        return alert('Les notifications sont bloquées pour ce site. Autorise-les dans les réglages du navigateur, puis réessaie.');
    }
    let permission = Notification.permission;
    if (permission !== 'granted') {
        try { permission = await Notification.requestPermission(); } catch (e) { permission = 'denied'; }
    }
    if (permission === 'granted') safeLocalSet(MP_NOTIF_STORAGE_KEY, 'on');
    syncMpNotificationToggle();
}

async function notifyIncomingCharMp(msg, key) {
    if (!mpNotificationsEnabled() || !document.hidden) return;
    const title = msg.senderName ? `MP de ${msg.senderName}` : 'Nouveau MP';
    const text = String(msg.content || '').trim() || (msg.mediaUrl ? '📎 Pièce jointe' : 'Nouveau message');
    const options = {
        body: `${msg.targetName ? `À ${msg.targetName} · ` : ''}${text.slice(0, 140)}`,
        icon: 'assets/img/pwa/icon-192.png',
        badge: 'assets/img/pwa/icon-192.png',
        tag: `mp-${key}`,
        renotify: true,
        data: { kind: 'mp', key, url: location.href.split('#')[0] }
    };
    try {
        const registration = navigator.serviceWorker ? await navigator.serviceWorker.getRegistration() : null;
        if (registration) return void registration.showNotification(title, options);
    } catch (e) { /* on tente la notification simple */ }
    try {
        const notification = new Notification(title, options);
        notification.onclick = () => { window.focus(); handleNotificationTarget(options.data); notification.close(); };
    } catch (e) { /* certains navigateurs mobiles exigent le service worker */ }
}

function handleNotificationTarget(data) {
    if (!data || data.kind !== 'mp') return;
    switchView('reseau');
    switchReseauTab('mp');
    if (data.key && charMpConversations[data.key]) openCharMpConvo(data.key);
}

/* ---------------------------------------------------------------------
   3. Presse : « Nouveau », filtres, lien de partage, articles hors liste
   --------------------------------------------------------------------- */
const PRESSE_SEEN_STORAGE_KEY = 'cosmos_presse_seen';
const PRESSE_SEEN_MAX = 300;
let presseSeenIds = (() => {
    const raw = safeLocalGet(PRESSE_SEEN_STORAGE_KEY);
    if (!raw) return null; // première visite : tout ce qui existe déjà compte comme lu
    try { return new Set(JSON.parse(raw).map(String)); } catch (e) { return null; }
})();

function savePresseSeen() {
    if (!presseSeenIds) return;
    const list = [...presseSeenIds];
    safeLocalSet(PRESSE_SEEN_STORAGE_KEY, JSON.stringify(list.slice(-PRESSE_SEEN_MAX)));
    if (list.length > PRESSE_SEEN_MAX) presseSeenIds = new Set(list.slice(-PRESSE_SEEN_MAX));
}
function ensurePresseSeenBaseline(articles) {
    if (presseSeenIds !== null) return;
    presseSeenIds = new Set(articles.map(article => String(article._id)));
    savePresseSeen();
}
function isPresseArticleUnread(id) { return presseSeenIds !== null && !presseSeenIds.has(String(id)); }
function markPresseArticleSeen(id) {
    if (!presseSeenIds) presseSeenIds = new Set();
    const key = String(id);
    if (presseSeenIds.has(key)) return;
    presseSeenIds.add(key);
    savePresseSeen();
}
function markAllPresseSeen() {
    getVisiblePresseArticles().forEach(article => { if (!presseSeenIds) presseSeenIds = new Set(); presseSeenIds.add(String(article._id)); });
    savePresseSeen();
    renderPresseStream();
}

let presseCategoryFilter = 'all';
const PRESSE_FILTERS = [
    ['all', 'Tout'], ['unread', 'Non lus'], ['urgent', 'Urgent'], ['officiel', 'Communiqué'], ['flash', 'Flash info'],
    ['enquete', 'Enquête'], ['economie', 'Économie'], ['chronique', 'Chronique'], ['interview', 'Interview'],
    ['pub', 'Publicité'], ['article', 'Autres']
];

function getPresseCategoryKey(post) {
    return getPresseArticleCategory(post, parseArticleContent(post.content || '').titleText).category.key;
}

function filterPresseArticles(articles) {
    if (presseCategoryFilter === 'all') return articles;
    if (presseCategoryFilter === 'unread') return articles.filter(article => isPresseArticleUnread(article._id));
    return articles.filter(article => getPresseCategoryKey(article) === presseCategoryFilter);
}

function setPresseCategoryFilter(key) {
    presseCategoryFilter = key;
    renderPresseStream();
}

function renderPresseFilters(articles) {
    const container = document.getElementById('presse-filters');
    if (!container) return;
    ensurePresseSeenBaseline(articles);
    const counts = { all: articles.length, unread: 0 };
    articles.forEach(article => {
        const key = getPresseCategoryKey(article);
        counts[key] = (counts[key] || 0) + 1;
        if (isPresseArticleUnread(article._id)) counts.unread += 1;
    });
    if (presseCategoryFilter !== 'all' && !counts[presseCategoryFilter]) presseCategoryFilter = 'all';
    const chips = PRESSE_FILTERS
        .filter(([key]) => key === 'all' || counts[key] > 0)
        .map(([key, label]) => `<button type="button" class="presse-filter-chip presse-cat-${key}${presseCategoryFilter === key ? ' is-active' : ''}" onclick="setPresseCategoryFilter('${key}')" aria-pressed="${presseCategoryFilter === key}">${label}<span class="presse-filter-count">${counts[key] || 0}</span></button>`)
        .join('');
    const markAll = counts.unread > 0 ? '<button type="button" class="presse-filter-markall" onclick="markAllPresseSeen()">Tout marquer comme lu</button>' : '';
    container.innerHTML = articles.length ? chips + markAll : '';
}

// Articles ouverts par lien / depuis une page journal, absents des 50 derniers (cache plafonné)
const extraArticles = new Map();
const EXTRA_ARTICLES_MAX = 30;
let pendingArticleOpenId = null;
let currentReaderJournal = '';

function rememberExtraArticle(article) {
    if (!article || !article._id) return;
    const id = String(article._id);
    extraArticles.delete(id);
    extraArticles.set(id, article);
    while (extraArticles.size > EXTRA_ARTICLES_MAX) extraArticles.delete(extraArticles.keys().next().value);
}
function getExtraArticle(id) { return extraArticles.get(String(id)) || null; }

function openArticleById(id) {
    const articleId = String(id || '');
    if (!articleId) return;
    const known = getVisiblePresseArticles().some(article => String(article._id) === articleId) || extraArticles.has(articleId);
    if (known) return openArticleFullscreen(articleId);
    pendingArticleOpenId = articleId;
    socket.emit('request_article', { id: articleId });
}

socket.on('article_data', article => {
    rememberExtraArticle(article);
    if (pendingArticleOpenId && String(article._id) === pendingArticleOpenId) {
        pendingArticleOpenId = null;
        openArticleFullscreen(String(article._id));
    }
});

socket.on('article_not_found', payload => {
    if (pendingArticleOpenId && String(payload?.id || '') === pendingArticleOpenId) {
        pendingArticleOpenId = null;
        clearArticleHash();
        alert("Cet article n'existe plus.");
    }
});

socket.on('post_updated', post => {
    if (post && post.isArticle && extraArticles.has(String(post._id))) {
        rememberExtraArticle(post);
        if (currentArticleFullscreenId === String(post._id)) openArticleFullscreen(String(post._id));
    }
});

function onArticleOpened(post) {
    markPresseArticleSeen(post._id);
    document.querySelectorAll(`.presse-tile.is-unread`).forEach(tile => {
        if (tile.id === `article-${post._id}`) {
            tile.classList.remove('is-unread');
            tile.querySelector('.presse-tile-new')?.remove();
        }
    });
    if (currentView === 'presse') renderPresseFilters(sortPresseArticlesForGrid(getVisiblePresseArticles()));
    currentReaderJournal = String(post.journalName || '').trim();
    document.getElementById('article-journal-link')?.classList.toggle('hidden', !currentReaderJournal || isForbiddenDossierArticle(post));
    resetShareLabel();
    if (/^[a-f0-9]{24}$/i.test(String(post._id))) {
        try { history.replaceState(null, '', `#article=${post._id}`); } catch (e) { /* ignore */ }
    }
    // Une page (journal, frise) ouverte au-dessus du lecteur repasse dessous
    document.querySelectorAll('.cosmos-page-modal.above-reader').forEach(modal => modal.classList.remove('above-reader'));
}

function clearArticleHash() {
    if (!/^#article=/.test(location.hash)) return;
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
}
function onArticleClosed() { clearArticleHash(); }

let shareLabelTimer = null;
function resetShareLabel() {
    clearTimeout(shareLabelTimer);
    const label = document.getElementById('article-share-label');
    if (label) label.textContent = ' Partager';
}
async function shareCurrentArticle() {
    if (!currentArticleFullscreenId) return;
    const url = `${location.origin}${location.pathname}#article=${currentArticleFullscreenId}`;
    const title = document.getElementById('articleFullscreenLabel')?.textContent || 'Article';
    const label = document.getElementById('article-share-label');
    const isTouch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    try {
        if (isTouch && navigator.share) {
            await navigator.share({ title, url });
            return;
        }
        await navigator.clipboard.writeText(url);
        if (label) label.textContent = ' Lien copié !';
        clearTimeout(shareLabelTimer);
        shareLabelTimer = setTimeout(resetShareLabel, 2200);
    } catch (error) {
        if (error && error.name === 'AbortError') return;
        prompt("Copie ce lien pour partager l'article :", url);
    }
}

function openArticleFromHash() {
    const match = location.hash.match(/^#article=([a-f0-9]{24})$/i);
    if (match && currentArticleFullscreenId !== match[1]) openArticleById(match[1]);
}
window.addEventListener('hashchange', openArticleFromHash);

/* ---------------------------------------------------------------------
   4. Page d'un journal
   --------------------------------------------------------------------- */
let journalPageRequested = '';

function openJournalPage(name) {
    const journalName = String(name || '').trim();
    if (!journalName) return;
    journalPageRequested = journalName.toLowerCase();
    const modal = document.getElementById('journal-page-modal');
    if (!modal) return;
    modal.classList.toggle('above-reader', !!currentArticleFullscreenId);
    modal.classList.remove('hidden');
    document.getElementById('journal-page-name').textContent = journalName;
    document.getElementById('journal-page-meta').textContent = 'Chargement…';
    document.getElementById('journal-page-logo').classList.add('hidden');
    document.getElementById('journal-page-journalists').innerHTML = '';
    document.getElementById('journal-page-articles').innerHTML = '';
    socket.emit('request_journal_page', { name: journalName });
}
function openJournalPageFromReader() { if (currentReaderJournal) openJournalPage(currentReaderJournal); }
function closeJournalPage() {
    journalPageRequested = '';
    const modal = document.getElementById('journal-page-modal');
    modal?.classList.add('hidden');
    modal?.classList.remove('above-reader');
    const grid = document.getElementById('journal-page-articles');
    if (grid) grid.innerHTML = ''; // libère les cases
}

socket.on('journal_page', data => {
    if (!data || !journalPageRequested || String(data.name || '').toLowerCase() !== journalPageRequested) return;
    const logo = document.getElementById('journal-page-logo');
    if (logo) {
        logo.classList.toggle('hidden', !data.logo);
        if (data.logo) logo.src = data.logo;
    }
    document.getElementById('journal-page-name').textContent = data.name;
    const journalists = Array.isArray(data.journalists) ? data.journalists : [];
    document.getElementById('journal-page-meta').textContent =
        `${data.total || 0} article${data.total > 1 ? 's' : ''} · ${journalists.length} journaliste${journalists.length > 1 ? 's' : ''}`;
    document.getElementById('journal-page-journalists').innerHTML = journalists.map(person => `
        <button type="button" class="journal-page-person" onclick="closeJournalPage(); openProfile('${escJsArg(person.name || '')}')">
            ${person.avatar ? `<img src="${escapeHtml(person.avatar)}" alt="" loading="lazy">` : '<span class="journal-page-person-dot"></span>'}
            <span>${escapeHtml(person.name || 'Anonyme')}</span>
            <span class="journal-page-person-count">${person.count}</span>
        </button>`).join('');
    const grid = document.getElementById('journal-page-articles');
    grid.innerHTML = '';
    const articles = Array.isArray(data.articles) ? data.articles : [];
    if (!articles.length) {
        grid.innerHTML = '<div class="presse-empty-filter">Aucun article pour ce journal.</div>';
        return;
    }
    articles.forEach(meta => grid.appendChild(createPresseTile(meta, { noId: true })));
});

/* ---------------------------------------------------------------------
   5. Tension du Cosmos : historique + bandeau d'alerte
   --------------------------------------------------------------------- */
const TENSION_ALERT_THRESHOLD = 80;
const TENSION_ALERT_DISMISS_KEY = 'cosmos_tension_alert_dismissed';
const TENSION_HISTORY_TTL_MS = 5 * 60 * 1000;
let tensionHistoryCache = null;
let tensionHistoryFetchedAt = 0;

function requestTensionHistory() {
    if (tensionHistoryCache && Date.now() - tensionHistoryFetchedAt < TENSION_HISTORY_TTL_MS) return renderTensionHistory();
    tensionHistoryFetchedAt = Date.now();
    socket.emit('request_tension_history');
}

socket.on('tension_history', data => {
    tensionHistoryCache = data && Array.isArray(data.points) ? data : { points: [], moves: [] };
    renderTensionHistory();
});

function renderTensionHistory() {
    const chart = document.getElementById('cosmos-tension-chart');
    const moves = document.getElementById('cosmos-tension-moves');
    const range = document.getElementById('cosmos-tension-history-range');
    if (!chart || !moves || !tensionHistoryCache) return;
    const points = tensionHistoryCache.points || [];
    if (points.length < 2) {
        chart.innerHTML = '<div class="cosmos-tension-history-empty">L\'historique se remplit au fil des heures.</div>';
        if (range) range.textContent = '';
    } else {
        const W = 300, H = 72, PAD = 3;
        const end = Date.now();
        const start = end - 30 * 24 * 60 * 60 * 1000;
        const x = t => PAD + ((new Date(t).getTime() - start) / (end - start)) * (W - PAD * 2);
        const y = v => H - PAD - (Math.max(0, Math.min(100, v)) / 100) * (H - PAD * 2);
        const coords = points.map(point => `${x(point.t).toFixed(1)},${y(point.v).toFixed(1)}`);
        const firstX = x(points[0].t).toFixed(1);
        const lastX = x(points[points.length - 1].t).toFixed(1);
        const values = points.map(point => point.v);
        chart.innerHTML = `
            <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Évolution de la tension sur 30 jours">
                <line x1="0" x2="${W}" y1="${y(TENSION_ALERT_THRESHOLD)}" y2="${y(TENSION_ALERT_THRESHOLD)}" class="cosmos-tension-chart-threshold"/>
                <polygon points="${firstX},${H} ${coords.join(' ')} ${lastX},${H}" class="cosmos-tension-chart-area"/>
                <polyline points="${coords.join(' ')}" class="cosmos-tension-chart-line"/>
            </svg>`;
        if (range) range.textContent = `min ${Math.min(...values)}% · max ${Math.max(...values)}%`;
    }
    const list = tensionHistoryCache.moves || [];
    moves.innerHTML = list.length
        ? list.map(move => {
            const delta = Number(move.delta) || 0;
            const when = new Date(move.t).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
            return `<div class="cosmos-tension-move ${delta > 0 ? 'is-up' : 'is-down'}">
                <span class="cosmos-tension-move-delta">${delta > 0 ? '▲ +' : '▼ '}${delta}</span>
                <span class="cosmos-tension-move-reason">${escapeHtml(move.reason || 'Variation')}</span>
                <span class="cosmos-tension-move-when">${when} · ${move.v}%</span>
            </div>`;
        }).join('')
        : '<div class="cosmos-tension-history-empty">Aucune variation notable ces 30 derniers jours.</div>';
}

function updateTensionAlert(tension) {
    const banner = document.getElementById('cosmos-tension-alert');
    if (!banner) return;
    const value = tension && typeof tension.value === 'number' ? tension.value : null;
    if (value === null || value < TENSION_ALERT_THRESHOLD) {
        banner.classList.add('hidden');
        if (value !== null && value < TENSION_ALERT_THRESHOLD - 5) safeSessionRemove(TENSION_ALERT_DISMISS_KEY);
        return;
    }
    const dismissedAt = Number(safeSessionGet(TENSION_ALERT_DISMISS_KEY));
    if (dismissedAt && value < dismissedAt + 5) return banner.classList.add('hidden');
    document.getElementById('cosmos-tension-alert-title').textContent = `Tension critique : ${Math.round(value)}%`;
    document.getElementById('cosmos-tension-alert-detail').textContent = tension.riskLabel || tension.levelLabel || '';
    banner.classList.remove('hidden');
}

function dismissTensionAlert() {
    if (cosmosTensionCache && typeof cosmosTensionCache.value === 'number') safeSessionSet(TENSION_ALERT_DISMISS_KEY, String(cosmosTensionCache.value));
    document.getElementById('cosmos-tension-alert')?.classList.add('hidden');
}

/* ---------------------------------------------------------------------
   6. Frise du monde (pages de 40, 400 éléments max en mémoire)
   --------------------------------------------------------------------- */
const FRISE_MAX_ITEMS = 400;
const FRISE_FILTERS = [['all', 'Tout'], ['article', 'Presse'], ['event', 'Événements'], ['post', 'Réseau'], ['other', 'Diplomatie & alertes']];
const FRISE_ICONS = { post: 'fa-bullhorn', article: 'fa-newspaper', event: 'fa-calendar-days', alert: 'fa-triangle-exclamation', market: 'fa-chart-line', diplomacy: 'fa-handshake' };
let friseItems = [];
let friseHasMore = true;
let friseLoading = false;
let friseFilter = 'all';

function friseGroup(item) {
    if (item.type === 'article' || item.type === 'event' || item.type === 'post') return item.type;
    return 'other';
}

function openWorldFrise() {
    if (typeof closeTopNavMenu === 'function') closeTopNavMenu();
    document.getElementById('world-frise-modal')?.classList.remove('hidden');
    if (!friseItems.length) loadMoreWorldFrise();
    else renderWorldFrise();
}
function closeWorldFrise() {
    document.getElementById('world-frise-modal')?.classList.add('hidden');
}

function loadMoreWorldFrise() {
    if (friseLoading) return;
    friseLoading = true;
    const before = friseItems.length ? friseItems[friseItems.length - 1].timestamp : '';
    socket.emit('request_world_timeline_page', { before });
    renderWorldFrise();
}

socket.on('world_timeline_page', payload => {
    friseLoading = false;
    const known = new Set(friseItems.map(item => item.id));
    const incoming = (Array.isArray(payload?.items) ? payload.items : []).filter(item => item && !known.has(item.id));
    friseItems = friseItems.concat(incoming).slice(0, FRISE_MAX_ITEMS);
    friseHasMore = !!payload?.hasMore && friseItems.length < FRISE_MAX_ITEMS;
    renderWorldFrise();
});

function setFriseFilter(key) {
    friseFilter = key;
    renderWorldFrise();
}

function renderWorldFrise() {
    const list = document.getElementById('world-frise-list');
    const filters = document.getElementById('world-frise-filters');
    const more = document.getElementById('world-frise-more');
    if (!list) return;
    if (filters) {
        filters.innerHTML = FRISE_FILTERS.map(([key, label]) =>
            `<button type="button" class="presse-filter-chip${friseFilter === key ? ' is-active' : ''}" onclick="setFriseFilter('${key}')" aria-pressed="${friseFilter === key}">${label}</button>`).join('');
    }
    const items = friseFilter === 'all' ? friseItems : friseItems.filter(item => friseGroup(item) === friseFilter);
    if (!items.length) {
        list.innerHTML = `<div class="presse-empty-filter">${friseLoading ? 'Chargement…' : 'Rien à afficher pour le moment.'}</div>`;
    } else {
        let lastDay = '';
        list.innerHTML = items.map(item => {
            const date = new Date(item.timestamp || Date.now());
            const day = date.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
            const dayHeader = day !== lastDay ? `<div class="world-frise-day">${escapeHtml(day)}</div>` : '';
            lastDay = day;
            const icon = FRISE_ICONS[item.type] || 'fa-wave-square';
            const index = friseItems.indexOf(item);
            const clickable = item.relatedView ? ' is-clickable' : '';
            return `${dayHeader}<div class="world-frise-item world-frise-${friseGroup(item)} tone-${escapeHtml(item.tone || 'post')}${clickable}"${item.relatedView ? ` role="button" tabindex="0" onclick="openFriseItem(${index})" onkeydown="if(event.key==='Enter')openFriseItem(${index})"` : ''}>
                <div class="world-frise-dot"><i aria-hidden="true" class="fa-solid ${icon}"></i></div>
                <div class="world-frise-body">
                    <div class="world-frise-head">
                        <span class="world-frise-title">${item.isHeadline ? '<i aria-hidden="true" class="fa-solid fa-star world-frise-une"></i> ' : ''}${escapeHtml(item.title || 'Événement')}</span>
                        <time>${date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</time>
                    </div>
                    ${item.summary ? `<div class="world-frise-summary">${escapeHtml(item.summary)}</div>` : ''}
                </div>
            </div>`;
        }).join('');
    }
    if (more) {
        more.classList.toggle('hidden', !friseHasMore && !friseLoading);
        more.disabled = friseLoading;
        more.textContent = friseLoading ? 'Chargement…' : 'Charger plus ancien';
    }
}

function openFriseItem(index) {
    const item = friseItems[index];
    if (!item || !item.relatedView) return;
    if (item.relatedView === 'presse' && item.relatedData?.articleId) return openArticleById(item.relatedData.articleId);
    closeWorldFrise();
    openTimelineTarget(item.relatedView, item.relatedData || {});
}

/* ---------------------------------------------------------------------
   Initialisation
   --------------------------------------------------------------------- */
document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || currentArticleFullscreenId) return;
    if (!document.getElementById('journal-page-modal')?.classList.contains('hidden')) return closeJournalPage();
    if (!document.getElementById('world-frise-modal')?.classList.contains('hidden')) return closeWorldFrise();
});

syncInstallUI();
document.getElementById('presseUrgency')?.addEventListener('change', togglePressePubSelect);
togglePressePubSelect();
syncMpNotificationToggle();
updateTensionAlert(cosmosTensionCache);
if (presseArticlesCache.length) renderPresseStream();
openArticleFromHash();
