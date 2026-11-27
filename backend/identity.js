// Identite publique des utilisateurs et filtrage des donnees sortantes.
//
// Historique : le code secret (mot de passe de connexion) servait aussi d'identifiant
// proprietaire (ownerId, targetOwnerId...) et etait diffuse a tous les clients.
// En base, rien ne change (ownerId contient toujours le code secret, pas de migration).
// En sortie, TOUT payload emis par Socket.IO passe par toPublicPayload() :
//   - les champs identifiants proprietaire sont convertis code secret -> User._id (chaine) ;
//   - une valeur inconnue est remplacee par '' (jamais de fuite d'un code) ;
//   - les champs sensibles (secretCode, sessionTokens...) sont supprimes.
const crypto = require('crypto');

// Champs contenant un identifiant de proprietaire (code secret en base)
const OWNER_ID_KEYS = new Set([
	'ownerId',
	'targetOwnerId',
	'otherOwnerId',
	'otherOwnerIdSnapshot',
	'creatorId',
	'actorUserId',
	'userId',
	'requesterId'
]);

// Champs qui ne doivent jamais quitter le serveur
const STRIPPED_KEYS = new Set(['secretCode', 'sessionTokens', 'tokenHash', 'code', 'pendingCodeMigration', 'currentCode', 'newCode']);

const MAX_DEPTH = 40;
const REFRESH_INTERVAL_MS = 10 * 60 * 1000;
const MISS_REFRESH_COOLDOWN_MS = 30 * 1000;

const SESSION_TOKEN_BYTES = 32;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SESSION_TOKEN_MAX_PER_USER = 10;
const SESSION_TOKEN_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

