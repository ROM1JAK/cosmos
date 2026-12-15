/* =====================================================================
   Mise à jour quotidienne de la Bourse et des EDC — chaque jour à 00h00 (Paris)
   - Bourse : selon les articles des dernières 24 h liés à l'entreprise,
     la tendance des jours passés et un léger aléa.
   - EDC des cités : selon la tendance des jours passés et les bourses dont
     le siège social est dans la cité.
   - Variation plafonnée à ±0,1 % par jour, pour les cours comme pour les EDC.
   Si le serveur dormait à minuit (hébergement gratuit), les jours manqués
   sont rattrapés au réveil (7 jours maximum).
   ===================================================================== */

const MAX_DAILY_PCT = 0.001;          // 0,1 %
const HISTORY_CAP = 30;               // même plafond que l'historique existant
const MAX_CATCH_UP_DAYS = 7;
const STATE_KEY = 'daily_market_last_day';
const TIME_ZONE = 'Europe/Paris';
const DAY_MS = 24 * 60 * 60 * 1000;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const noise = () => Math.random() * 2 - 1;

function normalizeName(value) {
    return String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

// « Aguerta, District Financier » → cité « Aguerta » (le nom le plus long qui correspond l'emporte)
function matchCityForHeadquarters(headquarters, cities) {
    const hq = normalizeName(headquarters);
    if (!hq) return null;
    let best = null;
    for (const city of cities) {
        const name = normalizeName(city.name);
        if (!name) continue;
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(hq) && (!best || name.length > normalizeName(best.name).length)) best = city;
    }
    return best;
}

// Tendance des derniers points : +0,3 % ou plus sur la période → +1
function momentumScore(history, points = 4) {
    const recent = (history || []).slice(-points).map(item => Number(item.value)).filter(Number.isFinite);
    if (recent.length < 2 || !recent[0]) return 0;
    return clamp(((recent[recent.length - 1] - recent[0]) / recent[0]) / 0.003, -1, 1);
}

// Articles des dernières 24 h liés à l'entreprise : bonne / mauvaise nouvelle, publicité
function newsScore(articles) {
    let total = 0;
    for (const article of articles || []) {
        const pct = Number(article.marketImpact && article.marketImpact.pct);
        if (pct) total += Math.sign(pct);
        else if (article.isSponsored) total += 0.3;
    }
    return Math.tanh(total / 2);
}

function computeStockDailyPct(stock, articles, rand = noise) {
    const score = 0.55 * newsScore(articles) + 0.25 * momentumScore(stock.history) + 0.2 * rand();
    return clamp(score, -1, 1) * MAX_DAILY_PCT;
}

function computeCityDailyPct(city, linkedStockPcts, rand = noise) {
    const momentum = momentumScore(city.historyEDC, 5);
    let score;
    if (linkedStockPcts && linkedStockPcts.length) {
        const avg = linkedStockPcts.reduce((sum, pct) => sum + pct, 0) / linkedStockPcts.length;
        score = 0.5 * clamp(avg / MAX_DAILY_PCT, -1, 1) + 0.3 * momentum + 0.2 * rand();
    } else {
        score = 0.6 * momentum + 0.4 * rand();
    }
    return clamp(score, -1, 1) * MAX_DAILY_PCT;
}

function parisDayKey(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

// Minuit (heure de Paris) du jour donné, en Date UTC
function parisMidnight(dayKey) {
    const [y, m, d] = dayKey.split('-').map(Number);
    const utcGuess = Date.UTC(y, m - 1, d, 0, 0, 0);
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(utcGuess));
    const hour = Number(parts.find(p => p.type === 'hour').value);
    const minute = Number(parts.find(p => p.type === 'minute').value);
    return new Date(utcGuess - (hour * 60 + minute) * 60 * 1000);
}

