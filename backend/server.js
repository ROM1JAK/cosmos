const express = require('express');
const path = require('path');
const app = express();
const http = require('http').createServer(app);
const mongoose = require('mongoose');
const { resumePendingMigrations } = require('./secretCodeRotation');

const FRONTEND_URL = process.env.FRONTEND_URL;
const allowedOrigins = [
	FRONTEND_URL,
	'http://localhost:3000',
	'http://127.0.0.1:3000'
].filter(Boolean);

const io = require('socket.io')(http, {
	maxHttpBufferSize: 10e6,
	cors: {
		origin(origin, callback) {
			if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
			return callback(new Error('Origin non autorisee par Socket.IO'));
		},
		methods: ['GET', 'POST'],
		credentials: true
	}
});

// En-tetes de securite (equivalent minimal de helmet, sans dependance).
// X-Frame-Options SAMEORIGIN : les cartes (assets/maps/*.html) sont chargees en iframe depuis la meme origine.
app.disable('x-powered-by');
app.use((_req, res, next) => {
	res.setHeader('X-Content-Type-Options', 'nosniff');
	res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
	res.setHeader('X-Frame-Options', 'SAMEORIGIN');
	next();
});

// Cache statique : les fichiers ne sont pas versionnes (pas de hash dans les noms), donc JS/CSS
// gardent un cache court revalide par ETag ; images plus longtemps ; index.html toujours revalide.
const STATIC_LONG_CACHE = /\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf|mp3|mp4|webm)$/i;
app.use(express.static(path.join(__dirname, '../frontend'), {
	etag: true,
	lastModified: true,
	setHeaders(res, filePath) {
		if (/\.html?$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
		else if (STATIC_LONG_CACHE.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=604800');
		else res.setHeader('Cache-Control', 'public, max-age=3600');
	}
}));
app.get('/health', (_req, res) => res.status(200).json({ ok: true }));
app.get('/api/ping', (_req, res) => {
	res.status(200).json({
		ok: true,
		service: 'cosmos-api',
		timestamp: new Date().toISOString(),
		uptimeSeconds: Math.round(process.uptime()),
		mongoReadyState: mongoose.connection.readyState
	});
});

// CONFIGURATION
const DEFAULT_ADMIN_CODE = 'ADMIN';
const ADMIN_CODE = (typeof process.env.ADMIN_CODE === 'string' && process.env.ADMIN_CODE.trim())
	? process.env.ADMIN_CODE.trim()
	: DEFAULT_ADMIN_CODE;
// Le code admin par defaut est public : l'elevation admin est desactivee tant que ADMIN_CODE n'est pas defini
const ADMIN_ELEVATION_ENABLED = ADMIN_CODE !== DEFAULT_ADMIN_CODE;
if (!ADMIN_ELEVATION_ENABLED) {
	console.warn('ATTENTION : variable ADMIN_CODE absente : elevation admin desactivee (les comptes deja admin restent admin). Definissez ADMIN_CODE pour l\'activer.');
}
const mongoURI = process.env.MONGO_URI;

// Mongoose 6 : comportement explicite (evite l'avertissement de depreciation de Mongoose 7)
mongoose.set('strictQuery', true);

// Filet de securite : une promesse rejetee non geree ne doit jamais faire tomber le serveur (Node >= 15)
process.on('unhandledRejection', (reason) => {
	console.error('Promesse rejetee non geree:', reason);
});

if (!mongoURI) console.error('ERREUR : Variable MONGO_URI manquante.');
else mongoose.connect(mongoURI)
	.then(() => console.log('Connecte a MongoDB.'))
	.catch(err => console.error('Erreur MongoDB:', err));

// --- MODELES ---
const User = require('./models/User');
const Character = require('./models/Character');
const Alert = require('./models/Alert');
const Message = require('./models/Message');
const MessageArchive = require('./models/MessageArchive');
const Room = require('./models/Room');
const Post = require('./models/Post');
const OmbraMessage = require('./models/OmbraMessage');
const Event = require('./models/Event');
const Notification = require('./models/Notification');
const AdminLog = require('./models/AdminLog');

// ========== [CITES] ==========
const City = require('./models/City');
const CityRelation = require('./models/CityRelation');
const PartyRelation = require('./models/PartyRelation');
const MixedRelation = require('./models/MixedRelation');
const MapMarker = require('./models/MapMarker');
const MapOverlay = require('./models/MapOverlay');

// ========== [BOURSE] ==========
const Stock = require('./models/Stock');
const TensionSnapshot = require('./models/TensionSnapshot');
const SystemState = require('./models/SystemState');
const { createDailyMarketScheduler } = require('./dailyMarket');

// ========== [WIKI] ==========
const WikiPage = require('./models/WikiPage');
const initSocketHandlers = require('./socketHandler');
const { createIdentityService } = require('./identity');

// Identite publique : toute emission Socket.IO est filtree (code secret -> id public, champs sensibles retires)
const identity = createIdentityService({ User });
identity.installEmitFilter(io, require('socket.io').Socket);
identity.startAutoRefresh(mongoose);

const MESSAGE_ARCHIVE_AFTER_DAYS = Math.max(1, Number(process.env.MESSAGE_ARCHIVE_AFTER_DAYS || 45));
const MESSAGE_ARCHIVE_BATCH_SIZE = Math.max(100, Number(process.env.MESSAGE_ARCHIVE_BATCH_SIZE || 500));
const MESSAGE_ARCHIVE_INTERVAL_MS = Math.max(60 * 60 * 1000, Number(process.env.MESSAGE_ARCHIVE_INTERVAL_MS || 6 * 60 * 60 * 1000));
const MESSAGE_ARCHIVE_PAGE_SIZE = Math.max(20, Number(process.env.MESSAGE_ARCHIVE_PAGE_SIZE || 50));
const FEED_POST_MAX_VISIBLE = 10;
const FEED_POST_MAX_AGE_DAYS = 7;

const CITIES_SEED = [
	{ name: 'Aguerta', archipel: 'Archipel Pacifique' },
	{ name: 'Arva', archipel: 'Archipel Pacifique' },
	{ name: 'Aurion', archipel: 'Archipel Pacifique' },
	{ name: 'Cellum', archipel: 'Archipel Pacifique' },
	{ name: 'Elvita', archipel: 'Archipel Pacifique' },
	{ name: 'Hoross', archipel: 'Archipel Pacifique' },
	{ name: 'Kama', archipel: 'Archipel Pacifique' },
	{ name: 'Lesetha', archipel: 'Archipel Pacifique' },
	{ name: 'Ofarno', archipel: 'Archipel Pacifique' },
	{ name: 'Orchadia', archipel: 'Archipel Pacifique' },
	{ name: 'Otima', archipel: 'Archipel Pacifique' },
	{ name: 'Qruving', archipel: 'Archipel Pacifique' },
	{ name: 'Shamballa', archipel: 'Archipel Pacifique' },
	{ name: 'Sioonok', archipel: 'Archipel Pacifique' },
	{ name: 'Tellos', archipel: 'Archipel Pacifique' },
	{ name: 'Tesmond', archipel: 'Archipel Pacifique' },
	{ name: 'Utopia', archipel: 'Archipel Pacifique' },
	{ name: 'Worford', archipel: 'Archipel Pacifique' },
	{ name: 'Burtharb', archipel: 'Ancienne Archipel' },
	{ name: 'Buswax', archipel: 'Ancienne Archipel' },
	{ name: 'Hertford', archipel: 'Ancienne Archipel' },
	{ name: 'Horsmouthia', archipel: 'Ancienne Archipel' },
	{ name: 'Panviles', archipel: 'Ancienne Archipel' },
	{ name: 'Alburg', archipel: 'Archipel Sableuse' },
	{ name: 'Bambeween', archipel: 'Archipel Sableuse' },
	{ name: 'Bireland', archipel: 'Archipel Sableuse' },
	{ name: 'Kirchia', archipel: 'Archipel Sableuse' },
	{ name: 'Pagoas Sud', archipel: 'Archipel Sableuse' },
	{ name: 'Pagoas Nord', archipel: 'Archipel Sableuse' },
];

async function getRecentMessages(query, limit = 200) {
	const messages = await Message.find(query).sort({ timestamp: -1 }).limit(limit).lean();
	return messages.reverse();
}

async function getMessagePage(query, page = 0, pageSize = 20) {
	const safePage = Math.max(0, Number(page) || 0);
	const safePageSize = Math.max(1, Math.min(100, Number(pageSize) || 20));
	const [items, total] = await Promise.all([
		Message.find(query)
			.sort({ timestamp: -1 })
			.skip(safePage * safePageSize)
			.limit(safePageSize)
			.lean(),
		Message.countDocuments(query)
	]);

	return {
		items: items.reverse(),
		total,
		page: safePage,
		pageSize: safePageSize,
		hasMore: (safePage + 1) * safePageSize < total
	};
}

async function getLatestCharConversations(Model, myCharIds) {
	if (!myCharIds || !myCharIds.length) return [];
	const normalizedCharIds = myCharIds.map(String);
	return Model.aggregate([
		{
			$match: {
				isCharDm: true,
				$or: [
					{ senderCharId: { $in: normalizedCharIds } },
					{ targetCharId: { $in: normalizedCharIds } }
				]
			}
		},
		{
			$addFields: {
				myCharId: {
					$cond: [
						{ $in: ['$senderCharId', normalizedCharIds] },
						'$senderCharId',
						'$targetCharId'
					]
				},
				otherCharId: {
					$cond: [
						{ $in: ['$senderCharId', normalizedCharIds] },
						'$targetCharId',
						'$senderCharId'
					]
				},
				otherNameSnapshot: {
					$cond: [
						{ $in: ['$senderCharId', normalizedCharIds] },
						'$targetName',
						'$senderName'
					]
				},
				otherOwnerIdSnapshot: {
					$cond: [
						{ $in: ['$senderCharId', normalizedCharIds] },
						'$targetOwnerId',
						'$ownerId'
					]
				}
			}
		},
		{ $sort: { timestamp: -1 } },
		{
			$group: {
				_id: { myCharId: '$myCharId', otherCharId: '$otherCharId' },
				myCharId: { $first: '$myCharId' },
				otherCharId: { $first: '$otherCharId' },
				otherName: { $first: '$otherNameSnapshot' },
				otherOwnerId: { $first: '$otherOwnerIdSnapshot' },
				lastDate: { $first: '$timestamp' },
				lastContent: { $first: '$content' }
			}
		},
		{ $sort: { lastDate: -1 } }
	]);
}

async function getArchivedCharDmPage(senderCharId, targetCharId, page = 0, pageSize = MESSAGE_ARCHIVE_PAGE_SIZE) {
	const roomId = `char_dm_${[senderCharId, targetCharId].sort().join('_')}`;
	const safePage = Math.max(0, Number(page) || 0);
	const safePageSize = Math.max(20, Math.min(100, Number(pageSize) || MESSAGE_ARCHIVE_PAGE_SIZE));
	const query = { roomId, isCharDm: true };
	const [items, total] = await Promise.all([
		MessageArchive.find(query)
			.sort({ timestamp: -1 })
			.skip(safePage * safePageSize)
			.limit(safePageSize)
			.lean(),
		MessageArchive.countDocuments(query)
	]);

	return {
		roomId,
		items: items.reverse(),
		total,
		page: safePage,
		pageSize: safePageSize,
		hasMore: (safePage + 1) * safePageSize < total
	};
}

function mergeMessagesByTimestampDesc(left, right) {
	const merged = [];
	let leftIndex = 0;
	let rightIndex = 0;

	while (leftIndex < left.length && rightIndex < right.length) {
		const leftTime = new Date(left[leftIndex].timestamp || 0).getTime();
		const rightTime = new Date(right[rightIndex].timestamp || 0).getTime();
		if (leftTime >= rightTime) {
			merged.push(left[leftIndex]);
			leftIndex += 1;
		} else {
			merged.push(right[rightIndex]);
			rightIndex += 1;
		}
	}

	while (leftIndex < left.length) {
		merged.push(left[leftIndex]);
		leftIndex += 1;
	}

	while (rightIndex < right.length) {
		merged.push(right[rightIndex]);
		rightIndex += 1;
	}

	return merged;
}

let messageArchiveInProgress = false;

const BOURSE_LOG_ACTION_TYPES = [
	'stock_created',
	'stock_updated',
	'stock_trend_applied',
	'stock_custom_applied',
	'stock_deleted',
	'stock_history_reset',
	'trading_day_advanced',
	'company_revenue_set',
	'company_updated'
];

async function archiveOldMessages() {
	if (messageArchiveInProgress) return;

	messageArchiveInProgress = true;
	try {
		const cutoff = new Date(Date.now() - (MESSAGE_ARCHIVE_AFTER_DAYS * 24 * 60 * 60 * 1000));
		let archivedCount = 0;

		while (true) {
			const oldMessages = await Message.find({ timestamp: { $lt: cutoff } })
				.sort({ timestamp: 1 })
				.limit(MESSAGE_ARCHIVE_BATCH_SIZE)
				.lean();

			if (!oldMessages.length) break;

			const archiveStamp = new Date();
			const archiveOperations = oldMessages.map(({ _id, ...message }) => ({
				updateOne: {
					filter: { originalMessageId: String(_id) },
					update: {
						$setOnInsert: {
							...message,
							originalMessageId: String(_id),
							archivedAt: archiveStamp
						}
					},
					upsert: true
				}
			}));

			await MessageArchive.bulkWrite(archiveOperations, { ordered: false });
			await Message.deleteMany({ _id: { $in: oldMessages.map(message => message._id) } });
			archivedCount += oldMessages.length;

			if (oldMessages.length < MESSAGE_ARCHIVE_BATCH_SIZE) break;
		}

		if (archivedCount > 0) {
			console.log(`[messages] ${archivedCount} message(s) archives avant ${cutoff.toISOString()}`);
		}
	} catch (error) {
		console.error('Erreur archivage messages:', error);
	} finally {
		messageArchiveInProgress = false;
	}
}

async function purgeBourseAdminLogs() {
	await AdminLog.deleteMany({
		$or: [
			{ timelineType: 'market' },
			{ actionType: { $in: BOURSE_LOG_ACTION_TYPES } },
			{ 'meta.redirectView': 'bourse' }
		]
	});
}

mongoose.connection.once('open', async () => {
	try {
		await Message.createIndexes();
		await MessageArchive.createIndexes();
		await purgeBourseAdminLogs();
	} catch (error) {
		console.error('Erreur lors de la creation des index de messages:', error);
	}

	setTimeout(() => { archiveOldMessages(); }, 10 * 1000);
	setInterval(() => { archiveOldMessages(); }, MESSAGE_ARCHIVE_INTERVAL_MS);

	// Bourse + EDC : mise à jour automatique chaque jour à 00h00 (heure de Paris), ±0,1 % max
	createDailyMarketScheduler({ io, mongoose, City, Stock, Post, SystemState, getEnrichedStocks, applyStockValueChange }).start();

	try {
		// Une seule requete au lieu d'un findOne par cite
		const existingCities = await City.find({ name: { $in: CITIES_SEED.map(c => c.name) } }).select('name').lean();
		const existingNames = new Set(existingCities.map(c => c.name));
		const missing = CITIES_SEED
			.filter(c => !existingNames.has(c.name))
			.map(c => ({ ...c, baseEDC: 1000000000000, historyEDC: [{ value: 1000000000000 }] }));
		if (missing.length) await City.insertMany(missing, { ordered: false });
	} catch (error) {
		console.error('Erreur lors de l\'initialisation des cites:', error);
	}
});

let onlineUsers = {};

async function applyStockValueChange(stock, oldValue, newValue) {
	if (!stock.charId || !oldValue || oldValue === newValue) return;
	const pct = (newValue - oldValue) / oldValue;
	if (Math.abs(pct) < 0.00001) return;
	const amplifiedPct = pct;
	try {
		if (!mongoose.Types.ObjectId.isValid(String(stock.charId))) return;
		const char = await Character.findById(stock.charId);
		if (!char) return;
		let changed = false;
		if ((char.capital || 0) > 0) {
			char.capital = Math.round(char.capital * (1 + amplifiedPct) * 100) / 100;
			changed = true;
		}
		if (char.companies && char.companies.length > 0) {
			char.companies.forEach(co => {
				if (co.name === stock.companyName && (co.revenue || 0) > 0) {
					co.revenue = Math.round(co.revenue * (1 + amplifiedPct) * 100) / 100;
					changed = true;
				}
			});
		}
		if (changed) {
			char.markModified('companies');
			await char.save();
			io.emit('char_updated', char.toObject());
		}
	} catch (e) {
		console.error('applyStockValueChange error:', e);
	}
}

async function getEnrichedStocks() {
	const stocks = await Stock.find().sort({ companyName: 1 });
	const charIds = [...new Set(stocks.filter(s => s.charId).map(s => String(s.charId)))];
	if (!charIds.length) return stocks.map(s => s.toObject());
	const chars = await Character.find({ _id: { $in: charIds.filter(id => mongoose.Types.ObjectId.isValid(id)) } }).select('_id companies capital').lean();
	const charMap = {};
	chars.forEach(c => { charMap[String(c._id)] = c; });
	return stocks.map(s => {
		const obj = s.toObject();
		const char = charMap[String(s.charId)];
		if (char) {
			const co = (char.companies || []).find(c => c.name === s.companyName);
			obj.revenue = co ? (co.revenue || 0) : 0;
			obj.capital = char.capital || 0;
		} else {
			obj.revenue = 0;
		}
		return obj;
	});
}

async function syncCharacterStocksWithCompanies(char, previousCompanies = []) {
	if (!char?._id) return;
	const charId = String(char._id);
	const currentCompanies = Array.isArray(char.companies) ? char.companies : [];
	const currentByName = new Map(
		currentCompanies
			.filter(company => company?.name)
			.map(company => [String(company.name), company])
	);
	const stocks = await Stock.find({ charId });

	for (const stock of stocks) {
		let targetCompany = currentByName.get(String(stock.companyName || ''));
		if (!targetCompany) {
			const previousIndex = previousCompanies.findIndex(company => String(company?.name || '') === String(stock.companyName || ''));
			if (previousIndex >= 0 && currentCompanies[previousIndex]?.name) {
				targetCompany = currentCompanies[previousIndex];
			}
		}

		if (!targetCompany) {
			await Stock.deleteOne({ _id: stock._id });
			continue;
		}

		stock.charName = char.name || stock.charName;
		stock.charColor = char.color || stock.charColor;
		stock.companyName = targetCompany.name || stock.companyName;
		stock.companyLogo = targetCompany.logo || '';
		stock.description = targetCompany.description || '';
		stock.headquarters = targetCompany.headquarters || null;
		stock.updatedAt = new Date();
		await stock.save();
	}
}

async function syncCharacterCompanyFromStock(stock, previousCompanyName = null) {
	if (!stock?.charId || !mongoose.Types.ObjectId.isValid(String(stock.charId))) return null;
	const char = await Character.findById(stock.charId);
	if (!char || !Array.isArray(char.companies) || !char.companies.length) return null;
	const matchNames = [previousCompanyName, stock.companyName].filter(Boolean).map(String);
	const companyIndex = char.companies.findIndex(company => matchNames.includes(String(company?.name || '')));
	if (companyIndex < 0) return null;

	char.companies[companyIndex].name = stock.companyName || char.companies[companyIndex].name;
	char.companies[companyIndex].logo = stock.companyLogo || '';
	char.companies[companyIndex].description = stock.description || '';
	char.companies[companyIndex].headquarters = stock.headquarters || null;
	char.markModified('companies');
	await char.save();
	return char;
}

function getOwnerRoom(ownerId) {
	return `owner:${String(ownerId)}`;
}

function broadcastUserList() {
	const uniqueNames = [...new Set(Object.values(onlineUsers))];
	io.emit('update_user_list', uniqueNames);
}

async function createNotification(targetId, type, content, fromName, redirectView = null, redirectData = null) {
	if (!targetId || targetId === ADMIN_CODE) return;
	const notif = new Notification({ targetOwnerId: targetId, type, content, fromName, redirectView, redirectData });
	await notif.save();
	// Envoi cible : seules les sockets du destinataire (room rejointe au login) recoivent la notif,
	// au lieu de diffuser toutes les notifications a tous les clients.
	io.to(getOwnerRoom(targetId)).emit('notification_dispatch', notif);
}

async function getSocketUser(socket) {
	const username = onlineUsers[socket?.id];
	if (!username || typeof username !== 'string') return null;
	return User.findOne({ username });
}

async function emitToAdmins(eventName, payload) {
	const onlineNames = [...new Set(Object.values(onlineUsers).filter(Boolean))];
	if (!onlineNames.length) return;
	const admins = await User.find({ username: { $in: onlineNames }, isAdmin: true }).select('username').lean();
	const adminNames = new Set(admins.map(user => user.username));
	Object.entries(onlineUsers).forEach(([socketId, username]) => {
		if (adminNames.has(username)) io.to(socketId).emit(eventName, payload);
	});
}

function extractArticleTitle(content = '') {
	const titleMatch = content.match(/^\[TITRE\](.*?)\[\/TITRE\]\n?([\s\S]*)/);
	if (titleMatch) return titleMatch[1].trim();
	return content.split(/\s+/).slice(0, 10).join(' ').trim();
}

function extractTextPreview(text = '', length = 120) {
	return String(text).replace(/\[TITRE\].*?\[\/TITRE\]\n?/g, '').replace(/\s+/g, ' ').trim().slice(0, length);
}

function getObjectDate(value) {
	if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
	if (typeof value === 'string' && value.length >= 8) {
		const timestamp = parseInt(value.slice(0, 8), 16);
		if (!Number.isNaN(timestamp)) return new Date(timestamp * 1000);
	}
	return new Date();
}

function parseCompactCountValue(value) {
	if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.floor(value));
	const rawValue = String(value || '').trim().toLowerCase();
	if (!rawValue) return NaN;
	const compact = rawValue.replace(/\s+/g, '');
	if (/^\d+(?:[.,]\d+)?$/.test(compact)) return Math.max(0, Math.floor(Number(compact.replace(',', '.'))));
	const factors = { k: 1e3, m: 1e6, b: 1e9 };
	const matches = compact.match(/\d+(?:[.,]\d+)?[kmb]?/g);
	if (!matches || matches.join('') !== compact) return NaN;
	const total = matches.reduce((sum, token) => {
		const match = token.match(/^(\d+(?:[.,]\d+)?)([kmb])?$/);
		if (!match) return NaN;
		const amount = Number(match[1].replace(',', '.'));
		if (!Number.isFinite(amount)) return NaN;
		return sum + (amount * (factors[match[2]] || 1));
	}, 0);
	return Number.isFinite(total) ? Math.max(0, Math.floor(total)) : NaN;
}

function formatCompactCountLabel(value) {
	const safeValue = Math.max(0, Number(value) || 0);
	if (safeValue < 1000) return String(Math.floor(safeValue));
	const units = [
		{ suffix: 'B', value: 1e9 },
		{ suffix: 'M', value: 1e6 },
		{ suffix: 'K', value: 1e3 }
	];
	for (const unit of units) {
		if (safeValue >= unit.value) {
			const scaled = safeValue / unit.value;
			const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 1;
			return `${scaled.toFixed(digits).replace(/\.0$/, '')}${unit.suffix}`;
		}
	}
	return String(Math.floor(safeValue));
}

function getStoredCountLabel(rawValue, fallbackValue = 0) {
	const stored = String(rawValue || '').trim();
	if (stored) return stored;
	return formatCompactCountLabel(fallbackValue);
}

function getStoredCountValue(rawValue, fallbackValue = 0) {
	const parsed = parseCompactCountValue(rawValue);
	return Number.isFinite(parsed) ? parsed : Math.max(0, Number(fallbackValue) || 0);
}

function buildAutoLikeCountDisplay(authorChar = null, postData = {}) {
	const followerBase = getStoredCountValue(authorChar?.followerCountDisplay, Array.isArray(authorChar?.followers) ? authorChar.followers.length : 0);
	if (followerBase <= 0) return '';

	const content = String(postData?.content || '').trim();
	const contentSize = content.length;
	const hasMedia = !!postData?.mediaUrl;
	const hasPoll = !!postData?.poll?.question;
	const hasCompanyLink = !!postData?.linkedCompanyName || !!postData?.linkedStockId;
	const isOfficial = !!authorChar?.isOfficial;
	const companyCount = Array.isArray(authorChar?.companies) ? authorChar.companies.length : 0;
	const normalizedRole = String(authorChar?.role || '').toLowerCase();

	let baseRate = 0.18;
	if (postData?.isBreakingNews) baseRate = 0.3;
	else if (postData?.isSponsored) baseRate = 0.11;
	else if (postData?.isAnonymous) baseRate = 0.16;

	let statusBoost = 0;
	if (isOfficial) statusBoost += 0.06;
	if (/president|premier|ministre|gouvern|maire|depute|senat/.test(normalizedRole)) statusBoost += 0.04;
	if (/journal|reporter|media|presse/.test(normalizedRole)) statusBoost += 0.03;
	if (companyCount > 0) statusBoost += Math.min(0.03, companyCount * 0.01);

	let contentBoost = 0;
	if (contentSize >= 40 && contentSize < 140) contentBoost += 0.01;
	else if (contentSize >= 140 && contentSize < 320) contentBoost += 0.03;
	else if (contentSize >= 320 && contentSize < 900) contentBoost += 0.05;
	else if (contentSize >= 900) contentBoost += 0.07;

	if (hasMedia) contentBoost += 0.03;
	if (hasPoll) contentBoost += 0.04;
	if (hasCompanyLink && !postData?.isSponsored) contentBoost += 0.015;

	const signatureSource = `${authorChar?.name || ''}|${postData?.authorName || ''}|${content.slice(0, 180)}|${postData?.mediaType || ''}|${postData?.isBreakingNews ? 'breaking' : ''}|${postData?.isSponsored ? 'sponsored' : ''}`;
	const signature = Array.from(signatureSource).reduce((sum, char, index) => sum + (char.charCodeAt(0) * (index + 1)), 0);
	const variation = (((signature % 17) - 8) / 1000) + ((signature % 9) / 1000);

	const finalRate = Math.max(0.02, baseRate + statusBoost + contentBoost + variation);
	const estimatedLikes = Math.max(1, Math.round(followerBase * finalRate));
	return formatCompactCountLabel(estimatedLikes);
}

function sanitizePostAuthorLabel(value) {
	const label = String(value || '').trim();
	return /^(auteur|auteur inconnu)$/i.test(label) ? '' : label;
}

function buildDisplayPost(post, authorChar = null, authorMap = null) {
	const displayPost = post.toObject ? post.toObject() : { ...post };
	if (!displayPost.isAnonymous) {
		displayPost.authorName = sanitizePostAuthorLabel(displayPost.authorName) || authorChar?.name || '';
		displayPost.authorAvatar = displayPost.authorAvatar || authorChar?.avatar || '';
		displayPost.authorRole = displayPost.authorRole || authorChar?.role || '';
		displayPost.authorColor = displayPost.authorColor || authorChar?.color || 'white';
		displayPost.partyName = displayPost.partyName || authorChar?.partyName || '';
		displayPost.partyLogo = displayPost.partyLogo || authorChar?.partyLogo || '';
	}
	if (displayPost.isAnonymous) {
		displayPost.authorName = 'Source Anonyme';
		displayPost.authorAvatar = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect fill='%23383a40' width='100' height='100'/%3E%3Ctext x='50' y='55' font-size='50' fill='%23666' text-anchor='middle' dominant-baseline='middle'%3E%3F%3C/text%3E%3C/svg%3E";
		displayPost.authorRole = 'Leak';
	}
	if (displayPost.quotedPost && !displayPost.quotedPost.isAnonymous && authorMap) {
		const quotedAuthor = authorMap.get(String(displayPost.quotedPost.authorCharId || ''));
		displayPost.quotedPost.authorName = sanitizePostAuthorLabel(displayPost.quotedPost.authorName) || quotedAuthor?.name || '';
		displayPost.quotedPost.authorAvatar = displayPost.quotedPost.authorAvatar || quotedAuthor?.avatar || '';
		displayPost.quotedPost.authorRole = displayPost.quotedPost.authorRole || quotedAuthor?.role || '';
		displayPost.quotedPost.authorColor = displayPost.quotedPost.authorColor || quotedAuthor?.color || 'white';
		displayPost.quotedPost.partyName = displayPost.quotedPost.partyName || quotedAuthor?.partyName || '';
		displayPost.quotedPost.partyLogo = displayPost.quotedPost.partyLogo || quotedAuthor?.partyLogo || '';
	}
	displayPost.authorIsOfficial = !!authorChar?.isOfficial;
	displayPost.authorFollowers = Array.isArray(authorChar?.followers) ? authorChar.followers : [];
	displayPost.authorFollowerCountDisplay = authorChar?.followerCountDisplay || '';
	displayPost.authorFollowerCountLabel = getStoredCountLabel(authorChar?.followerCountDisplay, displayPost.authorFollowers.length);
	displayPost.authorFollowerCountValue = getStoredCountValue(authorChar?.followerCountDisplay, displayPost.authorFollowers.length);
	const liveLikeCount = Array.isArray(displayPost.likes) ? displayPost.likes.length : 0;
	const storedLikeBase = getStoredCountValue(displayPost.likeCountDisplay, 0);
	displayPost.likeCountValue = Math.max(0, storedLikeBase + liveLikeCount);
	displayPost.likeCountLabel = formatCompactCountLabel(displayPost.likeCountValue);
	displayPost.authorCompanyNames = Array.isArray(authorChar?.companies) ? authorChar.companies.map(company => company.name).filter(Boolean) : [];
	return displayPost;
}

async function enrichPostsForDisplay(posts) {
	const authorIds = [...new Set(posts.flatMap(post => [String(post.authorCharId || ''), String(post.quotedPost?.authorCharId || '')]).filter(Boolean))];
	const authorMap = new Map();
	if (authorIds.length) {
		const validAuthorIds = authorIds.filter(id => mongoose.Types.ObjectId.isValid(id));
		const authors = validAuthorIds.length
			? await Character.find({ _id: { $in: validAuthorIds } }).select('_id name avatar role color partyName partyLogo isOfficial followers followerCountDisplay companies').lean()
			: [];
		authors.forEach(author => authorMap.set(String(author._id), author));
	}
	return posts.map(post => buildDisplayPost(post, authorMap.get(String(post.authorCharId || '')), authorMap));
}

async function getFeedPosts(limit = 50) {
	const safeLimit = Math.max(1, Math.min(FEED_POST_MAX_VISIBLE, Number(limit) || FEED_POST_MAX_VISIBLE));
	const cutoffDate = new Date(Date.now() - (FEED_POST_MAX_AGE_DAYS * 24 * 60 * 60 * 1000));
	const posts = await Post.find({
		isArticle: { $ne: true },
		isLiveNews: { $ne: true },
		timestamp: { $gte: cutoffDate }
	}).sort({ timestamp: -1 }).limit(safeLimit);
	return enrichPostsForDisplay(posts);
}

async function getRecentAdminLogs(limit = 18) {
	return AdminLog.find({ timelineType: { $ne: 'market' } }).sort({ createdAt: -1 }).limit(limit);
}

async function broadcastAdminLogs() {
	await emitToAdmins('admin_logs_data', await getRecentAdminLogs());
}

const COSMOS_TENSION_BASELINE = 12;
const COSMOS_TENSION_POST_WINDOW_DAYS = 7;
const COSMOS_TENSION_EVENT_WINDOW_DAYS = 10;
const COSMOS_TENSION_LOG_WINDOW_DAYS = 5;
const JOURNALIST_ROLE_PATTERN = /journaliste|presse/i;
const CONFLICT_EVENT_PATTERN = /guerre|conflit|attaque|offensive|insurrection|blocus|sanction|crise|tension|embargo|mobilisation|rupture|emeute|émeute|coup d'?etat|attentat|bombard/i;

const COSMOS_DIPLOMACY_STATUS_WEIGHTS = {
	allie: -6,
	pacte_defensif: -5,
	axe_economique: -4,
	coalition_gouvernementale: -4,
	coalition_electorale: -3,
	soutien_strategique: -2,
	pacte_non_agression: -4,
	partenariat: -2,
	neutre: 0,
	observateur: 1,
	tension: 8,
	opposition_parlementaire: 4,
	rivalite_electorale: 5,
	rivalite_ideologique: 6,
	sanction: 10,
	guerre_commerciale: 11,
	blocus: 14,
	hostile: 16,
	contentieux_territorial: 15,
	conflit_froid: 18,
	insurrection_proxy: 19,
	guerre: 24
};

const COSMOS_DIPLOMACY_CONTEXT_WEIGHTS = {
	general: 0,
	pacte_defensif: -1,
	axe_economique: -1,
	coalition_gouvernementale: -1,
	coalition_electorale: 0,
	soutien_strategique: 1,
	mediation: -2,
	opposition_parlementaire: 2,
	rivalite_electorale: 2,
	rivalite_ideologique: 3,
	guerre_commerciale: 4,
	contentieux_territorial: 5,
	insurrection_proxy: 6
};

function clampNumber(value, min, max) {
	return Math.max(min, Math.min(max, value));
}

function normalizeToPercent(value, min, max) {
	if (max <= min) return 0;
	return clampNumber(((value - min) / (max - min)) * 100, 0, 100);
}

function getCosmosTensionLevel(value) {
	if (value >= 85) return { key: 'critical', label: 'Pre-conflit', riskLabel: 'Risque de conflit extreme' };
	if (value >= 65) return { key: 'high', label: 'Tres tendu', riskLabel: 'Risque de conflit eleve' };
	if (value >= 45) return { key: 'elevated', label: 'Sous pression', riskLabel: 'Risque de conflit accru' };
	if (value >= 25) return { key: 'guarded', label: 'Vigilance', riskLabel: 'Situation a surveiller' };
	return { key: 'low', label: 'Relativement calme', riskLabel: 'Risque de conflit faible' };
}

function getDiplomacyRelationWeight(status, contextCategory) {
	const statusWeight = COSMOS_DIPLOMACY_STATUS_WEIGHTS[status] || 0;
	const contextWeight = COSMOS_DIPLOMACY_CONTEXT_WEIGHTS[contextCategory] || 0;
	return statusWeight + contextWeight;
}

function buildDiplomacyImpact(baseWeight, participantCount, relationKind) {
	const safeParticipants = Math.max(2, Number(participantCount) || 2);
	if (baseWeight === 0) return 0;

	if (baseWeight > 0) {
		const spread = 1 + Math.min(2.2, (safeParticipants - 2) * (relationKind === 'mixed' ? 0.45 : 0.3));
		const flashpointBonus = relationKind === 'mixed' ? 1.25 : 1;
		return baseWeight * spread * flashpointBonus;
	}

	const stabilitySpread = 1 + Math.min(1.1, (safeParticipants - 2) * 0.18);
	return baseWeight * stabilitySpread;
}

function summarizeDiplomacyRelations(cityRelations, partyRelations, mixedRelations) {
	const allianceBuckets = new Map();
	const records = [];

	cityRelations.forEach(relation => {
		if (relation.allianceGroupKey) {
			const bucketKey = `city:${relation.allianceGroupKey}`;
			if (!allianceBuckets.has(bucketKey)) {
				allianceBuckets.set(bucketKey, {
					relationKind: 'alliance',
					scope: 'city',
					status: relation.status,
					contextCategory: relation.contextCategory,
					members: new Set()
				});
			}
			const bucket = allianceBuckets.get(bucketKey);
			if (relation.cityA) bucket.members.add(String(relation.cityA));
			if (relation.cityB) bucket.members.add(String(relation.cityB));
			return;
		}

		records.push({ relationKind: 'bilateral', status: relation.status, contextCategory: relation.contextCategory, participantCount: 2 });
	});

	partyRelations.forEach(relation => {
		if (relation.allianceGroupKey) {
			const bucketKey = `party:${relation.allianceGroupKey}`;
			if (!allianceBuckets.has(bucketKey)) {
				allianceBuckets.set(bucketKey, {
					relationKind: 'alliance',
					scope: 'party',
					status: relation.status,
					contextCategory: relation.contextCategory,
					members: new Set()
				});
			}
			const bucket = allianceBuckets.get(bucketKey);
			if (relation.partyA?.key) bucket.members.add(String(relation.partyA.key));
			if (relation.partyB?.key) bucket.members.add(String(relation.partyB.key));
			return;
		}

		records.push({ relationKind: 'bilateral', status: relation.status, contextCategory: relation.contextCategory, participantCount: 2 });
	});

	allianceBuckets.forEach(bucket => {
		records.push({
			relationKind: 'alliance',
			status: bucket.status,
			contextCategory: bucket.contextCategory,
			participantCount: bucket.members.size
		});
	});

	mixedRelations.forEach(relation => {
		records.push({
			relationKind: 'mixed',
			status: relation.status,
			contextCategory: relation.contextCategory,
			participantCount: (relation.sourceEntities?.length || 0) + (relation.targetEntity ? 1 : 0)
		});
	});

	return records.map(record => {
		const baseWeight = getDiplomacyRelationWeight(record.status, record.contextCategory);
		const impact = buildDiplomacyImpact(baseWeight, record.participantCount, record.relationKind);
		return {
			...record,
			baseWeight,
			impact
		};
	});
}

async function buildCosmosTension() {
	const now = Date.now();
	const recentPostCutoff = new Date(now - (COSMOS_TENSION_POST_WINDOW_DAYS * 24 * 60 * 60 * 1000));
	const recentEventCutoff = new Date(now - (COSMOS_TENSION_EVENT_WINDOW_DAYS * 24 * 60 * 60 * 1000));
	const recentLogCutoff = new Date(now - (COSMOS_TENSION_LOG_WINDOW_DAYS * 24 * 60 * 60 * 1000));

	const [recentPosts, cityRelations, partyRelations, mixedRelations, activeAlert, recentLogs, recentEvents] = await Promise.all([
		Post.find({ timestamp: { $gte: recentPostCutoff } })
			.select('authorRole isArticle isLiveNews isBreakingNews urgencyLevel isAnonymous journalName timestamp')
			.lean(),
		CityRelation.find().select('status contextCategory allianceGroupKey cityA cityB').lean(),
		PartyRelation.find().select('status contextCategory allianceGroupKey partyA partyB').lean(),
		MixedRelation.find().select('status contextCategory sourceAllianceGroupKey sourceEntities targetEntity').lean(),
		Alert.findOne({ active: true }).sort({ timestamp: -1 }).lean(),
		AdminLog.find({ createdAt: { $gte: recentLogCutoff }, timelineType: { $in: ['alert', 'event', 'article'] } })
			.select('timelineType timelineTone message createdAt')
			.lean(),
		Event.find({ timestamp: { $gte: recentEventCutoff } }).select('evenement timestamp').lean()
	]);

	const diplomacyRecords = summarizeDiplomacyRelations(cityRelations, partyRelations, mixedRelations);
	const hostilePressure = diplomacyRecords.reduce((sum, record) => sum + Math.max(0, record.impact), 0);
	const stabilityPressure = diplomacyRecords.reduce((sum, record) => sum + Math.abs(Math.min(0, record.impact)), 0);
	const hostileRelations = diplomacyRecords.filter(record => record.baseWeight >= 8).length;
	const allianceRelations = diplomacyRecords.filter(record => record.baseWeight <= -2).length;
	const severeFlashpoints = diplomacyRecords.filter(record => record.impact >= 18).length;
	const mixedFlashpoints = diplomacyRecords.filter(record => record.relationKind === 'mixed' && record.impact > 0).length;
	const diplomacyScore = clampNumber(
		Math.round(
			Math.min(24, hostilePressure * 0.85)
			+ Math.min(10, severeFlashpoints * 1.6)
			+ Math.min(8, mixedFlashpoints * 2)
		),
		0,
		42
	);
	const allianceRelief = clampNumber(Math.round(Math.min(14, stabilityPressure * 0.42)), 0, 14);

	const journalistPosts = recentPosts.filter(post => JOURNALIST_ROLE_PATTERN.test(String(post.authorRole || '')) || post.isArticle || post.isLiveNews || post.journalName).length;
	const breakingPosts = recentPosts.filter(post => post.isBreakingNews).length;
	const liveNewsCount = recentPosts.filter(post => post.isLiveNews).length;
	const urgentArticles = recentPosts.filter(post => post.isArticle && ['urgent', 'critique', 'alerte'].includes(String(post.urgencyLevel || '').toLowerCase())).length;
	const anonymousLeaks = recentPosts.filter(post => post.isAnonymous).length;
	const mediaScore = clampNumber(
		Math.round(
			Math.min(12, journalistPosts * 1.2)
			+ Math.min(22, breakingPosts * 6)
			+ Math.min(14, liveNewsCount * 3)
			+ Math.min(10, urgentArticles * 4)
			+ Math.min(6, anonymousLeaks * 1.5)
		),
		0,
		34
	);

	const recentAlertLogs = recentLogs.filter(log => log.timelineType === 'alert' || log.timelineTone === 'alert').length;
	const alertsScore = clampNumber((activeAlert ? 18 : 0) + Math.min(10, recentAlertLogs * 2), 0, 28);

	const conflictEvents = recentEvents.filter(event => CONFLICT_EVENT_PATTERN.test(String(event.evenement || ''))).length;
	const recentEventLogs = recentLogs.filter(log => log.timelineType === 'event').length;
	const eventScore = clampNumber(Math.min(10, conflictEvents * 4) + Math.min(4, recentEventLogs), 0, 14);

	const value = clampNumber(
		COSMOS_TENSION_BASELINE + diplomacyScore + mediaScore + alertsScore + eventScore - allianceRelief,
		0,
		100
	);
	const level = getCosmosTensionLevel(value);
	const factors = [
		{
			key: 'diplomacy',
			label: 'Diplomatie',
			value: diplomacyScore,
			detail: `${hostileRelations} foyers hostiles, ${severeFlashpoints} point(s) chauds majeurs, ${mixedFlashpoints} coalition(s) en conflit direct`
		},
		{
			key: 'media',
			label: 'Pression mediatique',
			value: mediaScore,
			detail: `${journalistPosts} contenus journalistiques recents, ${breakingPosts} breaking news, ${liveNewsCount} directs`
		},
		{
			key: 'alerts',
			label: 'Alertes',
			value: alertsScore,
			detail: activeAlert ? 'Une alerte globale est active' : `${recentAlertLogs} alertes recentes dans la timeline admin`
		},
		{
			key: 'events',
			label: 'Evenements sensibles',
			value: eventScore,
			detail: `${conflictEvents} evenement(s) recent(s) a vocabulaire conflictuel`
		},
		{
			key: 'stability',
			label: 'Stabilite des alliances',
			value: -allianceRelief,
			detail: allianceRelief ? `${allianceRelief} points retires grace aux pactes et alliances` : 'Aucun effet stabilisateur notable'
		}
	];

	return {
		value,
		label: `${value}%`,
		level: level.key,
		levelLabel: level.label,
		riskLabel: level.riskLabel,
		summary: `${level.riskLabel}. Diplomatie ${hostileRelations > allianceRelations ? 'en degradation' : 'encore contenue'} et pression mediatique ${mediaScore >= 20 ? 'forte' : 'mesuree'}.`,
		updatedAt: new Date().toISOString(),
		breakdown: {
			base: COSMOS_TENSION_BASELINE,
			diplomacy: diplomacyScore,
			media: mediaScore,
			alerts: alertsScore,
			events: eventScore,
			stability: -allianceRelief
		},
		stats: {
			cityRelations: cityRelations.length,
			partyRelations: partyRelations.length,
			mixedRelations: mixedRelations.length,
			hostileRelations,
			allianceRelations,
			severeFlashpoints,
			mixedFlashpoints,
			journalistPosts,
			breakingPosts,
			liveNewsCount,
			urgentArticles,
			anonymousLeaks,
			activeAlert: !!activeAlert,
			conflictEvents
		},
		factors
	};
}

// Regroupe les diffusions rapprochees (ex. rafale de posts) en un seul calcul + emit.
// Les appelants n'attendent plus le calcul : erreurs journalisees, jamais propagees.
function createCoalescedBroadcaster(name, task, delayMs = 400) {
	let timer = null;
	return function scheduleBroadcast() {
		if (!timer) {
			timer = setTimeout(async () => {
				timer = null;
				try {
					await task();
				} catch (error) {
					console.error(`Erreur diffusion ${name}:`, error);
				}
			}, delayMs);
		}
		return Promise.resolve();
	};
}

const broadcastCosmosTension = createCoalescedBroadcaster('cosmos_tension', async () => {
	const tension = await buildCosmosTension();
	io.emit('cosmos_tension_data', tension);
	await recordTensionSnapshot(tension);
});

// ---------- Historique de la tension (léger : ~1 point/heure, purgé après 35 jours) ----------
const TENSION_SNAPSHOT_MIN_INTERVAL_MS = 60 * 60 * 1000;
const TENSION_SNAPSHOT_MIN_DELTA = 2;
const TENSION_FACTOR_LABELS = { diplomacy: 'Diplomatie', media: 'Pression médiatique', alerts: 'Alertes', events: 'Événements sensibles', stability: 'Alliances' };
let lastTensionSnapshot = null; // { value, breakdown, at } — un seul objet en mémoire

function describeTensionMove(previousBreakdown, nextBreakdown) {
	if (!previousBreakdown || !nextBreakdown) return '';
	let best = null;
	Object.keys(TENSION_FACTOR_LABELS).forEach(key => {
		const diff = (Number(nextBreakdown[key]) || 0) - (Number(previousBreakdown[key]) || 0);
		if (diff && (!best || Math.abs(diff) > Math.abs(best.diff))) best = { key, diff };
	});
	if (!best) return '';
	return `${TENSION_FACTOR_LABELS[best.key]} ${best.diff > 0 ? '+' : ''}${Math.round(best.diff)}`;
}

async function recordTensionSnapshot(tension) {
	if (!tension || typeof tension.value !== 'number') return;
	try {
		if (!lastTensionSnapshot) {
			const last = await TensionSnapshot.findOne().sort({ createdAt: -1 }).select('value createdAt').lean();
			lastTensionSnapshot = last ? { value: last.value, breakdown: null, at: new Date(last.createdAt).getTime() } : { value: null, breakdown: null, at: 0 };
		}
		const now = Date.now();
		const delta = lastTensionSnapshot.value === null ? 0 : tension.value - lastTensionSnapshot.value;
		const isMove = Math.abs(delta) >= TENSION_SNAPSHOT_MIN_DELTA;
		const isDue = now - lastTensionSnapshot.at >= TENSION_SNAPSHOT_MIN_INTERVAL_MS;
		if (!isMove && !isDue) {
			lastTensionSnapshot.breakdown = tension.breakdown || lastTensionSnapshot.breakdown;
			return;
		}
		const reason = isMove ? describeTensionMove(lastTensionSnapshot.breakdown, tension.breakdown) : '';
		await TensionSnapshot.create({ value: tension.value, delta: isMove ? delta : 0, reason });
		lastTensionSnapshot = { value: tension.value, breakdown: tension.breakdown || null, at: now };
	} catch (error) {
		console.error('Erreur historique tension:', error && error.message);
	}
}

// Renvoie au plus ~120 points (moyenne par tranche) + les dernières variations notables
async function getTensionHistory(days = 30) {
	const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
	const rows = await TensionSnapshot.find({ createdAt: { $gte: since } })
		.select('value delta reason createdAt').sort({ createdAt: 1 }).limit(2000).lean();
	const MAX_POINTS = 120;
	const bucketSize = Math.max(1, Math.ceil(rows.length / MAX_POINTS));
	const points = [];
	for (let i = 0; i < rows.length; i += bucketSize) {
		const slice = rows.slice(i, i + bucketSize);
		const avg = slice.reduce((sum, row) => sum + row.value, 0) / slice.length;
		points.push({ t: slice[slice.length - 1].createdAt, v: Math.round(avg) });
	}
	const moves = rows.filter(row => Math.abs(row.delta || 0) >= TENSION_SNAPSHOT_MIN_DELTA)
		.slice(-8).reverse()
		.map(row => ({ t: row.createdAt, v: row.value, delta: row.delta, reason: row.reason || '' }));
	return { days, points, moves };
}

// Un point par heure même sans activité (timer non bloquant pour l'arrêt du process)
const tensionSnapshotTimer = setInterval(() => {
	if (mongoose.connection.readyState !== 1) return;
	buildCosmosTension().then(recordTensionSnapshot).catch(error => console.error('Erreur tension horaire:', error && error.message));
}, TENSION_SNAPSHOT_MIN_INTERVAL_MS);
if (tensionSnapshotTimer.unref) tensionSnapshotTimer.unref();

// options.before : pagination de la Frise du monde (éléments strictement plus anciens que cette date)
async function buildWorldTimeline(limit = 28, options = {}) {
	const before = options.before ? new Date(options.before) : null;
	const paged = !!(before && !isNaN(before.getTime()));
	const tsFilter = paged ? { timestamp: { $lt: before } } : {};
	const perSource = paged ? limit : null;
	const [posts, articles, events, logs] = await Promise.all([
		Post.find({ isArticle: { $ne: true }, isLiveNews: { $ne: true }, ...tsFilter })
			.select('_id timestamp isBreakingNews isAnonymous authorName content')
			.sort({ timestamp: -1 }).limit(perSource || 12).lean(),
		Post.find({ isArticle: true, ...tsFilter })
			.select('_id timestamp urgencyLevel isSponsored content journalName isHeadline')
			.sort(paged ? { timestamp: -1 } : { isHeadline: -1, timestamp: -1 }).limit(perSource || 10).lean(),
		Event.find(tsFilter).sort({ timestamp: -1, _id: -1 }).limit(perSource || 10).lean(),
		AdminLog.find({ includeInTimeline: true, timelineType: { $ne: 'market' }, ...(paged ? { createdAt: { $lt: before } } : {}) }).sort({ createdAt: -1 }).limit(perSource || 12).lean()
	]);

	const items = [
		...posts.map(post => ({
			id: `post:${post._id}`,
			type: 'post',
			tone: post.isBreakingNews ? 'alert' : post.isAnonymous ? 'leak' : 'post',
			timestamp: post.timestamp || getObjectDate(String(post._id)),
			title: post.isBreakingNews
				? `${post.authorName || 'Un personnage'} publie une breaking news`
				: `${post.authorName || 'Un personnage'} publie sur le reseau`,
			summary: extractTextPreview(post.content || '', 140) || 'Nouveau message sur le flux social.',
			relatedView: 'feed',
			relatedData: { postId: String(post._id) }
		})),
		...articles.map(article => ({
			id: `article:${article._id}`,
			type: 'article',
			tone: article.urgencyLevel === 'urgent' ? 'alert' : article.isSponsored ? 'market' : 'article',
			timestamp: article.timestamp || getObjectDate(String(article._id)),
			title: extractArticleTitle(article.content || '') || 'Nouvel article de presse',
			isHeadline: !!article.isHeadline,
			summary: article.journalName
				? `${article.journalName} · ${extractTextPreview(article.content || '', 140)}`
				: extractTextPreview(article.content || '', 140),
			relatedView: 'presse',
			relatedData: { articleId: String(article._id) }
		})),
		...events.map(event => ({
			id: `event:${event._id}`,
			type: 'event',
			tone: 'event',
			timestamp: event.timestamp || getObjectDate(String(event._id)),
			title: event.evenement || 'Nouvel evenement',
			summary: [event.date, event.heure].filter(Boolean).join(' · ') || 'Actualite publiee',
			relatedView: 'actualites',
			relatedData: { eventId: String(event._id) }
		})),
		...logs.map(log => ({
			id: `log:${log._id}`,
			type: log.timelineType || 'admin',
			tone: log.timelineTone || 'admin',
			timestamp: log.createdAt || getObjectDate(String(log._id)),
			title: log.targetLabel ? `${log.targetLabel}` : log.message,
			summary: log.message,
			relatedView: log.meta?.redirectView || (log.timelineType === 'market' ? 'bourse' : null),
			relatedData: log.meta?.redirectData || (log.targetType === 'stock' && log.targetId ? { stockId: log.targetId } : null)
		}))
	];

	return items
		.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
		.slice(0, limit);
}

const broadcastWorldTimeline = createCoalescedBroadcaster('world_timeline', async () => {
	io.emit('world_timeline_data', await buildWorldTimeline());
});

async function logAdminAction({ actorUser, actionType, targetType, targetId = '', targetLabel = '', message, meta = {}, includeInTimeline = false, timelineType = '', timelineTone = '' }) {
	if (!actorUser || !message) return null;
	const log = await new AdminLog({
		actorUsername: actorUser.username || '',
		actorUserId: actorUser.secretCode || '',
		actionType,
		targetType,
		targetId: targetId ? String(targetId) : '',
		targetLabel,
		message,
		meta,
		includeInTimeline,
		timelineType,
		timelineTone
	}).save();
	await broadcastAdminLogs();
	if (includeInTimeline) await broadcastWorldTimeline();
	return log;
}

initSocketHandlers({
	io,
	mongoose,
	ADMIN_CODE,
	ADMIN_ELEVATION_ENABLED,
	identity,
	MESSAGE_ARCHIVE_PAGE_SIZE,
	User,
	Character,
	Alert,
	Message,
	MessageArchive,
	Room,
	Post,
	OmbraMessage,
	Event,
	Notification,
	AdminLog,
	City,
	CityRelation,
	PartyRelation,
	MixedRelation,
	MapMarker,
	MapOverlay,
	Stock,
	WikiPage,
	onlineUsers,
	getRecentMessages,
	getMessagePage,
	getLatestCharConversations,
	getArchivedCharDmPage,
	getFeedPosts,
	buildWorldTimeline,
	getSocketUser,
	logAdminAction,
	buildDisplayPost,
	buildAutoLikeCountDisplay,
	getEnrichedStocks,
	createNotification,
	extractArticleTitle,
	broadcastWorldTimeline,
	broadcastCosmosTension,
	broadcastAdminLogs,
	getRecentAdminLogs,
	buildCosmosTension,
	getTensionHistory,
	applyStockValueChange,
	syncCharacterStocksWithCompanies,
	syncCharacterCompanyFromStock,
	broadcastUserList,
	getOwnerRoom
});

// Reprise des changements de code secret interrompus (voir secretCodeRotation.js)
mongoose.connection.on('connected', () => {
	resumePendingMigrations({ User, Character, Post, Message, MessageArchive, Notification, OmbraMessage, Room, AdminLog }, identity)
		.catch(error => console.error('[secret-code] reprise au demarrage impossible:', error && error.message));
});

const PORT = process.env.PORT || 3000;
http.listen(PORT, () => console.log(`Serveur lance sur http://localhost:${PORT}`));

// Arret propre (SIGTERM envoye par Render/Docker au redeploiement, SIGINT en local)
let shuttingDown = false;
function gracefulShutdown(signal) {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`${signal} recu : arret propre...`);
	const forceExit = setTimeout(() => { console.error('Arret force (delai depasse).'); process.exit(1); }, 10000);
	if (forceExit.unref) forceExit.unref();
	// io.close() deconnecte les clients et ferme aussi le serveur HTTP sous-jacent
	io.close(() => {
		mongoose.disconnect()
			.catch(error => console.error('Erreur a la deconnexion MongoDB:', error && error.message))
			.finally(() => { clearTimeout(forceExit); process.exit(0); });
	});
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

module.exports = { app, http, io, mongoose };