function hashToken(token) {
	return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// Comparaison a temps constant (evite les attaques temporelles sur les codes)
function safeEqual(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string') return false;
	const ha = crypto.createHash('sha256').update(a).digest();
	const hb = crypto.createHash('sha256').update(b).digest();
	return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

function isPlainObject(value) {
	if (!value || typeof value !== 'object') return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function isBinary(value) {
	return (typeof Buffer !== 'undefined' && Buffer.isBuffer(value))
		|| value instanceof ArrayBuffer
		|| ArrayBuffer.isView(value);
}

function createIdentityService({ User }) {
	const codeToId = new Map();
	const idToCode = new Map();
	// Ancien code -> id public, uniquement pendant un changement de code en cours (pendingCodeMigration)
	const aliasToId = new Map();
	let refreshPromise = null;
	let lastMissRefresh = 0;

	function remember(user) {
		if (!user || !user._id) return;
		const id = String(user._id);
		const previousCode = idToCode.get(id);
		if (previousCode && previousCode !== user.secretCode) codeToId.delete(previousCode);
		if (typeof user.secretCode === 'string' && user.secretCode) {
			codeToId.set(user.secretCode, id);
			idToCode.set(id, user.secretCode);
		} else {
			idToCode.set(id, null);
		}
		for (const [alias, aliasId] of aliasToId) {
			if (aliasId === id) { aliasToId.delete(alias); if (codeToId.get(alias) === id && alias !== user.secretCode) codeToId.delete(alias); }
		}
		const pendingFrom = user.pendingCodeMigration && user.pendingCodeMigration.from;
		if (typeof pendingFrom === 'string' && pendingFrom && pendingFrom !== user.secretCode) {
			aliasToId.set(pendingFrom, id);
			codeToId.set(pendingFrom, id);
		}
	}

	function forget(user) {
		if (!user || !user._id) return;
		const id = String(user._id);
		const code = idToCode.get(id);
		if (code) codeToId.delete(code);
		idToCode.delete(id);
		for (const [alias, aliasId] of aliasToId) {
			if (aliasId === id) { aliasToId.delete(alias); if (codeToId.get(alias) === id) codeToId.delete(alias); }
		}
	}

	async function refresh() {
		if (refreshPromise) return refreshPromise;
		refreshPromise = (async () => {
			try {
				const users = await User.find({}, '_id secretCode pendingCodeMigration').lean();
				codeToId.clear();
				idToCode.clear();
				aliasToId.clear();
				users.forEach(remember);
			} catch (error) {
				console.error('[identity] rafraichissement du cache impossible:', error && error.message);
			} finally {
				refreshPromise = null;
			}
		})();
		return refreshPromise;
	}

	function scheduleMissRefresh() {
		const now = Date.now();
		if (now - lastMissRefresh < MISS_REFRESH_COOLDOWN_MS) return;
		lastMissRefresh = now;
		refresh();
	}

	// Code secret (ou id public deja converti) -> id public. '' si inconnu : jamais le code brut.
	function publicIdFor(value) {
		if (value === null || value === undefined) return value;
		const str = String(value);
		if (!str) return '';
		const id = codeToId.get(str);
		if (id) return id;
		if (idToCode.has(str)) return str;
		scheduleMissRefresh();
		return '';
	}

	// Id public (ou, pour compatibilite, code secret) -> code secret stocke en base. null si inconnu.
	function codeForPublicId(value) {
		if (typeof value !== 'string' || !value) return null;
		if (idToCode.has(value)) return idToCode.get(value) || null;
		// Code (ou ancien code en cours de migration) -> code actuel du compte
		if (codeToId.has(value)) return idToCode.get(codeToId.get(value)) || null;
		return null;
	}

	function toPublicPayload(value, depth = 0) {
		if (value === null || value === undefined) return value;
		const type = typeof value;
		if (type !== 'object') return value;
		if (depth > MAX_DEPTH) return null;
		if (value instanceof Date || isBinary(value)) return value;
		if (Array.isArray(value)) return value.map(item => toPublicPayload(item, depth + 1));
		if (!isPlainObject(value)) {
			// Documents Mongoose, ObjectId, Map... : meme representation que JSON.stringify
			if (typeof value.toJSON === 'function') return toPublicPayload(value.toJSON(), depth + 1);
			if (value instanceof Map) return toPublicPayload(Object.fromEntries(value), depth + 1);
		}
		const out = {};
		for (const key of Object.keys(value)) {
			if (STRIPPED_KEYS.has(key)) continue;
			const item = value[key];
			if (OWNER_ID_KEYS.has(key) && (typeof item === 'string' || typeof item === 'number')) out[key] = publicIdFor(item);
			else out[key] = toPublicPayload(item, depth + 1);
		}
		return out;
	}

	function filterArgs(args) {
		return args.map(arg => (typeof arg === 'function' ? arg : toPublicPayload(arg)));
	}

	// Branche le filtre sur TOUTES les emissions Socket.IO : socket.emit, io.emit, io.to(...).emit,
	// socket.broadcast.emit, socket.to(...).emit (Socket.prototype et BroadcastOperator.prototype).
	function installEmitFilter(io, SocketClass) {
		const patch = (proto, label) => {
			if (!proto || typeof proto.emit !== 'function') throw new Error(`[identity] emit introuvable (${label})`);
			if (proto.emit.__identityFiltered) return;
			const original = proto.emit;
			const filtered = function filteredEmit(ev, ...args) {
				return original.call(this, ev, ...filterArgs(args));
			};
			filtered.__identityFiltered = true;
			proto.emit = filtered;
		};
		patch(SocketClass && SocketClass.prototype, 'Socket');
		patch(Object.getPrototypeOf(io.to('__identity_probe__')), 'BroadcastOperator');
	}

	function startAutoRefresh(mongoose) {
		if (mongoose && mongoose.connection) {
			mongoose.connection.on('connected', () => refresh());
			if (mongoose.connection.readyState === 1) refresh();
		}
		const timer = setInterval(() => refresh(), REFRESH_INTERVAL_MS);
		if (timer.unref) timer.unref();
	}

	// ---------- Jetons de session (auto-login) ----------
	function generateToken() {
		return crypto.randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
	}

	async function issueSessionToken(user) {
		if (!user || !user._id) return null;
		const token = generateToken();
		await User.updateOne(
			{ _id: user._id },
			{ $push: { sessionTokens: { $each: [{ tokenHash: hashToken(token), createdAt: new Date() }], $slice: -SESSION_TOKEN_MAX_PER_USER } } }
		);
		return token;
	}

	async function findUserBySessionToken(token) {
		if (typeof token !== 'string' || !SESSION_TOKEN_PATTERN.test(token)) return null;
		const tokenHash = hashToken(token);
		const user = await User.findOne({ 'sessionTokens.tokenHash': tokenHash });
		if (!user) return null;
		const entry = (user.sessionTokens || []).find(item => item && item.tokenHash === tokenHash);
		const createdAt = entry && entry.createdAt ? new Date(entry.createdAt).getTime() : 0;
		if (!entry || !createdAt || Date.now() - createdAt > SESSION_TOKEN_MAX_AGE_MS) {
			await User.updateOne({ _id: user._id }, { $pull: { sessionTokens: { tokenHash } } });
			return null;
		}
		return user;
	}

	async function revokeSessionToken(token) {
		if (typeof token !== 'string' || !SESSION_TOKEN_PATTERN.test(token)) return;
		const tokenHash = hashToken(token);
		await User.updateOne({ 'sessionTokens.tokenHash': tokenHash }, { $pull: { sessionTokens: { tokenHash } } });
	}

	return {
		remember,
		forget,
		refresh,
		publicIdFor,
		codeForPublicId,
		toPublicPayload,
		installEmitFilter,
		startAutoRefresh,
		issueSessionToken,
		findUserBySessionToken,
		revokeSessionToken
	};
}

module.exports = { createIdentityService, safeEqual, hashToken, OWNER_ID_KEYS, STRIPPED_KEYS };