function addDays(dayKey, days) {
    const [y, m, d] = dayKey.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function daysBetween(fromKey, toKey) {
    const [a, b] = [fromKey, toKey].map(key => { const [y, m, d] = key.split('-').map(Number); return Date.UTC(y, m - 1, d); });
    return Math.round((b - a) / DAY_MS);
}

function msUntilNextParisMidnight(now = new Date()) {
    const next = parisMidnight(addDays(parisDayKey(now), 1));
    return Math.max(1000, next.getTime() - now.getTime() + 5000);
}

function createDailyMarketScheduler({ io, mongoose, City, Stock, Post, SystemState, getEnrichedStocks, applyStockValueChange }) {
    let running = false;
    let midnightTimer = null;

    async function runDay(dayKey) {
        const end = parisMidnight(dayKey);
        const start = new Date(end.getTime() - DAY_MS);
        const [stocks, cities, articles] = await Promise.all([
            Stock.find().select('_id companyName charId headquarters currentValue history').lean(),
            City.find().select('_id name baseEDC historyEDC').lean(),
            Post.find({ isArticle: true, linkedStockId: { $nin: [null, ''] }, timestamp: { $gte: start, $lt: end } })
                .select('linkedStockId marketImpact isSponsored').limit(1000).lean()
        ]);

        const articlesByStock = new Map();
        for (const article of articles) {
            const key = String(article.linkedStockId);
            if (!articlesByStock.has(key)) articlesByStock.set(key, []);
            articlesByStock.get(key).push(article);
        }

        const stockOps = [];
        const stockChanges = [];
        const pctsByCity = new Map();
        for (const stock of stocks) {
            const oldValue = Number(stock.currentValue) || 0;
            if (oldValue <= 0) continue;
            const pct = computeStockDailyPct(stock, articlesByStock.get(String(stock._id)));
            const newValue = Math.max(0, Math.round(oldValue * (1 + pct) * 100) / 100);
            stockOps.push({ updateOne: {
                filter: { _id: stock._id },
                update: { $set: { currentValue: newValue, updatedAt: end }, $push: { history: { $each: [{ value: newValue, date: end }], $slice: -HISTORY_CAP } } }
            } });
            stockChanges.push({ stock, oldValue, newValue });
            const city = matchCityForHeadquarters(stock.headquarters, cities);
            if (city) {
                const key = String(city._id);
                if (!pctsByCity.has(key)) pctsByCity.set(key, []);
                pctsByCity.get(key).push(pct);
            }
        }

        const cityOps = [];
        for (const city of cities) {
            const oldEDC = Number(city.baseEDC) || 0;
            if (oldEDC <= 0) continue;
            const pct = computeCityDailyPct(city, pctsByCity.get(String(city._id)));
            const newEDC = Math.max(0, Math.round(oldEDC * (1 + pct)));
            cityOps.push({ updateOne: {
                filter: { _id: city._id },
                update: { $set: { baseEDC: newEDC, updatedAt: end }, $push: { historyEDC: { $each: [{ value: newEDC, date: end }], $slice: -HISTORY_CAP } } }
            } });
        }

        if (stockOps.length) await Stock.bulkWrite(stockOps, { ordered: false });
        if (cityOps.length) await City.bulkWrite(cityOps, { ordered: false });
        // Répercute sur le capital / chiffre d'affaires des dirigeants (comme les autres variations de cours)
        for (const change of stockChanges) {
            await applyStockValueChange(change.stock, change.oldValue, change.newValue);
        }
        console.log(`[Bourse/EDC] ${dayKey} : ${stockOps.length} cours et ${cityOps.length} EDC mis à jour.`);
    }

    async function tick() {
        if (running || mongoose.connection.readyState !== 1) return;
        running = true;
        try {
            const today = parisDayKey();
            const state = await SystemState.findOne({ key: STATE_KEY }).lean();
            if (!state) {
                // Première mise en service : on démarre au prochain minuit
                await SystemState.create({ key: STATE_KEY, value: today });
                return;
            }
            if (!state.value || state.value >= today) return;
            // Réservation atomique : une seule exécution même si deux instances tournent
            const claimed = await SystemState.findOneAndUpdate(
                { key: STATE_KEY, value: state.value },
                { $set: { value: today, updatedAt: new Date() } }
            );
            if (!claimed) return;
            const missed = Math.min(MAX_CATCH_UP_DAYS, Math.max(1, daysBetween(state.value, today)));
            for (let i = missed - 1; i >= 0; i--) await runDay(addDays(today, -i));
            io.emit('stocks_updated', await getEnrichedStocks());
            io.emit('cities_data', await City.find().sort({ archipel: 1, name: 1 }).lean());
        } catch (error) {
            console.error('Erreur mise à jour quotidienne Bourse/EDC :', error && error.message);
        } finally {
            running = false;
        }
    }

    function scheduleMidnight() {
        clearTimeout(midnightTimer);
        midnightTimer = setTimeout(async () => { await tick(); scheduleMidnight(); }, msUntilNextParisMidnight());
        if (midnightTimer.unref) midnightTimer.unref();
    }

    function start() {
        setTimeout(tick, 15 * 1000); // rattrapage au démarrage / au réveil du serveur
        scheduleMidnight();
        const fallback = setInterval(tick, 15 * 60 * 1000); // filet de sécurité (changement d'heure, mise en veille)
        if (fallback.unref) fallback.unref();
    }

    return { start, tick };
}

module.exports = {
    createDailyMarketScheduler,
    // exportés pour les tests
    matchCityForHeadquarters, computeStockDailyPct, computeCityDailyPct, momentumScore, newsScore,
    parisDayKey, parisMidnight, addDays, daysBetween, msUntilNextParisMidnight, MAX_DAILY_PCT
};
