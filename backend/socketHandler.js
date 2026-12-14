const { safeEqual } = require('./identity');
const secretCodeRotation = require('./secretCodeRotation');

module.exports = function initSocketHandlers(deps) {
  const {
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
  } = deps;

    // Diffusion de la diplomatie : partagee entre toutes les connexions
    const DIPLOMACY_BROADCAST_DELAY_MS = 400;
    const diplomacyBroadcast = { timer: null, lastJson: null, build: null };
    function scheduleDiplomacyBroadcast(buildPayload) {
        diplomacyBroadcast.build = buildPayload;
        if(diplomacyBroadcast.timer) return;
        diplomacyBroadcast.timer = setTimeout(async () => {
            diplomacyBroadcast.timer = null;
            try {
                const payload = await diplomacyBroadcast.build();
                const json = JSON.stringify(payload);
                if(json === diplomacyBroadcast.lastJson) return;
                diplomacyBroadcast.lastJson = json;
                io.emit('city_relations_data', payload);
            } catch (error) {
                console.error('[diplomacy] diffusion impossible:', error && error.message);
            }
        }, DIPLOMACY_BROADCAST_DELAY_MS);
        if(diplomacyBroadcast.timer.unref) diplomacyBroadcast.timer.unref();
    }

    // Plafonds des listes envoyees en un bloc (meme forme de payload : tableau)
    const EVENTS_MAX = 500;
    const WIKI_PAGES_MAX = 1000;
    const MAP_MARKERS_MAX = 2000;
    const MAP_OVERLAYS_MAX = 1000;
    // Les EVENTS_MAX plus recents, renvoyes dans l'ordre chronologique attendu (date, heure)
    async function getEventsPayload() {
        const events = await Event.find().sort({ timestamp: -1 }).limit(EVENTS_MAX).lean();
        const key = ev => `${ev.date || ''}\u0000${ev.heure || ''}`;
        return events.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    }

    // Seaux a jetons par socket : capacity = rafale autorisee, perSecond = recharge continue
    const SOCKET_RATE_LIMITS = {
        message_rp: { capacity: 12, perSecond: 2 },
        send_dm: { capacity: 10, perSecond: 1.5 },
        send_char_dm: { capacity: 10, perSecond: 1.5 },
        create_post: { capacity: 6, perSecond: 0.2 },
        post_comment: { capacity: 8, perSecond: 0.5 },
        like_post: { capacity: 20, perSecond: 3 },
        ombra_message: { capacity: 10, perSecond: 1 },
        request_article: { capacity: 10, perSecond: 1 },
        request_journal_page: { capacity: 5, perSecond: 0.5 },
        request_world_timeline_page: { capacity: 6, perSecond: 0.5 },
        request_tension_history: { capacity: 4, perSecond: 0.2 }
    };
    function consumeRateToken(buckets, eventName, limit) {
        const now = Date.now();
        let bucket = buckets[eventName];
        if(!bucket) bucket = buckets[eventName] = { tokens: limit.capacity, updatedAt: now };
        bucket.tokens = Math.min(limit.capacity, bucket.tokens + ((now - bucket.updatedAt) / 1000) * limit.perSecond);
        bucket.updatedAt = now;
        if(bucket.tokens < 1) return false;
        bucket.tokens -= 1;
        return true;
    }

    // Modeles portant une reference au code proprietaire (changement de code secret)
    const rotationModels = { User, Character, Post, Message, MessageArchive, Notification, OmbraMessage, Room, AdminLog };
    const secretCodeChangesInProgress = new Set();

    // ---------- Helpers de validation / autorisation ----------
    const OBJECT_ID_PATTERN = /^[a-f0-9]{24}$/i;
    const PROFILE_POSTS_MAX = 500;
    const MAX_INJECTED_VOTES = 10000;
    const MAX_MENTION_LOOKUPS = 10;

    function isPlainObject(value) {
        return !!value && typeof value === 'object' && !Array.isArray(value);
    }

    // Retourne une chaine (ou '' si la valeur n'est pas une chaine/nombre) : empeche l'injection d'operateurs ($ne, $gt...)
    function asString(value) {
        if(typeof value === 'string') return value;
        if(typeof value === 'number' && Number.isFinite(value)) return String(value);
        return '';
    }

    function asId(value) {
        const str = asString(value).trim();
        return OBJECT_ID_PATTERN.test(str) ? str : null;
    }

    function asIndex(value) {
        const num = Number(value);
        return Number.isInteger(num) && num >= 0 ? num : -1;
    }

    function escapeRegex(value) {
        return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    // Limites de longueur du contenu utilisateur (tronque + avertit le client via 'content_error')
    const CONTENT_LIMITS = { message: 4000, mediaUrl: 2048, post: 20000, article: 60000, comment: 4000, name: 60, label: 120, bio: 10000, replyQuote: 500 };
    function limitText(socket, value, max, label) {
        const str = asString(value);
        if(str.length <= max) return str;
        if(socket && label) socket.emit('content_error', `${label} trop long : tronqué à ${max} caractères.`);
        return str.slice(0, max);
    }
    function limitMessageContent(socket, content, type) {
        const isMedia = type && type !== 'text';
        return limitText(socket, content, isMedia ? CONTENT_LIMITS.mediaUrl : CONTENT_LIMITS.message, isMedia ? 'Lien média' : 'Message');
    }

    function pickFields(source, fields) {
        const out = {};
        if(!isPlainObject(source)) return out;
        fields.forEach(field => {
            if(source[field] !== undefined) out[field] = source[field];
        });
        return out;
    }

    async function requireAdmin(socket) {
        const user = await getSocketUser(socket);
        return user && user.isAdmin ? user : null;
    }

    // Utilisateur agissant : UNIQUEMENT la session socket (login). Les champs ownerId / userId /
    // requesterId envoyes par le client sont ignores pour l'autorisation (ce sont des ids publics).
    async function resolveActor(socket, _ignoredClaimedId) {
        return getSocketUser(socket);
    }

    // Proprietaire (code secret stocke en base) a utiliser pour une ressource creee par `actor`.
    // Un admin peut agir pour un autre compte en fournissant son id public ; sinon : le compte connecte.
    function resolveOwnerCode(actor, claimedPublicId) {
        if(!actor) return null;
        if(actor.isAdmin) {
            const claimedCode = identity.codeForPublicId(asString(claimedPublicId));
            if(claimedCode) return claimedCode;
        }
        return actor.secretCode;
    }

    // Salons prives : si allowedCharacters est renseigne, seuls le createur, les admins et les
    // proprietaires d'un personnage autorise (par _id ou par nom) y accedent.
    async function canAccessRoom(user, rawRoomId) {
        const roomId = asString(rawRoomId);
        if(!roomId) return false;
        // Rooms techniques reservees au serveur (notifications ciblees, Ombra)
        if(roomId.startsWith('owner:') || roomId === 'ombra' || roomId === 'authenticated') return false;
        const safeId = asId(roomId);
        if(!safeId) return true;
        const room = await Room.findById(safeId).select('_id creatorId allowedCharacters').lean();
        if(!room) return true;
        const allowed = Array.isArray(room.allowedCharacters) ? room.allowedCharacters.map(asString).filter(Boolean) : [];
        if(!allowed.length) return true;
        if(!user) return false;
        if(user.isAdmin || (room.creatorId && room.creatorId === user.secretCode)) return true;
        const allowedIds = allowed.filter(id => OBJECT_ID_PATTERN.test(id));
        const count = await Character.countDocuments({
            ownerId: user.secretCode,
            $or: [{ _id: { $in: allowedIds } }, { name: { $in: allowed } }]
        });
        return count > 0;
    }

    // Sockets connectees des proprietaires des deux personnages d'une conversation privee
    async function getCharDmParticipantSocketIds(senderCharId, targetCharId) {
        const ids = [asId(senderCharId), asId(targetCharId)].filter(Boolean);
        if(ids.length !== 2) return [];
        const chars = await Character.find({ _id: { $in: ids } }).select('ownerUsername').lean();
        const usernames = new Set(chars.map(char => char.ownerUsername).filter(Boolean));
        return Object.entries(onlineUsers).filter(([, username]) => usernames.has(username)).map(([socketId]) => socketId);
    }

    function parseCharDmRoomId(roomId) {
        const match = /^char_dm_([a-f0-9]{24})_([a-f0-9]{24})$/i.exec(asString(roomId));
        return match ? [match[1], match[2]] : null;
    }

    // Anti force brute (par socket) sur les tentatives de connexion / elevation
    const AUTH_MAX_FAILURES = 8;
    const AUTH_LOCK_MS = 60 * 1000;
    function isAuthLocked(socket) {
        const state = socket.data.authFailures;
        if(!state) return false;
        if(state.lockedUntil && Date.now() < state.lockedUntil) return true;
        if(state.lockedUntil && Date.now() >= state.lockedUntil) socket.data.authFailures = null;
        return false;
    }
    function recordAuthFailure(socket) {
        const state = socket.data.authFailures || { count: 0, lockedUntil: 0 };
        state.count += 1;
        if(state.count >= AUTH_MAX_FAILURES) { state.lockedUntil = Date.now() + AUTH_LOCK_MS; state.count = 0; }
        socket.data.authFailures = state;
    }

    function canManage(user, resourceOwnerId) {
        if(!user) return false;
        if(user.isAdmin) return true;
        return !!resourceOwnerId && String(resourceOwnerId) === String(user.secretCode);
    }

    async function getOwnedCharacter(user, charId, projection = '_id ownerId ownerUsername name') {
        const safeId = asId(charId);
        if(!user || !safeId) return null;
        const char = await Character.findById(safeId).select(projection).lean();
        if(!char || !canManage(user, char.ownerId)) return null;
        return char;
    }

    function getCharDmRoomId(senderCharId, targetCharId) {
        return `char_dm_${[String(senderCharId), String(targetCharId)].sort().join('_')}`;
    }

    async function canAccessCharDm(socket, senderCharId, targetCharId) {
        const user = await getSocketUser(socket);
        if(!user) return false;
        if(user.isAdmin) return true;
        const ids = [asId(senderCharId), asId(targetCharId)].filter(Boolean);
        if(ids.length !== 2) return false;
        const owned = await Character.countDocuments({ _id: { $in: ids }, ownerId: user.secretCode });
        return owned > 0;
    }

    async function filterOwnedCharIds(socket, charIds) {
        if(!Array.isArray(charIds)) return [];
        const user = await getSocketUser(socket);
        if(!user) return [];
        const ids = [...new Set(charIds.map(asId).filter(Boolean))];
        if(!ids.length) return [];
        if(user.isAdmin) return ids;
        const owned = await Character.find({ _id: { $in: ids }, ownerId: user.secretCode }).select('_id').lean();
        return owned.map(char => String(char._id));
    }

    async function getDisplayPostAuthor(post) {
        const authorId = asId(post?.authorCharId);
        if(!authorId) return null;
        return Character.findById(authorId).select('isOfficial followers followerCountDisplay companies').lean();
    }

    async function emitPostUpdated(post) {
        io.emit('post_updated', buildDisplayPost(post, await getDisplayPostAuthor(post)));
    }

    // Notifications de mentions @Nom : nombre de recherches borne (evite N requetes regex non indexees)
    async function notifyMentions(content, excludeOwnerId, buildArgs) {
        if(typeof content !== 'string' || !content.includes('@')) return;
        const words = content.split(/\s+/);
        const notifiedOwners = new Set();
        let lookups = 0;
        let i = 0;
        while (i < words.length && lookups < MAX_MENTION_LOOKUPS * 3) {
            if (words[i].startsWith('@')) {
                for (let len = 3; len >= 1; len--) {
                    if (i + len > words.length) continue;
                    const potentialName = words.slice(i, i + len).join(' ').replace(/^@/, '').replace(/[^\w\u00C0-\u00FF\s]/g, '').trim();
                    if (!potentialName) continue;
                    lookups++;
                    const mc = await Character.findOne({ name: new RegExp(`^${escapeRegex(potentialName)}$`, 'i') }).select('ownerId').lean();
                    if (mc && mc.ownerId !== excludeOwnerId && !notifiedOwners.has(mc.ownerId)) {
                        await createNotification(mc.ownerId, ...buildArgs());
                        notifiedOwners.add(mc.ownerId);
                        i += len - 1;
                        break;
                    }
                }
            }
            i++;
        }
    }

    async function buildAdminUsersPayload() {
        const users = await User.find({}, 'username isAdmin createdAt secretCode').sort({ username: 1 }).lean();
        const chars = await Character.find({ ownerId: { $in: users.map(u => u.secretCode) } }).select('name role ownerId avatar color').lean();
        const charsByOwner = new Map();
        chars.forEach(char => {
            const key = char.ownerId || '';
            if(!charsByOwner.has(key)) charsByOwner.set(key, []);
            charsByOwner.get(key).push({
                _id: String(char._id),
                name: char.name,
                role: char.role || '',
                avatar: char.avatar || '',
                color: char.color || ''
            });
        });
        return users.map(u => ({
            _id: String(u._id),
            username: u.username,
            isAdmin: !!u.isAdmin,
            createdAt: u.createdAt,
            characters: charsByOwner.get(u.secretCode) || []
        }));
    }

    async function enrichCharConversations(convos) {
        const otherCharIds = [...new Set(convos.map(conv => String(conv.otherCharId)).filter(id => OBJECT_ID_PATTERN.test(id)))];
        const chars = otherCharIds.length
            ? await Character.find({ _id: { $in: otherCharIds } }).select('_id name avatar color role ownerId ownerUsername').lean()
            : [];
        const charMap = new Map(chars.map(char => [String(char._id), char]));
        return convos.map(conv => {
            const otherChar = charMap.get(String(conv.otherCharId));
            return {
                myCharId: conv.myCharId,
                otherCharId: conv.otherCharId,
                otherName: otherChar?.name || conv.otherName || 'Inconnu',
                otherAvatar: otherChar?.avatar || '',
                otherColor: otherChar?.color || '',
                otherRole: otherChar?.role || '',
                otherOwnerId: otherChar?.ownerId || conv.otherOwnerId || '',
                otherOwnerUsername: otherChar?.ownerUsername || '',
                lastDate: conv.lastDate,
                lastContent: conv.lastContent || ''
            };
        });
    }

        async function getCharacterProfilePosts(charId) {
            if(!charId) return [];
            return Post.find({ authorCharId: charId, isArticle: { $ne: true }, isLiveNews: { $ne: true }, isAnonymous: { $ne: true } }).sort({ timestamp: -1 }).limit(PROFILE_POSTS_MAX);
        }

        function countCharacterProfilePosts(charId) {
            return Post.countDocuments({ authorCharId: charId, isArticle: { $ne: true }, isLiveNews: { $ne: true } });
        }

    const LIVE_NEWS_LIMIT = 5;

    // Presse ↔ Bourse : au plus un effet d'article par entreprise toutes les 10 minutes
    const PRESS_MARKET_COOLDOWN_MS = 10 * 60 * 1000;
    const pressMarketImpactAt = new Map();

    function isJournalistCharacter(char) {
        const role = String(char?.role || '').toLowerCase();
        return role.includes('journaliste') || role.includes('presse');
    }

    async function getLiveNewsArticles() {
        return Post.find({ isLiveNews: true }).sort({ timestamp: -1 }).limit(LIVE_NEWS_LIMIT);
    }

    async function broadcastLiveNews() {
        io.emit('live_news_data', await getLiveNewsArticles());
    }

    async function trimLiveNewsOverflow() {
        const overflowItems = await Post.find({ isLiveNews: true })
            .sort({ timestamp: -1, _id: -1 })
            .skip(LIVE_NEWS_LIMIT)
            .select('_id');
        if(!overflowItems.length) return;
        await Post.deleteMany({ _id: { $in: overflowItems.map(item => item._id) } });
    }

    async function emitCharacterProfileData(char) {
            if(!char?._id) return;
            const [postCount, lastPosts] = await Promise.all([
                countCharacterProfilePosts(char._id),
                getCharacterProfilePosts(char._id)
            ]);
            const charData = char.toObject ? char.toObject() : { ...char };
            charData.postCount = postCount;
            charData.lastPosts = lastPosts;
            io.emit('char_profile_data', charData);
    }

  const AUTHENTICATED_ROOM = 'authenticated';
  io.on('connection', (socket) => {
  // Enveloppe tous les handlers : une exception (sync ou async) dans un handler est journalisee
  // au lieu de produire une promesse rejetee non geree (crash du process sous Node >= 15).
  const rawSocketOn = socket.on.bind(socket);
  const rateBuckets = {};
  socket.on = (eventName, handler) => rawSocketOn(eventName, (...args) => {
      // Limitation de debit par socket (seau a jetons) : au-dela, l'evenement est ignore silencieusement
      const limit = SOCKET_RATE_LIMITS[eventName];
      if(limit && !consumeRateToken(rateBuckets, eventName, limit)) return;
      try {
          const result = handler(...args);
          if(result && typeof result.catch === 'function') {
              result.catch(error => console.error(`[socket:${eventName}]`, error));
          }
      } catch (error) {
          console.error(`[socket:${eventName}]`, error);
      }
  });

  // Ouvre la session socket pour `user` et renvoie au client son id PUBLIC (jamais le code secret).
  async function completeLogin(socket, user, { issueToken }) {
      // Generer alias Ombra persistant si absent
      if (!user.ombraAlias) {
          const num = Math.floor(Math.random() * 900) + 100;
          user.ombraAlias = `User#${num}`;
      }
      if (user.isNew || user.isModified()) await user.save();
      identity.remember(user);
      // Changement de code interrompu (crash / coupure Mongo) : on termine la migration des donnees
      if (user.pendingCodeMigration && user.pendingCodeMigration.from) {
          try { await secretCodeRotation.finishPendingMigration(rotationModels, identity, user); }
          catch (error) { console.error('[secret-code] reprise a la connexion impossible:', error && error.message); }
      }
      await Character.updateMany({ ownerId: user.secretCode, ownerUsername: { $ne: user.username } }, { ownerUsername: user.username });
      onlineUsers[socket.id] = user.username;
      socket.data.userId = String(user._id);
      // Room privee par proprietaire : permet l'envoi cible des notifications
      const ownerRoom = getOwnerRoom(user.secretCode);
      if(socket.data.ownerRoom && socket.data.ownerRoom !== ownerRoom) socket.leave(socket.data.ownerRoom);
      socket.data.ownerRoom = ownerRoom;
      socket.join(ownerRoom);
      // Room des sockets connectees : seules elles recoivent la liste des salons
      socket.join(AUTHENTICATED_ROOM);
      socket.data.authFailures = null;
      broadcastUserList();
      const sessionToken = issueToken ? await identity.issueSessionToken(user) : undefined;
      const response = {
          username: user.username,
          userId: String(user._id),
          isAdmin: !!user.isAdmin,
          uiTheme: user.uiTheme || 'default',
          ombraAlias: user.ombraAlias,
          canElevateAdmin: !!ADMIN_ELEVATION_ENABLED
      };
      if(sessionToken) response.sessionToken = sessionToken;
      socket.emit('login_success', response);
  }

  // Connexion par pseudo + code secret (formulaire). Le code admin ne donne PLUS acces aux comptes des autres.
  socket.on('login_request', async (payload) => {
      try {
          if(isAuthLocked(socket)) return socket.emit('login_error', "Trop de tentatives, réessayez dans une minute.");
          const username = asString(payload?.username).trim();
          const code = asString(payload?.code);
          if(!username || !code || username.length > 100 || code.length > 200) return socket.emit('login_error', "Identifiants invalides.");
          let user = await User.findOne({ username: username });
          if (user) {
              if (!safeEqual(user.secretCode || '', code)) {
                  recordAuthFailure(socket);
                  return socket.emit('login_error', "Mot de passe incorrect.");
              }
          } else {
              // Le code admin n'est pas un mot de passe de compte (il sert uniquement a l'elevation)
              if (safeEqual(code, ADMIN_CODE)) return socket.emit('login_error', "Ce code est réservé, choisissez-en un autre.");
              const existingCode = await User.findOne({ secretCode: code }).select('_id').lean();
              if(existingCode) return socket.emit('login_error', "Code déjà pris.");
              user = new User({ username, secretCode: code, isAdmin: false });
          }
          await completeLogin(socket, user, { issueToken: true });
      } catch (e) { console.error(e); socket.emit('login_error', "Erreur serveur."); }
  });

  // Connexion automatique par jeton de session opaque (remplace le code stocke dans localStorage)
  socket.on('login_with_token', async (payload) => {
      try {
          if(isAuthLocked(socket)) return socket.emit('login_token_invalid');
          const token = asString(isPlainObject(payload) ? payload.token : payload);
          const user = token ? await identity.findUserBySessionToken(token) : null;
          if(!user) {
              recordAuthFailure(socket);
              return socket.emit('login_token_invalid');
          }
          await completeLogin(socket, user, { issueToken: false });
      } catch (e) { console.error(e); socket.emit('login_token_invalid'); }
  });

  // Deconnexion : revoque le jeton de cet appareil
  socket.on('logout_session', async (payload, ack) => {
      const token = asString(isPlainObject(payload) ? payload.token : payload);
      try {
          if(token) await identity.revokeSessionToken(token);
      } finally {
          if(typeof ack === 'function') ack(true);
      }
      delete onlineUsers[socket.id];
      if(socket.data.ownerRoom) socket.leave(socket.data.ownerRoom);
      socket.leave(AUTHENTICATED_ROOM);
      for (const joined of Array.from(socket.rooms)) if (joined !== socket.id) socket.leave(joined);
      socket.data.ownerRoom = null;
      socket.data.userId = null;
      broadcastUserList();
  });

  // Elevation admin explicite : l'utilisateur deja connecte (avec son propre code) saisit ADMIN_CODE.
  socket.on('admin_elevate', async (payload) => {
      const user = await getSocketUser(socket);
      if(!user) return socket.emit('admin_elevate_result', { success: false, error: 'Connexion requise.' });
      if(user.isAdmin) return socket.emit('admin_elevate_result', { success: true, isAdmin: true });
      if(!ADMIN_ELEVATION_ENABLED) return socket.emit('admin_elevate_result', { success: false, error: "Élévation désactivée : ADMIN_CODE n'est pas configuré sur le serveur." });
      if(isAuthLocked(socket)) return socket.emit('admin_elevate_result', { success: false, error: 'Trop de tentatives, réessayez dans une minute.' });
      const code = asString(isPlainObject(payload) ? payload.code : payload);
      if(!code || code.length > 200 || !safeEqual(code, ADMIN_CODE)) {
          recordAuthFailure(socket);
          return socket.emit('admin_elevate_result', { success: false, error: 'Code admin incorrect.' });
      }
      await User.updateOne({ _id: user._id }, { isAdmin: true });
      user.isAdmin = true;
      socket.emit('admin_elevate_result', { success: true, isAdmin: true });
      await logAdminAction({
          actorUser: user,
          actionType: 'admin_granted',
          targetType: 'user',
          targetId: String(user._id),
          targetLabel: user.username,
          message: `${user.username} s'est élevé administrateur (code admin)`,
          meta: { redirectView: 'admin', redirectData: { userId: String(user._id) } }
      });
  });

  socket.on('change_username', async (payload) => {
      try {
          const newUsername = asString(payload?.newUsername).trim();
          if (!newUsername || newUsername.length > 100) return socket.emit('username_change_error', "Pseudo invalide.");
          // Compte modifie = celui de la session (payload.userId ignore)
          const actor = await getSocketUser(socket);
          if (!actor) return socket.emit('username_change_error', "Non autorisÃ©.");
          const existing = await User.findOne({ username: newUsername }).select('_id').lean();
          if (existing) return socket.emit('username_change_error', "Pseudo pris.");
          await User.updateOne({ _id: actor._id }, { username: newUsername });
          await Character.updateMany({ ownerId: actor.secretCode }, { ownerUsername: newUsername });
          onlineUsers[socket.id] = newUsername;
          broadcastUserList();
          socket.emit('username_change_success', newUsername);
      } catch (e) { socket.emit('username_change_error', "Erreur."); }
  });

  // Changement du code secret (les codes ont fuite publiquement par le passe : rotation necessaire).
  // Ordre et reprise sur echec : voir backend/secretCodeRotation.js.
  socket.on('change_secret_code', async (payload, ack) => {
      const reply = (result) => {
          socket.emit('secret_code_change_result', result);
          if(typeof ack === 'function') ack(result);
      };
      try {
          const actor = await getSocketUser(socket);
          if(!actor) return reply({ success: false, error: 'Connexion requise.' });
          if(isAuthLocked(socket)) return reply({ success: false, error: 'Trop de tentatives, réessayez dans une minute.' });
          if(secretCodeChangesInProgress.has(String(actor._id))) return reply({ success: false, error: 'Changement déjà en cours.' });
          const currentCode = asString(payload?.currentCode);
          const newCode = typeof payload?.newCode === 'string' ? payload.newCode : null;
          if(!currentCode || currentCode.length > 200 || !safeEqual(actor.secretCode || '', currentCode)) {
              recordAuthFailure(socket);
              return reply({ success: false, error: 'Code actuel incorrect.' });
          }
          const invalid = secretCodeRotation.validateNewCode(newCode);
          if(invalid) return reply({ success: false, error: invalid });
          if(safeEqual(newCode, currentCode)) return reply({ success: false, error: "Le nouveau code doit être différent de l'ancien." });
          if(safeEqual(newCode, ADMIN_CODE)) return reply({ success: false, error: 'Ce code est réservé, choisissez-en un autre.' });
          // Code deja utilise (par un compte, par une migration en cours, ou par des donnees orphelines)
          const [takenByUser, takenByPending, takenByChar] = await Promise.all([
              User.findOne({ secretCode: newCode, _id: { $ne: actor._id } }).select('_id').lean(),
              User.findOne({ 'pendingCodeMigration.from': newCode }).select('_id').lean(),
              Character.findOne({ ownerId: newCode }).select('_id').lean()
          ]);
          if(takenByUser || takenByPending || takenByChar) return reply({ success: false, error: 'Code déjà pris, choisissez-en un autre.' });

          const userId = String(actor._id);
          secretCodeChangesInProgress.add(userId);
          try {
              // Migration precedente non terminee : on la termine d'abord (sinon ses references seraient perdues)
              if(actor.pendingCodeMigration && actor.pendingCodeMigration.from) {
                  await secretCodeRotation.finishPendingMigration(rotationModels, identity, actor);
              }
              // 1. User d'abord, atomiquement et seulement si le code n'a pas change entre-temps.
              //    Tous les jetons de session sont revoques dans la meme operation.
              const pending = { from: currentCode, to: newCode, startedAt: new Date() };
              const updateResult = await User.updateOne(
                  { _id: actor._id, secretCode: currentCode },
                  { $set: { secretCode: newCode, pendingCodeMigration: pending, sessionTokens: [] } }
              );
              const matched = updateResult && (updateResult.matchedCount ?? updateResult.n);
              if(matched === 0) return reply({ success: false, error: 'Le code a été modifié entre-temps, réessayez.' });
              // Cache d'identite : nouveau code + alias temporaire de l'ancien (emissions toujours correctes)
              identity.remember({ _id: actor._id, secretCode: newCode, pendingCodeMigration: pending });

              // Session : la socket courante passe dans la room du nouveau code ; les AUTRES sessions du
              // compte sont fermees (une personne connue de l'ancien code pourrait y etre connectee).
              const oldRoom = getOwnerRoom(currentCode);
              const newRoom = getOwnerRoom(newCode);
              socket.leave(oldRoom);
              socket.join(newRoom);
              socket.data.ownerRoom = newRoom;
              const sessionToken = await identity.issueSessionToken(actor);
              let revokedSessions = 0;
              Object.entries(onlineUsers).forEach(([socketId, name]) => {
                  if(socketId === socket.id || name !== actor.username) return;
                  const other = io.sockets && io.sockets.sockets ? io.sockets.sockets.get(socketId) : null;
                  delete onlineUsers[socketId];
                  revokedSessions++;
                  if(other) {
                      other.leave(oldRoom);
                      other.leave(newRoom);
                      other.data.ownerRoom = null;
                      other.data.userId = null;
                      other.emit('session_revoked', { reason: 'secret_code_changed' });
                  }
              });
              if(revokedSessions) broadcastUserList();

              // 2. Reecriture des references dans toutes les collections, 3. suppression du marqueur.
              let partial = false;
              try {
                  await secretCodeRotation.finishPendingMigration(rotationModels, identity, { _id: actor._id, secretCode: newCode, pendingCodeMigration: pending });
              } catch (error) {
                  partial = true;
                  console.error('[secret-code] migration partielle (reprise a la prochaine connexion):', error && error.message);
              }
              reply({
                  success: true,
                  sessionToken,
                  revokedSessions,
                  partial,
                  message: partial
                      ? 'Code changé. La mise à jour de vos données se terminera automatiquement à votre prochaine connexion.'
                      : 'Code secret changé. Vos autres appareils ont été déconnectés.'
              });
          } finally {
              secretCodeChangesInProgress.delete(userId);
          }
      } catch (e) {
          console.error('[change_secret_code]', e);
          reply({ success: false, error: 'Erreur serveur.' });
      }
  });

  socket.on('disconnect', () => { delete onlineUsers[socket.id]; broadcastUserList(); });

  socket.on('request_initial_data', async () => {
      // Donnees personnelles : uniquement celles du compte connecte (l'argument client est ignore)
      const sessionUser = await getSocketUser(socket);
      // Pas connecte : rien (la page de connexion bloque l'acces aux salons et au contenu)
      if(!sessionUser) return;
      const userId = sessionUser.secretCode;
      // Requetes lancees en parallele, emissions conservees dans le meme ordre
      const [rooms, feed, timeline, liveNews, tension, activeAlert, myChars, notifs] = await Promise.all([
          Room.find(),
          getFeedPosts(),
          buildWorldTimeline(),
          getLiveNewsArticles(),
          buildCosmosTension(),
          Alert.findOne({ active: true }).sort({ timestamp: -1 }),
          userId ? Character.find({ ownerId: userId }) : null,
          userId ? Notification.find({ targetOwnerId: userId }).sort({ timestamp: -1 }).limit(20) : null
      ]);
      socket.emit('rooms_data', rooms);
      socket.emit('feed_data', feed);
      socket.emit('world_timeline_data', timeline);
      socket.emit('live_news_data', liveNews);
      socket.emit('cosmos_tension_data', tension);
      // [NOUVEAU] Envoyer alerte active si existante
      if(activeAlert) socket.emit('alert_data', activeAlert);

      if(userId) {
          socket.emit('my_chars_data', myChars);
          socket.emit('notifications_data', notifs);
      }
  });

  socket.on('request_feed', async () => {
      socket.emit('feed_data', await getFeedPosts());
  });

  socket.on('request_world_timeline', async () => {
      socket.emit('world_timeline_data', await buildWorldTimeline());
  });

  // Frise du monde : pages de 40 éléments, du plus récent au plus ancien
  socket.on('request_world_timeline_page', async (payload) => {
      const before = asString(payload?.before);
      const pageSize = 40;
      const items = await buildWorldTimeline(pageSize, { before: before || new Date(Date.now() + 60000).toISOString() });
      socket.emit('world_timeline_page', { before: before || null, items, hasMore: items.length >= pageSize });
  });

  socket.on('request_tension_history', async () => {
      socket.emit('tension_history', await getTensionHistory(30));
  });

  socket.on('request_live_news', async () => {
      socket.emit('live_news_data', await getLiveNewsArticles());
  });

  socket.on('request_cosmos_tension', async () => {
      socket.emit('cosmos_tension_data', await buildCosmosTension());
  });

 socket.on('get_char_profile', async (rawCharName) => {
      const charName = asString(rawCharName);
      if(!charName) return;
      const char = await Character.findOne({ name: charName }).sort({_id: -1});
      if(char) {
          const [postCount, lastPosts] = await Promise.all([
              countCharacterProfilePosts(char._id),
              getCharacterProfilePosts(char._id)
          ]);
          const charData = char.toObject(); 
          charData.postCount = postCount;
          charData.lastPosts = lastPosts;
          socket.emit('char_profile_data', charData);
      }
  });

  const CHARACTER_CREATE_FIELDS = ['name', 'role', 'color', 'avatar', 'description', 'partyName', 'partyLogo', 'partyFounder', 'partyCreationDate', 'partyMotto', 'partyDescription', 'isOfficial', 'companies', 'capital', 'politicalRole'];

  socket.on('create_char', async (data) => {
    if(!isPlainObject(data)) return;
    const actor = await resolveActor(socket, data.ownerId);
    if(!actor) return;
    // Un non-admin ne peut creer que pour son propre compte
    const ownerId = resolveOwnerCode(actor, data.ownerId);
    const count = await Character.countDocuments({ ownerId });
    if (count >= 20) return; 
    // Liste blanche : pas d'injection de followers, followerCountDisplay, _id...
    const charData = pickFields(data, CHARACTER_CREATE_FIELDS);
    if(charData.companies !== undefined && !Array.isArray(charData.companies)) delete charData.companies;
    if(charData.capital !== undefined) charData.capital = Number(charData.capital) || 0;
    charData.name = asString(charData.name).trim();
    if(!charData.name) return socket.emit('content_error', 'Nom de personnage requis.');
    if(charData.name.length > CONTENT_LIMITS.name) return socket.emit('content_error', `Nom de personnage trop long (${CONTENT_LIMITS.name} caractères max).`);
    ['role', 'partyName', 'partyFounder', 'partyCreationDate', 'partyMotto', 'politicalRole'].forEach(field => { if(charData[field] !== undefined && charData[field] !== null) charData[field] = limitText(null, charData[field], CONTENT_LIMITS.label); });
    ['description', 'partyDescription'].forEach(field => { if(charData[field] !== undefined && charData[field] !== null) charData[field] = limitText(socket, charData[field], CONTENT_LIMITS.bio, 'Description'); });
    charData.ownerId = ownerId;
    const owner = ownerId === actor.secretCode ? actor : await User.findOne({ secretCode: ownerId }).select('username').lean();
    if (owner) charData.ownerUsername = owner.username;
    const newChar = new Character(charData);
    await newChar.save();
    socket.emit('char_created_success', newChar);
  });
  
  socket.on('edit_char', async (data) => {
      if(!isPlainObject(data)) return;
      const charId = asId(data.charId);
      if(!charId) return;
      const actor = await resolveActor(socket, data.ownerId);
      const existingChar = await Character.findById(charId);
      if(!existingChar) return;
      // Autorisation : seul le proprietaire (ou un admin) peut modifier le personnage
      if(!canManage(actor, existingChar.ownerId)) return;
      data.originalName = asString(data.originalName);
      if(data.newName !== undefined) {
          data.newName = asString(data.newName).trim();
          if(!data.newName) return socket.emit('content_error', 'Nom de personnage requis.');
          // Un nom existant plus long (ancienne donnee) reste accepte tel quel s'il n'est pas modifie
          if(data.newName.length > CONTENT_LIMITS.name && data.newName !== existingChar.name) return socket.emit('content_error', `Nom de personnage trop long (${CONTENT_LIMITS.name} caractères max).`);
      }
      ['newRole', 'partyName', 'partyFounder', 'partyCreationDate', 'partyMotto'].forEach(field => { if(typeof data[field] === 'string') data[field] = limitText(null, data[field], CONTENT_LIMITS.label); });
      ['newDescription', 'partyDescription'].forEach(field => { if(typeof data[field] === 'string') data[field] = limitText(socket, data[field], CONTENT_LIMITS.bio, 'Description'); });
      const effectiveOwnerId = existingChar.ownerId || actor.secretCode;
      const previousCompanies = Array.isArray(existingChar.companies)
          ? existingChar.companies.map(company => (company?.toObject ? company.toObject() : { ...company }))
          : [];
      const updateData = { 
          name: data.newName, role: data.newRole, avatar: data.newAvatar, color: data.newColor, 
          description: data.newDescription, partyName: data.partyName, partyLogo: data.partyLogo,
          partyFounder: data.partyFounder || null,
          partyCreationDate: data.partyCreationDate || null,
          partyMotto: data.partyMotto || null,
          partyDescription: data.partyDescription || null,
          isOfficial: data.isOfficial
      };
      // Sauvegarder capital, entreprises, et grade politique si fournis
      if(data.capital !== undefined) updateData.capital = Number(data.capital) || 0;
      if(Array.isArray(data.companies)) updateData.companies = data.companies;
      if(data.politicalRole !== undefined) updateData.politicalRole = data.politicalRole;
      const updatedChar = await Character.findByIdAndUpdate(charId, updateData, { new: true });
      if(data.originalName) {
          await Promise.all([
              Message.updateMany({ senderName: data.originalName, ownerId: effectiveOwnerId }, { $set: { senderName: data.newName, senderRole: data.newRole, senderAvatar: data.newAvatar, senderColor: data.newColor }}),
              Post.updateMany({ authorName: data.originalName, ownerId: effectiveOwnerId }, { $set: { authorName: data.newName, authorRole: data.newRole, authorAvatar: data.newAvatar, authorColor: data.newColor }})
          ]);
      }
      if(updatedChar) {
          await syncCharacterStocksWithCompanies(updatedChar, previousCompanies);
          io.emit('char_updated', updatedChar.toObject());
          io.emit('stocks_updated', await getEnrichedStocks());
      }
      socket.emit('my_chars_data', await Character.find({ ownerId: actor.secretCode }));
      io.emit('force_history_refresh', { roomId: data.currentRoomId });
      io.emit('reload_posts'); 
  });

  socket.on('delete_char', async (rawCharId) => {
      const charId = asId(rawCharId);
      if(!charId) return;
      const user = await getSocketUser(socket);
      const char = await Character.findById(charId).select('_id ownerId').lean();
      if(!char || !canManage(user, char.ownerId)) return;
      await Character.deleteOne({ _id: charId });
      socket.emit('char_deleted_success', rawCharId);
      // Nettoyage des actions orphelines du personnage supprime
      const removedStocks = await Stock.deleteMany({ charId });
      if(removedStocks.deletedCount) io.emit('stocks_updated', await getEnrichedStocks());
  });

  // [NOUVEAU] Admin ajoute une entreprise Ã  un personnage
  socket.on('admin_add_company', async (payload) => {
      const user = await requireAdmin(socket);
      if(!user) return;
      const charId = asId(payload?.charId);
      const company = pickFields(payload?.company, ['name', 'logo', 'role', 'description', 'headquarters', 'revenue']);
      if(!charId || !company.name) return;
      const char = await Character.findByIdAndUpdate(
          charId,
          { $push: { companies: company } },
          { new: true }
      );
      if(char) {
          io.emit('char_updated', char.toObject());
          await emitCharacterProfileData(char);
      }
  });

  // [NOUVEAU] Admin supprime une entreprise d'un personnage
  socket.on('admin_remove_company', async (payload) => {
      const user = await requireAdmin(socket);
      if(!user) return;
      const charId = asId(payload?.charId);
      const companyIndex = asIndex(payload?.companyIndex);
      if(!charId) return;
      const char = await Character.findById(charId);
      if(!char) return;
      // Index invalide => splice(undefined, 1) supprimait la 1re entreprise
      if(companyIndex < 0 || companyIndex >= (char.companies?.length || 0)) {
          socket.emit('admin_action_result', { success: false, error: 'Entreprise introuvable.' });
          return;
      }
      const removed = char.companies[companyIndex];
      char.companies.splice(companyIndex, 1);
      await char.save();
      if(removed?.name) await Stock.deleteOne({ charId: String(char._id), companyName: removed.name });
      await emitCharacterProfileData(char);
      io.emit('char_updated', char.toObject());
      io.emit('stocks_updated', await getEnrichedStocks());
      socket.emit('admin_action_result', { success: true, msg: 'Entreprise supprimÃ©e.' });
  });

  // [NOUVEAU] Joueur modifie sa propre bio
  socket.on('update_char_bio', async (payload) => {
      const charId = asId(payload?.charId);
      const bio = limitText(socket, payload?.bio, CONTENT_LIMITS.bio, 'Biographie');
      if(!charId) return;
      const actor = await resolveActor(socket, payload?.ownerId);
      if(!actor) return;
      const filter = actor.isAdmin ? { _id: charId } : { _id: charId, ownerId: actor.secretCode };
      const updated = await Character.findOneAndUpdate(filter, { description: bio }, { projection: { _id: 1 } });
      if(!updated) return;
      socket.emit('char_bio_updated', { charId: payload.charId, bio });
  });

  const parseCompactCountValue = (value) => {
      if(typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.floor(value));
      const rawValue = String(value ?? '').trim().toLowerCase();
      if(!rawValue) return NaN;
      const compact = rawValue.replace(/\s+/g, '');
      if(/^\d+(?:[.,]\d+)?$/.test(compact)) return Math.max(0, Math.floor(Number(compact.replace(',', '.'))));
      const factors = { k: 1e3, m: 1e6, b: 1e9 };
      const matches = compact.match(/\d+(?:[.,]\d+)?[kmb]?/g);
      if(!matches || matches.join('') !== compact) return NaN;
      const total = matches.reduce((sum, token) => {
          const match = token.match(/^(\d+(?:[.,]\d+)?)([kmb])?$/);
          if(!match) return NaN;
          const amount = Number(match[1].replace(',', '.'));
          return Number.isFinite(amount) ? sum + (amount * (factors[match[2]] || 1)) : NaN;
      }, 0);
      return Number.isFinite(total) ? Math.max(0, Math.floor(total)) : NaN;
  };

  const formatCompactCountLabel = (value) => {
      const safeValue = Math.max(0, Number(value) || 0);
      if(safeValue < 1000) return String(Math.floor(safeValue));
      const units = [
          { suffix: 'B', value: 1e9 },
          { suffix: 'M', value: 1e6 },
          { suffix: 'K', value: 1e3 }
      ];
      for(const unit of units) {
          if(safeValue >= unit.value) {
              const scaled = safeValue / unit.value;
              const digits = scaled >= 100 ? 0 : 1;
              return `${scaled.toFixed(digits).replace(/\.0$/, '')}${unit.suffix}`;
          }
      }
      return String(Math.floor(safeValue));
  };

  const normalizeAdminCountLabel = (value) => {
      const parsed = parseCompactCountValue(value);
      if(!Number.isFinite(parsed)) return '';
      return formatCompactCountLabel(parsed);
  };

  const getValidFollowerIds = (followers) => {
      if(!Array.isArray(followers)) return [];
      return followers.filter(followerId => mongoose.Types.ObjectId.isValid(followerId));
  };

  const cleanupCharacterFollowers = async (char) => {
      if(!char || !Array.isArray(char.followers)) return [];
      const validFollowerIds = getValidFollowerIds(char.followers);
      if(validFollowerIds.length !== char.followers.length) {
          char.followers = validFollowerIds;
          await char.save();
      }
      return validFollowerIds;
  };

  // [NOUVEAU] Admin modifie les stats (followers, likes)
  socket.on('admin_edit_followers', async ({ charId, count, countDisplay }) => {
      const user = await getSocketUser(socket);
      if(!user || !user.isAdmin) return;
      const char = await Character.findById(charId);
      if(!char) return;
      const storedLabel = normalizeAdminCountLabel(countDisplay ?? count);
      if(!storedLabel) return;
      char.followerCountDisplay = storedLabel;
      await char.save();
      const [followersPostCount, followersLastPosts] = await Promise.all([
          countCharacterProfilePosts(char._id),
          getCharacterProfilePosts(char._id)
      ]);
      socket.emit('char_profile_data', { ...char.toObject(), postCount: followersPostCount, lastPosts: followersLastPosts });
      await logAdminAction({
          actorUser: user,
          actionType: 'followers_edited',
          targetType: 'character',
          targetId: String(char._id),
          targetLabel: char.name,
          message: `${user.username} a ajustÃ© les abonnÃ©s de ${char.name} Ã  ${storedLabel}`,
          meta: { redirectView: 'profile', redirectData: { charId: String(char._id) } }
      });
  });

  socket.on('admin_edit_post_likes', async ({ postId, count, countDisplay }) => {
      const user = await getSocketUser(socket);
      if(!user || !user.isAdmin) return;
      const post = await Post.findById(postId);
      if(!post) return;
      const storedLabel = normalizeAdminCountLabel(countDisplay ?? count);
      if(!storedLabel) return;
      post.likeCountDisplay = storedLabel;
      await post.save();
      await emitPostUpdated(post);
      await logAdminAction({
          actorUser: user,
          actionType: 'post_likes_edited',
          targetType: post.isArticle ? 'article' : 'post',
          targetId: String(post._id),
          targetLabel: post.authorName || 'Publication',
          message: `${user.username} a fixÃ© les likes de ${post.authorName || 'une publication'} Ã  ${storedLabel}`,
          meta: { redirectView: post.isArticle ? 'presse' : 'feed', redirectData: { postId: String(post._id) } }
      });
  });

  // [NOUVEAU] Admin modifie le capital d'un personnage
  socket.on('admin_edit_capital', async ({ charId, capital }) => {
      const user = await getSocketUser(socket);
      if(!user || !user.isAdmin) return;
      const char = await Character.findByIdAndUpdate(charId, { capital: Number(capital) || 0 }, { new: true });
      if(char) {
          // Meme jeu de posts que les autres emissions de profil (auparavant limite a 5 => profil tronque)
          const [postCount, lastPosts] = await Promise.all([
              countCharacterProfilePosts(char._id),
              getCharacterProfilePosts(char._id)
          ]);
          const charData = char.toObject(); charData.postCount = postCount; charData.lastPosts = lastPosts;
          socket.emit('char_profile_data', charData);
          await logAdminAction({
              actorUser: user,
              actionType: 'capital_edited',
              targetType: 'character',
              targetId: String(char._id),
              targetLabel: char.name,
              message: `${user.username} a fixÃ© le capital de ${char.name} Ã  ${Number(capital) || 0}`,
              meta: { redirectView: 'profile', redirectData: { charId: String(char._id) } },
              includeInTimeline: true,
              timelineType: 'market',
              timelineTone: 'market'
          });
      }
  });

  // [NOUVEAU] Bandeau d'alerte global (Admin)
  socket.on('admin_set_alert', async (payload) => {
      const user = await getSocketUser(socket);
      if(!user || !user.isAdmin) return;
      const message = asString(payload?.message);
      const color = asString(payload?.color);
      const active = payload?.active;
      await Alert.deleteMany({});
      if(active && message) {
          const alert = new Alert({ message, color: color || 'red', active: true });
          await alert.save();
          io.emit('alert_data', alert);
          await logAdminAction({
              actorUser: user,
              actionType: 'alert_set',
              targetType: 'alert',
              targetId: String(alert._id),
              targetLabel: 'Alerte globale',
              message: `${user.username} a activÃ© une alerte ${alert.color || 'red'}: ${message}`,
              meta: { redirectView: 'accueil', redirectData: null },
              includeInTimeline: true,
              timelineType: 'alert',
              timelineTone: 'alert'
          });
          await broadcastCosmosTension();
      } else {
          io.emit('alert_cleared');
          await logAdminAction({
              actorUser: user,
              actionType: 'alert_cleared',
              targetType: 'alert',
              targetLabel: 'Alerte globale',
              message: `${user.username} a retirÃ© l'alerte globale`,
              includeInTimeline: true,
              timelineType: 'alert',
              timelineTone: 'alert'
          });
          await broadcastCosmosTension();
      }
  });

  // [NOUVEAU] DM entre personnages
  socket.on('send_char_dm', async (data) => {
      // data: { senderCharId, senderCharName, senderAvatar, senderColor, senderRole, targetCharId, targetCharName, targetOwnerId, ownerId, content, date }
      if(!isPlainObject(data)) return;
      const content = limitText(socket, data.content, CONTENT_LIMITS.message, 'Message');
      const senderCharId = asId(data.senderCharId);
      const targetCharId = asId(data.targetCharId);
      if(!content || !senderCharId || !targetCharId) return;
      const actor = await resolveActor(socket, data.ownerId);
      if(!actor) return;
      const [senderChar, targetChar] = await Promise.all([
          Character.findById(senderCharId).select('_id ownerId ownerUsername').lean(),
          Character.findById(targetCharId).select('_id ownerId ownerUsername').lean()
      ]);
      // Autorisation : on ne peut ecrire qu'au nom de ses propres personnages
      if(!senderChar || !targetChar || !canManage(actor, senderChar.ownerId)) return;
      // Destinataire determine cote serveur (et non d'apres le client)
      data.targetOwnerId = targetChar.ownerId || '';
      data.targetOwnerUsername = targetChar.ownerUsername || asString(data.targetOwnerUsername);
      data.senderOwnerUsername = senderChar.ownerUsername || asString(data.senderOwnerUsername);
      data.ownerId = senderChar.ownerId || actor.secretCode;
      const roomId = getCharDmRoomId(senderCharId, targetCharId);
      const msg = new Message({
          content, type: 'text',
          senderName: limitText(null, data.senderCharName, CONTENT_LIMITS.label), senderColor: limitText(null, data.senderColor, 64), senderAvatar: asString(data.senderAvatar), senderRole: limitText(null, data.senderRole, CONTENT_LIMITS.label),
          ownerId: data.ownerId, targetName: limitText(null, data.targetCharName, CONTENT_LIMITS.label), targetOwnerId: data.targetOwnerId,
          roomId, isCharDm: true, senderCharId, targetCharId,
          date: asString(data.date), timestamp: new Date()
      });
      const saved = await msg.save();
      const payload = saved.toObject();
    payload.senderOwnerUsername = data.senderOwnerUsername || '';
      payload.targetAvatar = data.targetAvatar || '';
      payload.targetColor = data.targetColor || '';
      payload.targetRole = data.targetRole || '';
      payload.targetOwnerUsername = data.targetOwnerUsername || '';
      const targetSockets = Object.entries(onlineUsers).filter(([,u]) => {
          return u === data.targetOwnerUsername;
      }).map(([id]) => id);
      const senderSockets = Object.entries(onlineUsers).filter(([,u]) => u === data.senderOwnerUsername).map(([id]) => id);
      [...new Set([...targetSockets, ...senderSockets])].forEach(sid => io.to(sid).emit('receive_char_dm', payload));
      await createNotification(
          data.targetOwnerId,
          'reply',
          `(${data.senderCharName}) vous a envoyÃ© un message`,
          data.senderCharName,
          'char-mp',
          {
              myCharId: data.targetCharId,
              otherCharId: data.senderCharId,
              otherCharName: data.senderCharName,
              otherCharAvatar: data.senderAvatar || '',
              otherCharColor: data.senderColor || '',
              otherCharRole: data.senderRole || '',
              otherOwnerId: data.ownerId || '',
              otherOwnerUsername: data.senderOwnerUsername || ''
          }
      );
  });

  socket.on('archive_char_dm_conversation', async (request) => {
      const senderCharId = asId(request?.senderCharId);
      const targetCharId = asId(request?.targetCharId);
      if(!senderCharId || !targetCharId) return;
      const user = await getSocketUser(socket);
      if(!user) return;
      const [senderChar, targetChar] = await Promise.all([
          Character.findById(senderCharId).select('_id ownerId ownerUsername'),
          Character.findById(targetCharId).select('_id ownerId ownerUsername')
      ]);
      if(!senderChar || !targetChar) return;
      const ownsConversation = user.isAdmin || senderChar.ownerId === user.secretCode || targetChar.ownerId === user.secretCode;
      if(!ownsConversation) return;

      const roomId = getCharDmRoomId(senderCharId, targetCharId);
      const liveMessages = await Message.find({ roomId, isCharDm: true }).sort({ timestamp: 1 }).lean();
      if(!liveMessages.length) {
          socket.emit('char_dm_archived', { senderCharId: String(senderCharId), targetCharId: String(targetCharId), archivedCount: 0 });
          return;
      }

      const archiveStamp = new Date();
      const archiveOperations = liveMessages.map(({ _id, ...message }) => ({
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
      await Message.deleteMany({ _id: { $in: liveMessages.map(message => message._id) } });

      const usernames = [senderChar.ownerUsername, targetChar.ownerUsername].filter(Boolean);
      const targetSockets = Object.entries(onlineUsers)
          .filter(([, username]) => usernames.includes(username))
          .map(([socketId]) => socketId);
      const payload = {
          senderCharId: String(senderCharId),
          targetCharId: String(targetCharId),
          archivedCount: liveMessages.length
      };
      [...new Set(targetSockets)].forEach(socketId => io.to(socketId).emit('char_dm_archived', payload));
      if(!targetSockets.length) socket.emit('char_dm_archived', payload);
  });

  socket.on('request_char_dm_history', async (payload) => {
      const { senderCharId, targetCharId, page = 0, pageSize = 20 } = isPlainObject(payload) ? payload : {};
      if(!asId(senderCharId) || !asId(targetCharId)) return;
      // Autorisation : lecture reservee aux proprietaires d'un des deux personnages (ou admin)
      if(!(await canAccessCharDm(socket, senderCharId, targetCharId))) return;
      const roomId = getCharDmRoomId(senderCharId, targetCharId);
      const result = await getMessagePage({ roomId, isCharDm: true }, page, pageSize);
      socket.emit('char_dm_history', {
          roomId,
          senderCharId,
          targetCharId,
          page: result.page,
          pageSize: result.pageSize,
          total: result.total,
          hasMore: result.hasMore,
          msgs: result.items
      });
  });

  socket.on('request_archived_char_convos', async (payload) => {
      // Seuls les personnages de l'utilisateur connecte sont pris en compte (sauf admin)
      const myCharIds = await filterOwnedCharIds(socket, payload?.myCharIds);
      if(!myCharIds.length) return socket.emit('archived_char_convos', []);
      const convos = await getLatestCharConversations(MessageArchive, myCharIds);
      socket.emit('archived_char_convos', await enrichCharConversations(convos));
  });

  socket.on('request_archived_char_dm_history', async (payload) => {
      const { senderCharId, targetCharId, page = 0, pageSize = MESSAGE_ARCHIVE_PAGE_SIZE } = isPlainObject(payload) ? payload : {};
      if(!asId(senderCharId) || !asId(targetCharId)) return;
      if(!(await canAccessCharDm(socket, senderCharId, targetCharId))) return;
      const result = await getArchivedCharDmPage(senderCharId, targetCharId, page, pageSize);
      socket.emit('archived_char_dm_history', {
          senderCharId,
          targetCharId,
          page: result.page,
          pageSize: result.pageSize,
          total: result.total,
          hasMore: result.hasMore,
          msgs: result.items
      });
  });

  // RÃ©cupÃ©rer tous les interlocuteurs d'un perso donnÃ©
  socket.on('request_my_char_convos', async (payload) => {
      const myCharIds = await filterOwnedCharIds(socket, payload?.myCharIds);
      if(!myCharIds.length) return socket.emit('my_char_convos', []);
      const convos = await getLatestCharConversations(Message, myCharIds);
      socket.emit('my_char_convos', await enrichCharConversations(convos));
  });

  // Indicateur "en train d'ecrire" des MP entre personnages : envoye seulement aux proprietaires
  // des deux personnages de la conversation (et non plus a tous les clients).
  async function relayCharDmTyping(data, eventName) {
      if(!isPlainObject(data)) return;
      const roomId = asString(data.roomId);
      const charIds = parseCharDmRoomId(roomId);
      if(!charIds) return;
      if(!(await canAccessCharDm(socket, charIds[0], charIds[1]))) return;
      const payload = { roomId, label: asString(data.label).slice(0, 120) };
      const socketIds = await getCharDmParticipantSocketIds(charIds[0], charIds[1]);
      socketIds.filter(id => id !== socket.id).forEach(id => io.to(id).emit(eventName, payload));
  }

  socket.on('char_dm_typing_start', (data) => relayCharDmTyping(data, 'display_char_dm_typing'));
  socket.on('char_dm_typing_stop', (data) => relayCharDmTyping(data, 'hide_char_dm_typing'));

  socket.on('follow_character', async (payload) => {
      const followerCharId = asId(payload?.followerCharId);
      const targetCharId = asId(payload?.targetCharId);
      if(!followerCharId || !targetCharId || followerCharId === targetCharId) return;
      const user = await getSocketUser(socket);
      // Autorisation : on ne peut suivre qu'avec un de ses propres personnages
      const followerChar = await getOwnedCharacter(user, followerCharId, '_id ownerId ownerUsername name');
      if(!followerChar) return;
      const existingTarget = await Character.findById(targetCharId).select('_id followers').lean();
      if(!existingTarget) return;
      const alreadyFollowing = Array.isArray(existingTarget.followers) && existingTarget.followers.includes(followerCharId);
      // Mise a jour atomique ($addToSet / $pull) : plus de perte d'abonnements en cas de clics simultanes
      const targetChar = await Character.findByIdAndUpdate(
          targetCharId,
          alreadyFollowing ? { $pull: { followers: followerCharId } } : { $addToSet: { followers: followerCharId } },
          { new: true }
      );
      if(!targetChar) return;
      if(!alreadyFollowing) {
          await createNotification(targetChar.ownerId, 'follow', `(${followerChar.name}) vous suit dÃ©sormais`, followerChar.ownerUsername, 'profile', {
              charName: followerChar.name
          });
      }
      await cleanupCharacterFollowers(targetChar);
      const charData = targetChar.toObject(); charData.postCount = await Post.countDocuments({ authorCharId: targetChar._id });
      socket.emit('char_profile_updated', charData);
  });

  socket.on('get_followers_list', async (rawTargetCharId) => {
      const targetCharId = asId(rawTargetCharId);
      if(!targetCharId) return socket.emit('followers_list_data', []);
      const char = await Character.findById(targetCharId);
      const validFollowerIds = await cleanupCharacterFollowers(char);
      if(char && validFollowerIds.length > 0) socket.emit('followers_list_data', await Character.find({ _id: { $in: validFollowerIds } }).select('name avatar role ownerUsername'));
      else socket.emit('followers_list_data', []);
  });

  socket.on('create_room', async (roomData) => {
      if(!isPlainObject(roomData)) return;
      const actor = await resolveActor(socket, roomData.creatorId);
      if(!actor) return;
      const name = asString(roomData.name).trim().slice(0, CONTENT_LIMITS.name);
      if(!name) return;
      const allowedCharacters = Array.isArray(roomData.allowedCharacters) ? roomData.allowedCharacters.map(asString).filter(Boolean) : [];
      await new Room({ name, creatorId: actor.secretCode, allowedCharacters }).save();
      io.to(AUTHENTICATED_ROOM).emit('rooms_data', await Room.find());
  });
  socket.on('delete_room', async (rawRoomId) => {
      const roomId = asId(rawRoomId);
      if (!roomId) return;
      const user = await getSocketUser(socket);
      const room = await Room.findById(roomId).select('_id creatorId').lean();
      // Autorisation : admin ou createur du salon (supprime aussi tout l'historique)
      if (!room || !canManage(user, room.creatorId)) return;
      await Room.deleteOne({ _id: roomId });
      await Message.deleteMany({ roomId: roomId });
      io.to(AUTHENTICATED_ROOM).emit('rooms_data', await Room.find());
      io.emit('force_room_exit', rawRoomId);
  });
  socket.on('join_room', async (roomId) => {
      if (typeof roomId !== 'string' || !roomId || roomId.length > 200) return;
      // Connexion obligatoire pour rejoindre un salon
      if (!socket.data.userId) return socket.emit('room_access_denied', roomId);
      // Salons prives : verification de allowedCharacters ; rooms techniques (owner:*, ombra) interdites
      if (!(await canAccessRoom(await getSocketUser(socket), roomId))) return socket.emit('room_access_denied', roomId);
      socket.join(roomId);
  });
  socket.on('leave_room', (roomId) => { if (typeof roomId === 'string' && roomId) socket.leave(roomId); });
  
  socket.on('request_history', async (data) => {
      const isObj = isPlainObject(data);
      const roomId = asString(isObj ? data.roomId : data);
      if(!roomId) return;
      const sessionUser = await getSocketUser(socket);
      if(!sessionUser || !(await canAccessRoom(sessionUser, roomId))) return socket.emit('room_access_denied', roomId);
      // Messages cibles : ceux du compte connecte uniquement (data.userId ignore)
      const requesterId = sessionUser ? sessionUser.secretCode : '';
      const page = isObj ? data.page : 0;
      const pageSize = isObj ? data.pageSize : 20;
      const query = { roomId: roomId };
      if (requesterId) query.$or = [ { targetName: { $exists: false } }, { targetName: "" }, { ownerId: requesterId }, { targetOwnerId: requesterId } ];
      else query.$or = [{ targetName: { $exists: false } }, { targetName: "" }];
      const result = await getMessagePage(query, page, pageSize);
      socket.emit('history_data', {
          roomId,
          page: result.page,
          pageSize: result.pageSize,
          total: result.total,
          hasMore: result.hasMore,
          msgs: result.items
      });
  });
  socket.on('request_dm_history', async (payload) => {
      const { page = 0, pageSize = 20 } = isPlainObject(payload) ? payload : {};
      const myUsername = asString(payload?.myUsername);
      const targetUsername = asString(payload?.targetUsername);
      if(!myUsername || !targetUsername) return;
      // Autorisation : on ne lit que ses propres MP (sauf admin)
      const user = await getSocketUser(socket);
      if(!user || (user.username !== myUsername && !user.isAdmin)) return;
      const result = await getMessagePage({ roomId: 'dm', $or: [ { senderName: myUsername, targetName: targetUsername }, { senderName: targetUsername, targetName: myUsername } ] }, page, pageSize);
      socket.emit('dm_history_data', {
          target: targetUsername,
          history: result.items,
          page: result.page,
          pageSize: result.pageSize,
          total: result.total,
          hasMore: result.hasMore
      });
  });
  socket.on('request_dm_contacts', async (rawUsername) => {
      const username = asString(rawUsername);
      const user = await getSocketUser(socket);
      if(!username || !user || (user.username !== username && !user.isAdmin)) return socket.emit('dm_contacts_data', []);
      // distinct() au lieu de charger tous les messages privés complets en mémoire
      const [targets, senders] = await Promise.all([
          Message.distinct('targetName', { roomId: 'dm', senderName: username }),
          Message.distinct('senderName', { roomId: 'dm', targetName: username })
      ]);
      const contacts = new Set([...targets, ...senders].filter(other => other && other !== username));
      socket.emit('dm_contacts_data', Array.from(contacts));
  });
  socket.on('dm_delete_history', async (payload) => {
      const targetName = asString(payload?.targetName);
      if(!targetName) return;
      const actor = await getSocketUser(socket);
      if(!actor) return;
      // Un admin peut viser un autre compte via son id public ; sinon : son propre historique
      const ownerCode = resolveOwnerCode(actor, payload?.userId);
      await Message.deleteMany({ ownerId: ownerCode, targetName: targetName });
      io.emit('force_history_refresh', { roomId: 'global' }); 
  });

  socket.on('send_dm', async (data) => {
      if(!isPlainObject(data)) return;
      const sender = asString(data.sender);
      const target = asString(data.target);
      const content = limitMessageContent(socket, data.content, asString(data.type) || 'text');
      if(!sender || !target || !content) return;
      // Anti-usurpation : l'expediteur doit etre l'utilisateur connecte sur cette socket
      const sessionUser = await getSocketUser(socket);
      if(!sessionUser || (sessionUser.username !== sender && !sessionUser.isAdmin)) return;
      data.sender = sender; data.target = target;
      const [senderUser, targetUser] = await Promise.all([
          sessionUser.username === sender ? sessionUser : User.findOne({ username: sender }).select('secretCode').lean(),
          User.findOne({ username: target }).select('secretCode').lean()
      ]);
      const newMessage = new Message({ content, type: asString(data.type) || 'text', senderName: sender, ownerId: senderUser ? senderUser.secretCode : null, targetName: target, targetOwnerId: targetUser ? targetUser.secretCode : null, roomId: 'dm', date: limitText(null, data.date, 40) });
      const savedMsg = await newMessage.save();
            const payload = { _id: savedMsg._id, sender: savedMsg.senderName, target: savedMsg.targetName, content: savedMsg.content, type: savedMsg.type, date: savedMsg.date, timestamp: savedMsg.timestamp };
      const targetSockets = Object.keys(onlineUsers).filter(id => onlineUsers[id] === data.target);
      const senderSockets = Object.keys(onlineUsers).filter(id => onlineUsers[id] === data.sender);
      [...new Set([...targetSockets, ...senderSockets])].forEach(sockId => { io.to(sockId).emit('receive_dm', payload); });
    if (targetUser) await createNotification(targetUser.secretCode, 'reply', `vous a envoyÃ© un message privÃ©`, data.sender, 'dm', { username: data.sender });
  });

  const MESSAGE_RP_FIELDS = ['content', 'type', 'senderName', 'senderColor', 'senderAvatar', 'senderRole', 'partyName', 'partyLogo', 'targetName', 'roomId', 'date', 'replyTo'];

  socket.on('message_rp', async (rawMsgData) => {
    if (!isPlainObject(rawMsgData)) return;
    const roomId = asString(rawMsgData.roomId);
    if (!roomId) return; 
    const actor = await resolveActor(socket, rawMsgData.ownerId);
    if (!actor) return;
    // Liste blanche (pas de _id / timestamp / edited forges) et ownerId impose cote serveur
    const msgData = pickFields(rawMsgData, MESSAGE_RP_FIELDS);
    msgData.roomId = roomId;
    if (!(await canAccessRoom(actor, roomId))) return socket.emit('room_access_denied', roomId);
    msgData.ownerId = resolveOwnerCode(actor, rawMsgData.ownerId);
    if (msgData.targetName !== undefined) msgData.targetName = limitText(null, msgData.targetName, CONTENT_LIMITS.label);
    if (msgData.senderName !== undefined) msgData.senderName = limitText(null, msgData.senderName, CONTENT_LIMITS.label);
    ['senderRole', 'partyName', 'type', 'date', 'senderColor'].forEach(field => { if (msgData[field] !== undefined && msgData[field] !== null) msgData[field] = limitText(null, msgData[field], CONTENT_LIMITS.label); });
    if (msgData.content !== undefined) msgData.content = limitMessageContent(socket, msgData.content, msgData.type || 'text');
    if (!isPlainObject(msgData.replyTo)) delete msgData.replyTo;
    else msgData.replyTo = { id: asString(msgData.replyTo.id).slice(0, 64), author: limitText(null, msgData.replyTo.author, CONTENT_LIMITS.label), content: limitText(null, msgData.replyTo.content, CONTENT_LIMITS.replyQuote) };
    if (msgData.senderName === "Narrateur" && !actor.isAdmin) return;
    if (msgData.targetName) { const targetChar = await Character.findOne({ name: msgData.targetName }).sort({_id: -1}).select('ownerId').lean(); if (targetChar) msgData.targetOwnerId = targetChar.ownerId; }
    const savedMsg = await new Message(msgData).save();
    if (msgData.targetName) {
        // Message cible (aparte) : seulement l'auteur et le destinataire presents dans le salon
        const recipientRooms = new Set([getOwnerRoom(msgData.ownerId), msgData.targetOwnerId ? getOwnerRoom(msgData.targetOwnerId) : null].filter(Boolean));
        const roomSockets = await io.in(roomId).fetchSockets();
        roomSockets.filter(s => recipientRooms.has(s.data?.ownerRoom)).forEach(s => s.emit('message_rp', savedMsg));
        if (!roomSockets.some(s => s.id === socket.id)) socket.emit('message_rp', savedMsg);
    } else {
        io.to(roomId).emit('message_rp', savedMsg);
    }
    const replyToId = asId(msgData.replyTo?.id);
    if (replyToId) {
        const originalMsg = await Message.findById(replyToId).select('ownerId').lean();
        if (originalMsg && originalMsg.ownerId !== msgData.ownerId) await createNotification(originalMsg.ownerId, 'reply', `a rÃ©pondu Ã  votre message`, msgData.senderName, 'chat', { roomId });
    }
    // DÃ©tection des mentions @
    await notifyMentions(msgData.content, msgData.ownerId, () => ['mention', `(${msgData.senderName}) vous a mentionnÃ© dans le chat`, msgData.senderName, 'chat', { roomId }]);
  });

  // Autorisation : auteur du message ou admin
  async function getManageableMessage(socket, rawMsgId) {
      const msgId = asId(rawMsgId);
      if (!msgId) return null;
      const user = await getSocketUser(socket);
      if (!user) return null;
      const msg = await Message.findById(msgId).select('_id ownerId').lean();
      if (!msg || !canManage(user, msg.ownerId)) return null;
      return msg;
  }

  socket.on('delete_message', async (msgId) => {
      const msg = await getManageableMessage(socket, msgId);
      if (!msg) return;
      await Message.deleteOne({ _id: msg._id });
      io.emit('message_deleted', msgId);
  });
  socket.on('edit_message', async (data) => {
      if (!isPlainObject(data)) return;
      const newContent = limitText(socket, data.newContent, CONTENT_LIMITS.message, 'Message');
      if (!newContent) return;
      const msg = await getManageableMessage(socket, data.id);
      if (!msg) return;
      await Message.updateOne({ _id: msg._id }, { content: newContent, edited: true });
      io.emit('message_updated', { id: data.id, newContent });
  });
  socket.on('admin_clear_room', async (rawRoomId) => {
      const roomId = asString(rawRoomId);
      if (!roomId) return;
      if (!(await requireAdmin(socket))) return;
      await Message.deleteMany({ roomId: roomId });
      io.to(roomId).emit('history_cleared');
  });

  const POST_CREATE_FIELDS = ['content', 'mediaUrl', 'mediaType', 'authorCharId', 'authorName', 'authorAvatar', 'authorRole', 'authorColor', 'partyName', 'partyLogo', 'repostPostId', 'date', 'isAnonymous', 'isBreakingNews', 'isArticle', 'isLiveNews', 'liveNewsText', 'isSponsored', 'linkedStockId', 'linkedCompanyName', 'journalName', 'journalLogo', 'urgencyLevel', 'articleTheme', 'poll'];

  socket.on('create_post', async (rawPostData) => {
      if(!isPlainObject(rawPostData)) return;
      const actor = await resolveActor(socket, rawPostData.ownerId);
      if(!actor) return socket.emit('post_error', 'Connexion requise pour publier.');
      // Liste blanche : likes, commentaires, Une, compteur de likes... ne sont pas fixables par le client
      const postData = pickFields(rawPostData, POST_CREATE_FIELDS);
      postData.ownerId = resolveOwnerCode(actor, rawPostData.ownerId);
      if(actor.isAdmin && rawPostData.likeCountDisplay !== undefined) postData.likeCountDisplay = asString(rawPostData.likeCountDisplay);
      postData.authorCharId = asString(postData.authorCharId);
      postData.repostPostId = asString(postData.repostPostId);
      if(postData.content !== undefined) postData.content = limitText(socket, postData.content, postData.isArticle ? CONTENT_LIMITS.article : CONTENT_LIMITS.post, postData.isArticle ? 'Article' : 'Publication');
      ['authorName', 'authorRole', 'partyName', 'journalName', 'linkedCompanyName', 'date'].forEach(field => { if(postData[field] !== undefined && postData[field] !== null) postData[field] = limitText(null, postData[field], CONTENT_LIMITS.label); });
      if(postData.mediaUrl !== undefined && postData.mediaUrl !== null) postData.mediaUrl = limitText(socket, postData.mediaUrl, CONTENT_LIMITS.mediaUrl, 'Lien média');
      if(postData.articleTheme !== undefined && !isPlainObject(postData.articleTheme)) delete postData.articleTheme;
      if(isPlainObject(postData.poll) && Array.isArray(postData.poll.options)) {
          postData.poll = {
              question: limitText(null, postData.poll.question, 300),
              options: postData.poll.options.slice(0, 20).map(option => ({ text: limitText(null, option?.text, 200), voters: [] }))
          };
      } else {
          postData.poll = null;
      }
      let authorChar = null;
      if(postData.authorCharId) {
          authorChar = asId(postData.authorCharId) ? await Character.findById(postData.authorCharId) : null;
          // Anti-usurpation : on ne publie qu'au nom de ses personnages (sauf admin)
          if(authorChar ? !canManage(actor, authorChar.ownerId) : !actor.isAdmin) return socket.emit('post_error', 'Personnage invalide.');
      }
      postData.isLiveNews = !!postData.isLiveNews;
      postData.liveNewsText = String(postData.liveNewsText || '').trim().slice(0, 80);
      if(postData.isLiveNews) {
          if(!authorChar || !isJournalistCharacter(authorChar)) {
              return socket.emit('post_error', 'Seuls les journalistes peuvent mettre une news en direct.');
          }
          if(!postData.liveNewsText) {
              return socket.emit('post_error', 'Ajoute un texte court pour le bandeau du direct.');
          }
          if(!postData.isArticle) {
              postData.content = postData.liveNewsText;
              postData.mediaUrl = '';
              postData.mediaType = '';
              postData.isBreakingNews = false;
              postData.isSponsored = false;
          }
      }
      if(postData.repostPostId) {
          const sourcePost = asId(postData.repostPostId) ? await Post.findById(postData.repostPostId).lean() : null;
          if(sourcePost && !sourcePost.isArticle) {
              const sourceAuthorChar = asId(sourcePost.authorCharId) ? await Character.findById(sourcePost.authorCharId).select('name avatar role color partyName partyLogo').lean() : null;
              postData.quotedPost = {
                  _id: String(sourcePost._id),
                  content: sourcePost.content || '',
                  mediaUrl: sourcePost.mediaUrl || '',
                  mediaType: sourcePost.mediaType || '',
                  authorCharId: sourcePost.authorCharId || '',
                  authorName: sourcePost.authorName || sourceAuthorChar?.name || '',
                  authorAvatar: sourcePost.authorAvatar || sourceAuthorChar?.avatar || '',
                  authorRole: sourcePost.authorRole || sourceAuthorChar?.role || '',
                  authorColor: sourcePost.authorColor || sourceAuthorChar?.color || '',
                  partyName: sourcePost.partyName || sourceAuthorChar?.partyName || '',
                  partyLogo: sourcePost.partyLogo || sourceAuthorChar?.partyLogo || '',
                  date: sourcePost.date || '',
                  timestamp: sourcePost.timestamp || null,
                  isAnonymous: !!sourcePost.isAnonymous,
                  isBreakingNews: !!sourcePost.isBreakingNews,
                  isSponsored: !!sourcePost.isSponsored,
                  linkedCompanyName: sourcePost.linkedCompanyName || ''
              };
          } else {
              postData.repostPostId = '';
              postData.quotedPost = null;
          }
      }
      if(!postData.isArticle && !String(postData.likeCountDisplay || '').trim()) {
          postData.likeCountDisplay = buildAutoLikeCountDisplay(authorChar, postData);
      }
      // Presse ↔ Bourse : un article Économie / Urgent lié à une entreprise fait réagir son cours
      let marketImpactStock = null;
      let marketImpactOldValue = 0;
      if(postData.isArticle && !postData.isSponsored && asId(postData.linkedStockId)
          && ['economie', 'urgent'].includes(postData.urgencyLevel)
          && authorChar && isJournalistCharacter(authorChar)) {
          const direction = rawPostData.marketDirection === 'down' ? -1 : rawPostData.marketDirection === 'up' ? 1 : 0;
          const lastImpactAt = pressMarketImpactAt.get(String(postData.linkedStockId)) || 0;
          if(direction && Date.now() - lastImpactAt >= PRESS_MARKET_COOLDOWN_MS) {
              const stock = await Stock.findById(postData.linkedStockId);
              if(stock && stock.currentValue > 0) {
                  const [min, max] = postData.urgencyLevel === 'urgent' ? [1, 3] : [0.5, 1.5];
                  const pct = Math.round((min + Math.random() * (max - min)) * 100) / 100 * direction;
                  marketImpactOldValue = stock.currentValue;
                  stock.currentValue = Math.max(0, Math.round(stock.currentValue * (1 + pct / 100) * 100) / 100);
                  stock.trend = direction > 0 ? 'croissance' : 'baisse';
                  stock.updatedAt = new Date();
                  marketImpactStock = stock;
                  postData.linkedCompanyName = stock.companyName || postData.linkedCompanyName || '';
                  postData.marketImpact = { stockId: String(stock._id), companyName: stock.companyName || '', pct };
                  pressMarketImpactAt.set(String(stock._id), Date.now());
                  if(pressMarketImpactAt.size > 500) pressMarketImpactAt.clear();
              }
          }
      }
      const savedPost = await new Post(postData).save();
      if(marketImpactStock) {
          await marketImpactStock.save();
          await applyStockValueChange(marketImpactStock, marketImpactOldValue, marketImpactStock.currentValue);
          io.emit('stocks_updated', await getEnrichedStocks());
      }
      if(postData.isLiveNews) await trimLiveNewsOverflow();
      let displayPost = buildDisplayPost(savedPost, authorChar);
      if(displayPost.isLiveNews && !displayPost.isArticle) {
          await broadcastLiveNews();
          await broadcastCosmosTension();
      } else if(displayPost.isArticle) {
          io.emit('new_article', displayPost);
          await broadcastLiveNews();
          await broadcastCosmosTension();
      } else {
          io.emit('new_post', displayPost);
          await broadcastWorldTimeline();
          await broadcastCosmosTension();
      }
      
      const validFollowerIds = await cleanupCharacterFollowers(authorChar);
      if(!postData.isLiveNews && authorChar && validFollowerIds.length > 0) {
          const followersChars = await Character.find({ _id: { $in: validFollowerIds } }).select('ownerId').lean();
          const notifiedOwners = new Set();
          for(const f of followersChars) {
              if(!notifiedOwners.has(f.ownerId)) {
                  await createNotification(f.ownerId, 'follow', `(${postData.authorName}) a publiÃ© un post`, "Feed", 'feed', { postId: String(savedPost._id) });
                  notifiedOwners.add(f.ownerId);
              }
          }
      }
      // DÃ©tection des mentions @ dans les posts
    if (!postData.isLiveNews && !postData.isAnonymous) {
          await notifyMentions(postData.content, postData.ownerId, () => ['mention', `(${postData.authorName}) vous a mentionnÃ© dans un post`, postData.authorName, 'feed', { postId: String(savedPost._id) }]);
      }
      if(displayPost.isArticle) await broadcastWorldTimeline();
  });

  socket.on('delete_post', async (payload) => {
      const postId = asId(typeof payload === 'string' ? payload : payload?.postId);
      if(!postId) return;
      const post = await Post.findById(postId);
      if(!post) return;
      // Autorisation par la session uniquement (payload.ownerId ignore)
      const requester = await getSocketUser(socket);
      const isAdmin = !!requester?.isAdmin;
      if(!requester || (post.ownerId !== requester.secretCode && !isAdmin)) return;
      await Post.findByIdAndDelete(postId);
      io.emit('post_deleted', postId);
            if(post.isArticle || post.isLiveNews) await broadcastLiveNews();
      await broadcastWorldTimeline();
    await broadcastCosmosTension();
      if(isAdmin && requester) {
          await logAdminAction({
              actorUser: requester,
              actionType: 'post_deleted',
              targetType: post.isArticle ? 'article' : 'post',
              targetId: String(post._id),
              targetLabel: post.isArticle ? extractArticleTitle(post.content || '') : (post.authorName || 'Post'),
              message: `${requester.username} a supprimÃ© ${post.isArticle ? 'un article' : 'un post'} de ${post.authorName || 'source inconnue'}`,
              meta: { redirectView: post.isArticle ? 'presse' : 'feed', redirectData: { postId: String(post._id) } },
              includeInTimeline: false
          });
      }
  });

  const ARTICLE_THEME_KEYS = ['name', 'label', 'paper', 'surface', 'ink', 'muted', 'accent'];

  socket.on('edit_post', async (payload) => {
      if(!isPlainObject(payload)) return;
      const postId = asId(payload.postId);
      if(!postId || typeof payload.content !== 'string') return;
      const post = await Post.findById(postId);
      if(!post) return;
      const actor = await getSocketUser(socket);
      if(!actor || (post.ownerId !== actor.secretCode && !actor.isAdmin)) return;
      post.content = limitText(socket, payload.content, post.isArticle ? CONTENT_LIMITS.article : CONTENT_LIMITS.post, post.isArticle ? 'Article' : 'Publication');
      if(isPlainObject(payload.articleTheme)) {
          const currentTheme = post.articleTheme?.toObject ? post.articleTheme.toObject() : { ...(post.articleTheme || {}) };
          post.articleTheme = {
              ...currentTheme,
              ...pickFields(payload.articleTheme, ARTICLE_THEME_KEYS)
          };
      }
      post.edited = true;
      await post.save();
      await emitPostUpdated(post);
        if(post.isArticle || post.isLiveNews) await broadcastLiveNews();
      await broadcastWorldTimeline();
            await broadcastCosmosTension();
  });

  socket.on('like_post', async (payload) => { 
      const postId = asId(payload?.postId);
      const charId = asString(payload?.charId);
      if(!postId || !charId) return;
      const user = await getSocketUser(socket);
      if(!user) return;
      // On ne like qu'avec ses propres personnages (sauf admin)
      if(!user.isAdmin && !(await getOwnedCharacter(user, charId))) return;
      // Bascule atomique : evite les pertes de likes en cas de requetes concurrentes
      let action = 'like';
      let post = await Post.findOneAndUpdate({ _id: postId, likes: { $ne: charId } }, { $addToSet: { likes: charId } }, { new: true });
      if(!post) {
          action = 'unlike';
          post = await Post.findOneAndUpdate({ _id: postId }, { $pull: { likes: charId } }, { new: true });
      }
      if(!post) return;
      await emitPostUpdated(post);
      if (action === 'like' && post.ownerId) {
           const likerChar = asId(charId) ? await Character.findById(charId).select('name').lean() : null;
           await createNotification(post.ownerId, 'like', `(${likerChar ? likerChar.name : "Inconnu"}) a aimÃ© votre post`, "Feed", 'feed', { postId: String(post._id) });
      }
  });

  const COMMENT_FIELDS = ['authorCharId', 'authorName', 'authorAvatar', 'content', 'mediaUrl', 'mediaType', 'date'];

  socket.on('post_comment', async (payload) => {
      const postId = asId(payload?.postId);
      if(!postId || !isPlainObject(payload?.comment)) return;
      const actor = await resolveActor(socket, payload.comment.ownerId);
      if(!actor) return;
      const comment = pickFields(payload.comment, COMMENT_FIELDS);
      COMMENT_FIELDS.forEach(field => { if(comment[field] !== undefined && comment[field] !== null) comment[field] = asString(comment[field]); });
      if(comment.content !== undefined) comment.content = limitText(socket, comment.content, CONTENT_LIMITS.comment, 'Commentaire');
      if(comment.authorName !== undefined) comment.authorName = limitText(null, comment.authorName, CONTENT_LIMITS.label);
      if(comment.mediaUrl !== undefined) comment.mediaUrl = limitText(null, comment.mediaUrl, CONTENT_LIMITS.mediaUrl);
      if(comment.authorCharId && !actor.isAdmin && !(await getOwnedCharacter(actor, comment.authorCharId))) return;
      comment.ownerId = resolveOwnerCode(actor, payload.comment.ownerId);
      comment.id = new mongoose.Types.ObjectId().toString();
      // $push atomique (pas de perte de commentaires concurrents)
      const post = await Post.findByIdAndUpdate(postId, { $push: { comments: comment } }, { new: true });
      if(!post) return;
      await emitPostUpdated(post);
    if (post.ownerId !== comment.ownerId) await createNotification(post.ownerId, 'reply', `(${comment.authorName}) a commentÃ© votre post`, "Feed", 'feed', { postId: String(post._id) });
  });
  socket.on('delete_comment', async (payload) => {
      const postId = asId(payload?.postId);
      const commentId = asString(payload?.commentId);
      if(!postId || !commentId) return;
      const post = await Post.findById(postId).select('_id ownerId authorName comments');
      if(!post) return;
      const comment = post.comments.find(c => c.id === commentId);
      if(!comment) return;
      const requester = await getSocketUser(socket);
      if(!requester) return;
      const isAdmin = !!requester.isAdmin;
      if(comment.ownerId !== requester.secretCode && post.ownerId !== requester.secretCode && !isAdmin) return;
      const updatedPost = await Post.findByIdAndUpdate(postId, { $pull: { comments: { id: commentId } } }, { new: true });
      if(!updatedPost) return;
      await emitPostUpdated(updatedPost);
      if(isAdmin && requester) {
          await logAdminAction({
              actorUser: requester,
              actionType: 'comment_deleted',
              targetType: 'comment',
              targetId: commentId,
              targetLabel: post.authorName || 'Commentaire',
              message: `${requester.username} a supprimÃ© un commentaire sur le post de ${post.authorName || 'source inconnue'}`,
              meta: { redirectView: 'feed', redirectData: { postId: String(post._id) } }
          });
      }
  });

  socket.on('vote_poll', async (payload) => {
      const postId = asId(payload?.postId);
      const optionIndex = asIndex(payload?.optionIndex);
      const charId = asString(payload?.charId);
      if(!postId || optionIndex < 0 || !charId) return;
      const user = await getSocketUser(socket);
      if(!user) return;
      if(!user.isAdmin && !(await getOwnedCharacter(user, charId))) return;
      const votersPath = `poll.options.${optionIndex}.voters`;
      const existsFilter = { _id: postId, [`poll.options.${optionIndex}`]: { $exists: true } };
      // Bascule atomique du vote
      let post = await Post.findOneAndUpdate({ ...existsFilter, [votersPath]: { $ne: charId } }, { $addToSet: { [votersPath]: charId } }, { new: true });
      if(!post) post = await Post.findOneAndUpdate(existsFilter, { $pull: { [votersPath]: charId } }, { new: true });
      if(!post) return;
      // Meme forme enrichie que les autres post_updated (likeCountLabel, authorFollowers...)
      await emitPostUpdated(post);
  });

  socket.on('admin_inject_vote', async (payload) => {
      // Autorisation admin manquante auparavant
      if(!(await requireAdmin(socket))) return;
      const postId = asId(payload?.postId);
      const optionIndex = asIndex(payload?.optionIndex);
      if(!postId || optionIndex < 0) return;
      // Borne : un count enorme bloquait l'event loop et gonflait le document
      const loopCount = Math.max(1, Math.min(MAX_INJECTED_VOTES, Math.floor(Number(payload?.count) || 1)));
      const fakeIds = [];
      const stamp = Date.now();
      for (let i = 0; i < loopCount; i++) {
          fakeIds.push('injected_' + stamp + '_' + Math.random().toString(36).substr(2,5) + i);
      }
      const post = await Post.findOneAndUpdate(
          { _id: postId, [`poll.options.${optionIndex}`]: { $exists: true } },
          { $push: { [`poll.options.${optionIndex}.voters`]: { $each: fakeIds } } },
          { new: true }
      );
      if(!post) return;
      await emitPostUpdated(post);
  });
  
  socket.on('mark_notifications_read', async () => {
      const user = await getSocketUser(socket);
      if(!user) return;
      await Notification.updateMany({ targetOwnerId: user.secretCode, isRead: false }, { isRead: true });
      socket.emit('notifications_read_confirmed');
  });
  socket.on('typing_start', (data) => { if(isPlainObject(data) && typeof data.roomId === 'string') socket.to(data.roomId).emit('display_typing', data); });
  socket.on('typing_stop', (data) => { if(isPlainObject(data) && typeof data.roomId === 'string') socket.to(data.roomId).emit('hide_typing', data); });
  
  socket.on('save_theme', async (payload) => {
      const theme = asString(payload?.theme);
      if(!theme) return;
      const user = await getSocketUser(socket);
      if(!user) return;
      await User.updateOne({ _id: user._id }, { uiTheme: theme.slice(0, 50) });
      socket.emit('theme_saved', theme);
  });

  socket.on('typing_feed_start', (data) => { socket.broadcast.emit('display_feed_typing', data); });
  socket.on('typing_feed_stop', (data) => { socket.broadcast.emit('hide_feed_typing', data); });

  // PRESSE
  socket.on('request_presse', async () => {
      const articles = await Post.find({ isArticle: true }).sort({ isHeadline: -1, timestamp: -1 }).limit(50).lean();
      socket.emit('presse_data', articles);
  });

  // Lien partagé vers un article (#article=ID) : un seul document
  socket.on('request_article', async (payload) => {
      const articleId = asId(typeof payload === 'string' ? payload : payload?.id);
      const article = articleId ? await Post.findOne({ _id: articleId, isArticle: true }).lean() : null;
      if(!article) return socket.emit('article_not_found', { id: articleId || '' });
      socket.emit('article_data', article);
  });

  // Page d'un journal : métadonnées légères (pas le contenu des articles)
  socket.on('request_journal_page', async (payload) => {
      const name = asString(payload?.name).trim().slice(0, 120);
      if(!name) return;
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const filter = { isArticle: true, journalName: new RegExp(`^${escaped}$`, 'i') };
      const [rows, total] = await Promise.all([
          Post.find(filter)
              .select('_id content authorName authorAvatar authorCharId journalName journalLogo urgencyLevel isSponsored linkedCompanyName isHeadline isLiveNews timestamp date articleTheme.accent marketImpact')
              .sort({ timestamp: -1 }).limit(60).lean(),
          Post.countDocuments(filter)
      ]);
      const journalists = new Map();
      const articles = rows.map(row => {
          const key = row.authorCharId || row.authorName || '';
          if(key && !journalists.has(key)) journalists.set(key, { name: row.authorName || '', avatar: row.authorAvatar || '', count: 0 });
          if(key) journalists.get(key).count += 1;
          const { content, ...meta } = row;
          return { ...meta, title: extractArticleTitle(content || '') || '' };
      });
      socket.emit('journal_page', {
          name: rows[0]?.journalName || name,
          logo: (rows.find(row => row.journalLogo) || {}).journalLogo || '',
          total,
          journalists: [...journalists.values()].sort((a, b) => b.count - a.count).slice(0, 24),
          articles
      });
  });

  socket.on('set_headline', async (payload) => {
      const user = await getSocketUser(socket);
      if(!user || !user.isAdmin) return;
      const postId = asId(payload?.postId);
      const value = !!payload?.value;
      if(value && !postId) return;
      await Post.updateMany({ isHeadline: true }, { isHeadline: false });
      if(value) await Post.findByIdAndUpdate(postId, { isHeadline: true });
      const articles = await Post.find({ isArticle: true }).sort({ isHeadline: -1, timestamp: -1 }).limit(50).lean();
      io.emit('presse_data', articles);
      const headline = value ? await Post.findById(postId) : null;
      await logAdminAction({
          actorUser: user,
          actionType: 'headline_set',
          targetType: 'article',
          targetId: postId || '',
          targetLabel: headline ? extractArticleTitle(headline.content || '') : 'Une presse',
          message: value
              ? `${user.username} a dÃ©fini une nouvelle Une: ${extractArticleTitle(headline?.content || '')}`
              : `${user.username} a retirÃ© la Une actuelle`,
          meta: { redirectView: 'presse', redirectData: { articleId: postId } },
          includeInTimeline: true,
          timelineType: 'article',
          timelineTone: 'article'
      });
  });

  socket.on('set_live_news', async ({ postId, value }) => {
      const user = await getSocketUser(socket);
      if(!user || !user.isAdmin) return;
      const post = await Post.findById(postId);
      if(!post || !post.isArticle) return;
      post.isLiveNews = !!value;
      await post.save();
      await emitPostUpdated(post);
      await broadcastLiveNews();
      await broadcastCosmosTension();
  });

  // ACTUALITÃ‰S
  socket.on('request_events', async () => {
      socket.emit('events_data', await getEventsPayload());
  });
  socket.on('create_event', async (data) => {
      const user = await getSocketUser(socket);
      if(!user || !user.isAdmin) return;
      const ev = new Event(data);
      await ev.save();
      io.emit('events_data', await getEventsPayload());
      await logAdminAction({
          actorUser: user,
          actionType: 'event_created',
          targetType: 'event',
          targetId: String(ev._id),
          targetLabel: ev.evenement || 'Ã‰vÃ©nement',
          message: `${user.username} a publiÃ© un Ã©vÃ©nement: ${ev.evenement}`,
          meta: { redirectView: 'actualites', redirectData: { eventId: String(ev._id) } },
          includeInTimeline: true,
          timelineType: 'event',
          timelineTone: 'event'
      });
      await broadcastCosmosTension();
  });
  socket.on('delete_event', async (id) => {
      const user = await getSocketUser(socket);
      if(!user || !user.isAdmin) return;
      const event = await Event.findById(id);
      await Event.findByIdAndDelete(id);
      io.emit('events_data', await getEventsPayload());
      await broadcastWorldTimeline();
    await broadcastCosmosTension();
      if(event) {
          await logAdminAction({
              actorUser: user,
              actionType: 'event_deleted',
              targetType: 'event',
              targetId: String(event._id),
              targetLabel: event.evenement || 'Ã‰vÃ©nement',
              message: `${user.username} a supprimÃ© l'Ã©vÃ©nement: ${event.evenement}`,
              meta: { redirectView: 'actualites', redirectData: { eventId: String(event._id) } }
          });
      }
  });

  // OMBRA
  socket.on('ombra_join', async () => {
      socket.join('ombra');
      const history = await OmbraMessage.find().sort({ timestamp: -1 }).limit(60).lean();
      // ownerId = code secret de l'auteur : jamais diffuse (anonymat + fuite d'identifiant). Le client ne l'utilise pas.
      socket.emit('ombra_history', history.reverse().map(msg => ({ ...msg, ownerId: null })));
  });
  socket.on('ombra_leave', () => { socket.leave('ombra'); });
  socket.on('ombra_message', async (payload) => {
      const alias = asString(payload?.alias);
      const content = limitText(socket, payload?.content, CONTENT_LIMITS.message, 'Message');
      const date = limitText(null, payload?.date, 40);
      if(!alias || !content) return;
      const actor = await getSocketUser(socket);
      // Alias impose par le serveur pour un compte connecte (pas d'usurpation d'alias)
      const effectiveAlias = (actor && actor.ombraAlias) || alias;
      const msg = new OmbraMessage({ alias: effectiveAlias, content, date, ownerId: actor ? actor.secretCode : null });
      await msg.save();
      io.to('ombra').emit('ombra_message', { _id: msg._id.toString(), alias: effectiveAlias, content, date, ownerId: null });
  });
  socket.on('ombra_delete_message', async (payload) => {
      const msgId = asId(payload?.msgId);
      if(!msgId) return;
      const msg = await OmbraMessage.findById(msgId);
      if(!msg) return;
      const user = await getSocketUser(socket);
      if(!user) return;
      if(msg.ownerId === user.secretCode || user.isAdmin) {
          await OmbraMessage.findByIdAndDelete(msgId);
          io.to('ombra').emit('ombra_message_deleted', msgId);
      }
  });

  // Personnages de tous les utilisateurs en ligne (pour sidebar droite)
  socket.on('request_all_chars_online', async () => {
      const onlineNames = new Set(Object.values(onlineUsers));
      const chars = await Character.find({ ownerUsername: { $in: Array.from(onlineNames) } }).select('_id name avatar color role ownerUsername').lean();
      const result = chars.map(c => ({
          _id: c._id, name: c.name, avatar: c.avatar, color: c.color,
          role: c.role, ownerUsername: c.ownerUsername
      }));
      socket.emit('all_chars_online', result);
  });

  // Chercher des personnages (pour nouvelle conversation MP)
  socket.on('search_chars', async (payload) => {
      const query = asString(payload?.query).trim().slice(0, 100);
      if(!query) return socket.emit('chars_search_results', []);
      // Regex echappee : evite l'injection d'operateurs et le ReDoS
      const chars = await Character.find({ name: { $regex: escapeRegex(query), $options: 'i' } }).select('_id name avatar color role ownerId ownerUsername').limit(10).lean();
      socket.emit('chars_search_results', chars.map(c => ({
          _id: c._id, name: c.name, avatar: c.avatar, color: c.color,
          role: c.role, ownerId: c.ownerId, ownerUsername: c.ownerUsername
      })));
  });

  // ========== [CITÃ‰S] SOCKET EVENTS ==========
  socket.on('request_cities', async () => {
      const cities = await City.find().sort({ archipel: 1, name: 1 });
      socket.emit('cities_data', cities);
  });

  socket.on('admin_update_city', async ({ cityId, president, population, baseEDC, trend, flag, customPct, capitale }) => {
      // VÃ©rifier que l'expÃ©diteur est admin
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;

      // Multiplicateurs rÃ©alistes (variations douces sur gros chiffres)
      const TREND_MULT = {
          croissance_forte: 1.015,  // +1,5 %
          croissance:       1.007,  // +0,7 %
          stable:           1.000,  // 0 %
          baisse:           0.993,  // -0,7 %
          chute:            0.985   // -1,5 %
      };

      const city = await City.findById(cityId);
      if(!city) return;

      if(president !== undefined && president !== null) city.president = president;
      if(population !== undefined && population !== null) city.population = Number(population);
      if(flag       !== undefined && flag !== null)       city.flag = flag;
      if(capitale   !== undefined)                        city.capitale = capitale || null;

      if(baseEDC !== undefined && baseEDC !== null) {
          city.baseEDC = Number(baseEDC);
          city.historyEDC.push({ value: Number(baseEDC), date: new Date() });
          if(city.historyEDC.length > 30) city.historyEDC.shift();
      }

      // Variation par tendance prÃ©dÃ©finie
      if(trend !== undefined && trend !== null) {
          city.trend = trend;
          const mult = TREND_MULT[trend] || 1;
          const newEDC = Math.round(city.baseEDC * mult);
          city.baseEDC = newEDC;
          city.historyEDC.push({ value: newEDC, date: new Date() });
          if(city.historyEDC.length > 30) city.historyEDC.shift();
      }

      // Variation par pourcentage personnalisÃ©
      if(customPct !== undefined && customPct !== null) {
          const mult = 1 + (Number(customPct) / 100);
          const newEDC = Math.round(city.baseEDC * mult);
          city.baseEDC = Math.max(0, newEDC);
          city.historyEDC.push({ value: city.baseEDC, date: new Date() });
          if(city.historyEDC.length > 30) city.historyEDC.shift();
      }

      city.updatedAt = new Date();
      await city.save();
      socket.emit('city_save_success');

      const cities = await City.find().sort({ archipel: 1, name: 1 });
      io.emit('cities_data', cities);
  });
  // ========== [FIN CITÃ‰S SOCKET] ==========

  // ========== [DIPLOMATIE] SOCKET EVENTS ==========
    const DIPLO_STATUS_VALUES = new Set(['allie', 'pacte_defensif', 'axe_economique', 'coalition_gouvernementale', 'coalition_electorale', 'soutien_strategique', 'pacte_non_agression', 'partenariat', 'neutre', 'observateur', 'tension', 'opposition_parlementaire', 'rivalite_electorale', 'rivalite_ideologique', 'sanction', 'guerre_commerciale', 'blocus', 'hostile', 'contentieux_territorial', 'conflit_froid', 'insurrection_proxy', 'guerre']);
    const DIPLO_GROUPABLE_STATUSES = new Set(['allie', 'pacte_defensif', 'axe_economique', 'coalition_gouvernementale', 'coalition_electorale', 'soutien_strategique']);
    const DIPLO_COLLECTIVE_CONFLICT_STATUSES = new Set(['tension', 'sanction', 'guerre_commerciale', 'blocus', 'hostile', 'contentieux_territorial', 'conflit_froid', 'insurrection_proxy', 'guerre']);
  const DIPLO_CONTEXT_VALUES = new Set(['general', 'pacte_defensif', 'axe_economique', 'coalition_gouvernementale', 'coalition_electorale', 'soutien_strategique', 'mediation', 'opposition_parlementaire', 'rivalite_electorale', 'rivalite_ideologique', 'guerre_commerciale', 'contentieux_territorial', 'insurrection_proxy']);

  function normalizePartyKey(name = '') {
      return String(name || '').trim().toLowerCase().replace(/\s+/g, '-');
  }

  function buildDiploGroupKey(scope, entityKeys) {
      return `${scope}:${entityKeys.join('|')}:${Date.now()}`;
  }

  function buildPairList(items) {
      const pairs = [];
      for(let i = 0; i < items.length - 1; i++) {
          for(let j = i + 1; j < items.length; j++) pairs.push([items[i], items[j]]);
      }
      return pairs;
  }

  async function getPoliticalPartiesCatalog() {
      const chars = await Character.find({ partyName: { $exists: true, $ne: '' } }).select('partyName partyLogo').lean();
      const catalog = new Map();
      chars.forEach(char => {
          const name = String(char.partyName || '').trim();
          if(!name) return;
          const key = normalizePartyKey(name);
          const current = catalog.get(key) || { key, name, logo: '' };
          if(!current.logo && char.partyLogo) current.logo = char.partyLogo;
          catalog.set(key, current);
      });
      return [...catalog.values()].sort((left, right) => left.name.localeCompare(right.name, 'fr'));
  }

  async function getCitySnapshotsByIds(cityIds = []) {
      const ids = [...new Set((Array.isArray(cityIds) ? cityIds : []).map(id => String(id || '').trim()).filter(Boolean))];
      if(!ids.length) return [];
      const cities = await City.find({ _id: { $in: ids } }).select('name flag').lean();
      const cityMap = new Map(cities.map(city => [String(city._id), city]));
      return ids.map(id => {
          const city = cityMap.get(id);
          if(!city) return null;
          return {
              scope: 'city',
              key: id,
              id: `city:${id}`,
              name: city.name,
              logo: city.flag || ''
          };
      }).filter(Boolean);
  }

  async function getPartySnapshotsByKeys(partyKeys = []) {
      const keys = [...new Set((Array.isArray(partyKeys) ? partyKeys : []).map(key => String(key || '').trim()).filter(Boolean))];
      if(!keys.length) return [];
      const catalog = await getPoliticalPartiesCatalog();
      const partyMap = new Map(catalog.map(party => [party.key, party]));
      return keys.map(key => {
          const party = partyMap.get(key);
          if(!party) return null;
          return {
              scope: 'party',
              key,
              id: `party:${key}`,
              name: party.name,
              logo: party.logo || ''
          };
      }).filter(Boolean);
  }

  async function getDiplomacyRelationsPayload() {
      const [cityRelations, partyRelations, mixedRelations] = await Promise.all([
          CityRelation.find()
              .populate('cityA', 'name flag archipel')
              .populate('cityB', 'name flag archipel')
              .sort({ updatedAt: -1 }),
          PartyRelation.find().sort({ updatedAt: -1 }).lean(),
          MixedRelation.find().sort({ updatedAt: -1 }).lean()
      ]);

      const cityPayload = cityRelations.map(relation => ({
          ...(relation.toObject ? relation.toObject() : relation),
          relationScope: 'city'
      }));
      const partyPayload = partyRelations.map(relation => ({
          ...relation,
          relationScope: 'party'
      }));

      const mixedPayload = mixedRelations.map(relation => ({
          ...relation,
          relationScope: 'mixed'
      }));

      return [...cityPayload, ...partyPayload, ...mixedPayload]
          .sort((left, right) => new Date(right.updatedAt || 0) - new Date(left.updatedAt || 0));
  }

  // Diffusion globale (target === io) : regroupee (debounce) et seulement si le contenu a change.
  // Une socket qui demande explicitement les donnees les recoit toujours immediatement.
  async function emitDiplomacyRelations(target) {
      if(target !== io) {
          target.emit('city_relations_data', await getDiplomacyRelationsPayload());
          return;
      }
      scheduleDiplomacyBroadcast(getDiplomacyRelationsPayload);
  }

    async function saveCityRelationPair(idA, idB, payload, relationId = null) {
      const [safeA, safeB] = [String(idA), String(idB)].sort();
      let relation;
      if(relationId) {
          relation = await CityRelation.findById(relationId);
      } else {
          relation = await CityRelation.findOne({
              $or: [
                  { cityA: safeA, cityB: safeB },
                  { cityA: safeB, cityB: safeA }
              ]
          });
      }
      if(!relation) relation = new CityRelation({ cityA: safeA, cityB: safeB });
      relation.cityA = safeA;
      relation.cityB = safeB;
      relation.status = payload.status;
      relation.contextCategory = payload.contextCategory;
      relation.description = payload.description;
      relation.initiatedBy = payload.initiatedBy;
      relation.allianceGroupKey = payload.allianceGroupKey || '';
      relation.allianceGroupName = payload.allianceGroupName || '';
      if(payload.sinceDate) relation.since = payload.sinceDate;
      await relation.save();
  }

    async function savePartyRelationPair(partyA, partyB, payload, relationId = null) {
      const [leftParty, rightParty] = [partyA, partyB].sort((left, right) => left.key.localeCompare(right.key));
      let relation;
      if(relationId) {
          relation = await PartyRelation.findById(relationId);
      } else {
          relation = await PartyRelation.findOne({
              $or: [
                  { 'partyA.key': leftParty.key, 'partyB.key': rightParty.key },
                  { 'partyA.key': rightParty.key, 'partyB.key': leftParty.key }
              ]
          });
      }
      if(!relation) relation = new PartyRelation({ partyA: leftParty, partyB: rightParty });
      relation.partyA = leftParty;
      relation.partyB = rightParty;
      relation.status = payload.status;
      relation.contextCategory = payload.contextCategory;
      relation.description = payload.description;
      relation.initiatedBy = payload.initiatedBy;
      relation.allianceGroupKey = payload.allianceGroupKey || '';
      relation.allianceGroupName = payload.allianceGroupName || '';
      if(payload.sinceDate) relation.since = payload.sinceDate;
      await relation.save();
  }

  async function resolveAllianceMemberCityIds(allianceGroupKey, fallbackCityIds = []) {
      if(allianceGroupKey) {
          const allianceRelations = await CityRelation.find({ allianceGroupKey }).select('cityA cityB').lean();
          const memberIds = new Set();
          allianceRelations.forEach(relation => {
              if(relation.cityA) memberIds.add(String(relation.cityA));
              if(relation.cityB) memberIds.add(String(relation.cityB));
          });
          if(memberIds.size >= 2) return [...memberIds].sort();
      }

      return [...new Set((Array.isArray(fallbackCityIds) ? fallbackCityIds : [])
          .map(id => String(id || '').trim())
          .filter(Boolean))].sort();
  }

  async function resolveAllianceMemberPartyKeys(allianceGroupKey, fallbackPartyKeys = []) {
      if(allianceGroupKey) {
          const allianceRelations = await PartyRelation.find({ allianceGroupKey }).select('partyA partyB').lean();
          const memberKeys = new Set();
          allianceRelations.forEach(relation => {
              if(relation.partyA?.key) memberKeys.add(String(relation.partyA.key));
              if(relation.partyB?.key) memberKeys.add(String(relation.partyB.key));
          });
          if(memberKeys.size >= 2) return [...memberKeys].sort();
      }

      return [...new Set((Array.isArray(fallbackPartyKeys) ? fallbackPartyKeys : [])
          .map(key => String(key || '').trim())
          .filter(Boolean))].sort();
  }

  async function saveMixedRelation(payload, relationId = null) {
      let relation;
      if(relationId) {
          relation = await MixedRelation.findById(relationId);
      } else {
          relation = await MixedRelation.findOne({
              sourceAllianceGroupKey: payload.sourceAllianceGroupKey,
              'targetEntity.scope': payload.targetEntity.scope,
              'targetEntity.key': payload.targetEntity.key
          });
      }
      if(!relation) relation = new MixedRelation();
      relation.sourceAllianceScope = payload.sourceAllianceScope;
      relation.sourceAllianceGroupKey = payload.sourceAllianceGroupKey;
      relation.sourceAllianceGroupName = payload.sourceAllianceGroupName || '';
      relation.sourceEntities = payload.sourceEntities || [];
      relation.targetEntity = payload.targetEntity;
      relation.status = payload.status;
      relation.contextCategory = payload.contextCategory;
      relation.description = payload.description;
      relation.initiatedBy = payload.initiatedBy;
      if(payload.sinceDate) relation.since = payload.sinceDate;
      await relation.save();
  }

  async function syncMixedRelationsForAlliance(scope, allianceGroupKey, allianceGroupName = '') {
      const safeGroupKey = String(allianceGroupKey || '').trim();
      if(!safeGroupKey) return;

      const sourceEntities = scope === 'party'
          ? await getPartySnapshotsByKeys(await resolveAllianceMemberPartyKeys(safeGroupKey, []))
          : await getCitySnapshotsByIds(await resolveAllianceMemberCityIds(safeGroupKey, []));

      if(!sourceEntities.length) {
          await MixedRelation.deleteMany({ sourceAllianceGroupKey: safeGroupKey });
          return;
      }

      await MixedRelation.updateMany(
          { sourceAllianceGroupKey: safeGroupKey },
          {
              $set: {
                  sourceAllianceScope: scope,
                  sourceAllianceGroupName: allianceGroupName || '',
                  sourceEntities
              }
          }
      );
  }

  socket.on('request_city_relations', async () => {
      await emitDiplomacyRelations(socket);
  });

  socket.on('request_political_parties', async () => {
      socket.emit('political_parties_data', await getPoliticalPartiesCatalog());
  });

    socket.on('admin_upsert_city_relation', async ({ relationId, relationScope, cityAId, cityBId, cityIds, partyKeys, status, contextCategory, description, initiatedBy, since, allianceGroupKey, allianceGroupName }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;

      const scope = relationScope === 'party' ? 'party' : 'city';
      const safeStatus = DIPLO_STATUS_VALUES.has(status) ? status : 'neutre';
      const safeContext = DIPLO_CONTEXT_VALUES.has(contextCategory) ? contextCategory : 'general';
      const payload = {
          status: safeStatus,
          contextCategory: safeContext,
          description: description || '',
          initiatedBy: initiatedBy || '',
          sinceDate: since ? new Date(since) : null,
          allianceGroupKey: '',
          allianceGroupName: ''
      };

      if(scope === 'party') {
          const partyCatalog = await getPoliticalPartiesCatalog();
          const catalogMap = new Map(partyCatalog.map(party => [party.key, party]));
          const normalizedPartyKeys = [...new Set((Array.isArray(partyKeys) ? partyKeys : []).map(key => String(key || '').trim()).filter(Boolean))]
              .sort();
          const parties = normalizedPartyKeys.map(key => catalogMap.get(key)).filter(Boolean);
          if(parties.length < 2) return;
          if(!DIPLO_GROUPABLE_STATUSES.has(safeStatus) && parties.length !== 2) return;

          const shouldPersistAllianceGroup = parties.length >= 2 && (
              Boolean(String(allianceGroupName || '').trim())
              || Boolean(String(allianceGroupKey || '').trim())
              || (DIPLO_GROUPABLE_STATUSES.has(safeStatus) && parties.length > 2)
          );
          const groupKey = shouldPersistAllianceGroup
              ? (allianceGroupKey || buildDiploGroupKey('party', parties.map(party => party.key)))
              : '';
          payload.allianceGroupKey = groupKey;
          payload.allianceGroupName = groupKey ? String(allianceGroupName || '').trim() : '';

          if(allianceGroupKey) await PartyRelation.deleteMany({ allianceGroupKey });

          if(groupKey) {
              const pairs = buildPairList(parties);
              for(const [partyA, partyB] of pairs) {
                  await savePartyRelationPair(partyA, partyB, payload);
              }
              await syncMixedRelationsForAlliance('party', groupKey, payload.allianceGroupName);
          } else {
              await savePartyRelationPair(parties[0], parties[1], payload, relationId || null);
          }

          await emitDiplomacyRelations(io);
              await broadcastCosmosTension();
          return;
      }

      const normalizedCityIds = [...new Set(
          (Array.isArray(cityIds) && cityIds.length ? cityIds : [cityAId, cityBId])
              .map(id => String(id || '').trim())
              .filter(Boolean)
      )].sort();
      if(normalizedCityIds.length < 2) return;
      if(!DIPLO_GROUPABLE_STATUSES.has(safeStatus) && normalizedCityIds.length !== 2) return;

      const shouldPersistAllianceGroup = normalizedCityIds.length >= 2 && (
          Boolean(String(allianceGroupName || '').trim())
          || Boolean(String(allianceGroupKey || '').trim())
          || (DIPLO_GROUPABLE_STATUSES.has(safeStatus) && normalizedCityIds.length > 2)
      );
      const groupKey = shouldPersistAllianceGroup
          ? (allianceGroupKey || buildDiploGroupKey('city', normalizedCityIds))
          : '';
      payload.allianceGroupKey = groupKey;
      payload.allianceGroupName = groupKey ? String(allianceGroupName || '').trim() : '';

      if(allianceGroupKey) await CityRelation.deleteMany({ allianceGroupKey });

      if(groupKey) {
          const pairs = buildPairList(normalizedCityIds);
          for(const [idA, idB] of pairs) {
              await saveCityRelationPair(idA, idB, payload);
          }
          await syncMixedRelationsForAlliance('city', groupKey, payload.allianceGroupName);
      } else {
          await saveCityRelationPair(normalizedCityIds[0], normalizedCityIds[1], payload, relationId || null);
      }

      await emitDiplomacyRelations(io);
      await broadcastCosmosTension();
  });

  socket.on('admin_delete_city_relation', async ({ relationId, relationScope, allianceGroupKey }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;

      const scope = relationScope === 'party' ? 'party' : 'city';
      const Model = scope === 'party' ? PartyRelation : CityRelation;

      if(allianceGroupKey) {
          await Model.deleteMany({ allianceGroupKey });
          await MixedRelation.deleteMany({ sourceAllianceGroupKey: allianceGroupKey });
      } else if(relationId) {
          const deleted = await Model.findByIdAndDelete(relationId);
          if(!deleted) await MixedRelation.findByIdAndDelete(relationId);
      }

      await emitDiplomacyRelations(io);
      await broadcastCosmosTension();
  });

  socket.on('admin_upsert_collective_conflict', async ({ allianceGroupKey, sourceCityIds, targetCityIds, status, contextCategory, description, initiatedBy, since }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;

      const safeStatus = DIPLO_COLLECTIVE_CONFLICT_STATUSES.has(status) ? status : '';
      if(!safeStatus) return;

      const allianceMemberIds = await resolveAllianceMemberCityIds(allianceGroupKey, sourceCityIds);
      if(allianceMemberIds.length < 2) return;

      const allianceMemberSet = new Set(allianceMemberIds);
      const normalizedTargetIds = [...new Set((Array.isArray(targetCityIds) ? targetCityIds : [])
          .map(id => String(id || '').trim())
          .filter(id => id && !allianceMemberSet.has(id)))].sort();
      if(!normalizedTargetIds.length) return;

      const payload = {
          status: safeStatus,
          contextCategory: DIPLO_CONTEXT_VALUES.has(contextCategory) ? contextCategory : 'general',
          description: description || '',
          initiatedBy: initiatedBy || '',
          sinceDate: since ? new Date(since) : null,
          allianceGroupKey: ''
      };

      for(const memberId of allianceMemberIds) {
          for(const targetId of normalizedTargetIds) {
              await saveCityRelationPair(memberId, targetId, payload);
          }
      }

      await emitDiplomacyRelations(io);
      await broadcastCosmosTension();
  });

  socket.on('admin_upsert_collective_relation_to_entity', async ({ relationScope, allianceGroupKey, targetEntityScope, targetEntityKey, relationId, status, contextCategory, description, initiatedBy, since }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;

      const scope = relationScope === 'party' ? 'party' : 'city';
      const safeStatus = DIPLO_STATUS_VALUES.has(status) ? status : '';
      const safeTargetEntityScope = targetEntityScope === 'party' ? 'party' : 'city';
      const safeTargetEntityKey = String(targetEntityKey || '').trim();
      if(!safeStatus || !safeTargetEntityKey) return;

      const payload = {
          status: safeStatus,
          contextCategory: DIPLO_CONTEXT_VALUES.has(contextCategory) ? contextCategory : 'general',
          description: description || '',
          initiatedBy: initiatedBy || '',
          sinceDate: since ? new Date(since) : null,
          allianceGroupKey: '',
          allianceGroupName: ''
      };

      if(scope !== safeTargetEntityScope) {
          const sourceEntities = scope === 'party'
              ? await getPartySnapshotsByKeys(await resolveAllianceMemberPartyKeys(allianceGroupKey, []))
              : await getCitySnapshotsByIds(await resolveAllianceMemberCityIds(allianceGroupKey, []));
          if(sourceEntities.length < 2) return;

          const sourceEntityIds = new Set(sourceEntities.map(entity => entity.id));
          const targetEntity = safeTargetEntityScope === 'party'
              ? (await getPartySnapshotsByKeys([safeTargetEntityKey]))[0]
              : (await getCitySnapshotsByIds([safeTargetEntityKey]))[0];
          if(!targetEntity || sourceEntityIds.has(targetEntity.id)) return;

          const sourceAllianceName = scope === 'party'
              ? (await PartyRelation.findOne({ allianceGroupKey }).select('allianceGroupName').lean())?.allianceGroupName || ''
              : (await CityRelation.findOne({ allianceGroupKey }).select('allianceGroupName').lean())?.allianceGroupName || '';

          await saveMixedRelation({
              sourceAllianceScope: scope,
              sourceAllianceGroupKey: allianceGroupKey,
              sourceAllianceGroupName: sourceAllianceName,
              sourceEntities,
              targetEntity,
              status: safeStatus,
              contextCategory: payload.contextCategory,
              description: payload.description,
              initiatedBy: payload.initiatedBy,
              sinceDate: payload.sinceDate
          }, relationId || null);

          await emitDiplomacyRelations(io);
          await broadcastCosmosTension();
          return;
      }

      if(scope === 'party') {
          const partyCatalog = await getPoliticalPartiesCatalog();
          const catalogMap = new Map(partyCatalog.map(party => [party.key, party]));
          const allianceMemberKeys = await resolveAllianceMemberPartyKeys(allianceGroupKey, []);
          if(allianceMemberKeys.length < 2) return;
          if(allianceMemberKeys.includes(safeTargetEntityKey)) return;

          const targetParty = catalogMap.get(safeTargetEntityKey);
          if(!targetParty) return;

          for(const memberKey of allianceMemberKeys) {
              const memberParty = catalogMap.get(memberKey);
              if(!memberParty) continue;
              await savePartyRelationPair(memberParty, targetParty, payload);
          }

          await emitDiplomacyRelations(io);
          await broadcastCosmosTension();
          return;
      }

      const allianceMemberIds = await resolveAllianceMemberCityIds(allianceGroupKey, []);
      if(allianceMemberIds.length < 2) return;
      if(allianceMemberIds.includes(safeTargetEntityKey)) return;

      for(const memberId of allianceMemberIds) {
          await saveCityRelationPair(memberId, safeTargetEntityKey, payload);
      }

      await emitDiplomacyRelations(io);
      await broadcastCosmosTension();
  });
  // ========== [FIN DIPLOMATIE SOCKET] ==========

  // ========== [CARTES] SOCKET EVENTS ==========
  const allowedMapKeys = new Set(['archipel-pacifique', 'ancienne-archipel', 'archipel-sableuse']);
  const allowedMarkerCategories = new Set(['general', 'port', 'airport', 'company', 'military', 'breaking-news']);
  const allowedOverlayModes = new Set(['territory', 'danger']);

  function sanitizeHexColor(value, fallback) {
      const normalized = String(value || '').trim();
      return /^#[0-9a-fA-F]{6}$/.test(normalized) ? normalized : fallback;
  }

  function sanitizeOverlayTargetIds(targetIds) {
      return [...new Set((Array.isArray(targetIds) ? targetIds : [])
          .map(value => String(value || '').trim())
          .filter(value => /^[A-Za-z][\w:-]{0,63}$/.test(value)))];
  }

  async function emitMapMarkers(target) {
      const markers = await MapMarker.find()
          .populate('cityId', 'name flag archipel')
          .populate('postId', '_id content isBreakingNews createdAt journalName')
          .sort({ updatedAt: -1, createdAt: -1 })
          .limit(MAP_MARKERS_MAX)
          .lean();
      target.emit('map_markers_data', markers);
  }

  async function emitMapOverlays(target) {
      const overlays = await MapOverlay.find().sort({ updatedAt: -1, createdAt: -1 }).limit(MAP_OVERLAYS_MAX).lean();
      target.emit('map_overlays_data', overlays);
  }

  socket.on('request_map_markers', async () => {
      await emitMapMarkers(socket);
  });

  socket.on('request_map_overlays', async () => {
      await emitMapOverlays(socket);
  });

  socket.on('admin_save_map_marker', async ({ markerId, mapKey, category, title, description, x, y, imageUrl, cityId, postId }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;

      const safeMapKey = String(mapKey || '').trim();
      const safeCategory = String(category || 'general').trim();
      const safeTitle = String(title || '').trim();
      const safeDescription = String(description || '').trim();
      const parsedX = Number(x);
      const parsedY = Number(y);
      const safePostId = String(postId || '').trim();

      if(!allowedMapKeys.has(safeMapKey)) return;
      if(!allowedMarkerCategories.has(safeCategory)) return;
      if(!safeTitle) return;
      if(!Number.isFinite(parsedX) || !Number.isFinite(parsedY)) return;

      let linkedPostId = null;
      if(safePostId) {
          const post = await Post.findById(safePostId).select('_id');
          if(!post) return;
          linkedPostId = post._id;
      }

      let marker = null;
      if(markerId) marker = await MapMarker.findById(markerId);
      if(!marker) {
          marker = new MapMarker({
              createdBy: user.username,
              updatedBy: user.username
          });
      }

      marker.mapKey = safeMapKey;
    marker.category = safeCategory;
      marker.title = safeTitle;
      marker.description = safeDescription;
      marker.x = Math.max(0, Math.min(100, parsedX));
      marker.y = Math.max(0, Math.min(100, parsedY));
      marker.imageUrl = String(imageUrl || '').trim();
      marker.cityId = cityId || null;
    marker.postId = linkedPostId;
      marker.updatedBy = user.username;

      await marker.save();
      socket.emit('map_marker_save_success', { markerId: String(marker._id) });
      await emitMapMarkers(io);
  });

  socket.on('admin_delete_map_marker', async ({ markerId }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      if(!markerId) return;

      await MapMarker.findByIdAndDelete(markerId);
      await emitMapMarkers(io);
  });

  socket.on('admin_save_map_overlay', async ({ overlayId, mapKey, label, description, mode, targetIds, fillColor, fillOpacity, strokeColor, strokeWidth, blink }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;

      const safeMapKey = String(mapKey || '').trim();
      const safeLabel = String(label || '').trim();
      const safeDescription = String(description || '').trim();
      const safeMode = String(mode || 'territory').trim();
      const safeTargetIds = sanitizeOverlayTargetIds(targetIds);
      const safeFillColor = sanitizeHexColor(fillColor, '#f59e0b');
      const safeStrokeColor = sanitizeHexColor(strokeColor, '#ef4444');
      const safeFillOpacity = Math.max(0, Math.min(1, Number(fillOpacity)));
      const safeStrokeWidth = Math.max(0, Math.min(12, Number(strokeWidth)));

      if(!allowedMapKeys.has(safeMapKey)) return;
      if(!allowedOverlayModes.has(safeMode)) return;
      if(!safeLabel) return;
      if(!safeTargetIds.length) return;

      let overlay = null;
      if(overlayId) overlay = await MapOverlay.findById(overlayId);
      if(!overlay) {
          overlay = new MapOverlay({
              createdBy: user.username,
              updatedBy: user.username
          });
      }

      overlay.mapKey = safeMapKey;
      overlay.label = safeLabel;
      overlay.description = safeDescription;
      overlay.mode = safeMode;
      overlay.targetIds = safeTargetIds;
      overlay.fillColor = safeFillColor;
      overlay.fillOpacity = Number.isFinite(safeFillOpacity) ? safeFillOpacity : 0.35;
      overlay.strokeColor = safeStrokeColor;
      overlay.strokeWidth = Number.isFinite(safeStrokeWidth) ? safeStrokeWidth : 2;
      overlay.blink = !!blink;
      overlay.updatedBy = user.username;

      await overlay.save();
      socket.emit('map_overlay_save_success', { overlayId: String(overlay._id) });
      await emitMapOverlays(io);
  });

  socket.on('admin_delete_map_overlay', async ({ overlayId }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      if(!overlayId) return;

      await MapOverlay.findByIdAndDelete(overlayId);
      await emitMapOverlays(io);
  });
  // ========== [FIN CARTES] SOCKET EVENTS ==========

  // ========== [BOURSE] SOCKET EVENTS ==========
  socket.on('request_stocks', async () => {
      const enriched = await getEnrichedStocks();
      socket.emit('stocks_data', enriched);
  });

  socket.on('request_all_chars_companies', async () => {
      const chars = await Character.find({ 'companies.0': { $exists: true } }).select('_id name color companies');
      const result = chars.map(c => ({
          charId: String(c._id),
          charName: c.name,
          charColor: c.color,
          companies: (c.companies || []).map(co => ({ name: co.name, logo: co.logo || '' }))
      }));
      socket.emit('all_chars_companies', result);
  });

  socket.on('request_admin_companies', async () => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      const [chars, stocks] = await Promise.all([
          Character.find({ 'companies.0': { $exists: true } }).select('_id name color companies ownerUsername'),
          Stock.find().select('_id charId companyName currentValue stockColor updatedAt')
      ]);
      const stockMap = new Map(stocks.map(s => [`${String(s.charId)}::${s.companyName}`, s]));
      const result = chars.flatMap(char => (char.companies || []).map((company, index) => {
          const stock = stockMap.get(`${String(char._id)}::${company.name}`);
          return {
              charId: String(char._id),
              charName: char.name,
              charColor: char.color,
              ownerUsername: char.ownerUsername || '',
              companyIndex: index,
              company: {
                  name: company.name || '',
                  logo: company.logo || '',
                  role: company.role || '',
                  description: company.description || '',
                  headquarters: company.headquarters || '',
                  revenue: Number(company.revenue) || 0
              },
              stock: stock ? {
                  stockId: String(stock._id),
                  currentValue: Number(stock.currentValue) || 0,
                  stockColor: stock.stockColor || '#6c63ff',
                  updatedAt: stock.updatedAt || null
              } : null
          };
      }));
      socket.emit('admin_companies_data', result);
  });

  socket.on('admin_save_stock', async ({ stockId, companyName, companyLogo, charId, charName, charColor, stockColor, currentValue, description, headquarters }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      let stock = stockId ? await Stock.findById(stockId) : null;
      const previousCompanyName = stock?.companyName || companyName;
      if(!stock) stock = await Stock.findOne({ companyName, charId });
      if(!stock) {
          stock = new Stock({ companyName, companyLogo, charId, charName, charColor, stockColor: stockColor || '#6c63ff', currentValue: Number(currentValue) || 0, description, headquarters });
          // Premier point d'historique Ã  la crÃ©ation seulement
          stock.history.push({ value: Number(currentValue) || 0 });
      } else {
          if(companyName)  stock.companyName  = companyName;
          if(companyLogo !== undefined) stock.companyLogo = companyLogo;
          if(charId)       stock.charId       = charId;
          if(charName)     stock.charName     = charName;
          if(charColor)    stock.charColor    = charColor;
          stock.stockColor   = stockColor || stock.stockColor;
          const oldVal = stock.currentValue;
          stock.currentValue = Number(currentValue) || 0;
          // Ne pas pousser Ã  l'historique ici â€” le bouton Jour suivant le fera
          if(description !== undefined) stock.description = description;
          if(headquarters !== undefined) stock.headquarters = headquarters;
          await applyStockValueChange(stock, oldVal, stock.currentValue);
      }
      stock.updatedAt = new Date();
      await stock.save();
      const syncedChar = await syncCharacterCompanyFromStock(stock, previousCompanyName);
      if(syncedChar) io.emit('char_updated', syncedChar.toObject());
      const stocks = await getEnrichedStocks();
      io.emit('stocks_updated', stocks);
  });

  socket.on('admin_apply_stock_trend', async ({ stockId, trend }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      const TREND_RANGES = {
          croissance_forte: [1.3, 1.6],
          croissance:       [0.5, 0.9],
          stable:           [-0.1, 0.1],
          baisse:           [-0.9, -0.5],
          chute:            [-1.6, -1.2]
      };
      const stock = await Stock.findById(stockId);
      if(!stock) return;
      stock.trend = trend;
      const oldTrendVal = stock.currentValue;
      const range = TREND_RANGES[trend] || [0, 0];
      const randPct = parseFloat((range[0] + Math.random() * (range[1] - range[0])).toFixed(2));
      const mult = 1 + randPct / 100;
      const newVal = Math.round(stock.currentValue * mult * 100) / 100;
      stock.currentValue = newVal;
      // Ne pas pousser Ã  l'historique ici â€” le bouton Jour suivant le fera
      stock.updatedAt = new Date();
      await stock.save();
      await applyStockValueChange(stock, oldTrendVal, newVal);
      const stocks = await getEnrichedStocks();
      io.emit('stocks_updated', stocks);
  });

  socket.on('admin_apply_stock_custom', async ({ stockId, pct }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      const stock = await Stock.findById(stockId);
      if(!stock) return;
      const oldCustomVal = stock.currentValue;
      const mult = 1 + (Number(pct) / 100);
      const newVal = Math.max(0, Math.round(stock.currentValue * mult * 100) / 100);
      stock.currentValue = newVal;
      // Ne pas pousser Ã  l'historique ici â€” le bouton Jour suivant le fera
      stock.updatedAt = new Date();
      await stock.save();
      await applyStockValueChange(stock, oldCustomVal, newVal);
      const stocks = await getEnrichedStocks();
      io.emit('stocks_updated', stocks);
  });

  socket.on('admin_delete_stock', async ({ stockId }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      const stock = await Stock.findById(stockId);
      await Stock.findByIdAndDelete(stockId);
      const stocks = await getEnrichedStocks();
      io.emit('stocks_updated', stocks);
  });

  socket.on('admin_reset_stock_history', async ({ stockId }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      const stock = await Stock.findById(stockId);
      if(!stock) return;
      stock.history = [{ value: stock.currentValue, date: new Date() }];
      stock.updatedAt = new Date();
      await stock.save();
      const stocks = await getEnrichedStocks();
      io.emit('stocks_updated', stocks);
  });

  // Boost bourse via publication pub (Feed / Presse)
  socket.on('pub_boost_stock', async (payload) => {
      const stockId = asId(payload?.stockId);
      if(!stockId) return;
      // Reserve aux utilisateurs connectes, avec un delai minimal par socket (anti-spam de hausse)
      if(!(await getSocketUser(socket))) return;
      const nowTs = Date.now();
      if(socket.data.lastPubBoostAt && nowTs - socket.data.lastPubBoostAt < 2000) return;
      socket.data.lastPubBoostAt = nowTs;
      const stock = await Stock.findById(stockId).catch(() => null);
      if(!stock) return;
      const oldPubVal = stock.currentValue;
      const pct = parseFloat((0.1 + Math.random() * 0.4).toFixed(2)); // 0.10 â€“ 0.50%
      const mult = 1 + pct / 100;
      const newVal = Math.round(stock.currentValue * mult * 100) / 100;
      stock.currentValue = newVal;
      // Ne pas pousser Ã  l'historique ici â€” le bouton Jour suivant le fera
      stock.updatedAt = new Date();
      await stock.save();
      await applyStockValueChange(stock, oldPubVal, newVal);
      const stocks = await getEnrichedStocks();
      io.emit('stocks_updated', stocks);
  });

  // Jour suivant â€” commit de tous les currentValues vers l'historique
  socket.on('admin_next_trading_day', async () => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      const allStocks = await Stock.find();
      const now = new Date();
      const STABLE_RANGE = [-0.1, 0.1];
      for(const stock of allStocks) {
          const lastCommitted = stock.history && stock.history.length ? stock.history[stock.history.length - 1].value : null;
          const oldValue = stock.currentValue;
          const hasPendingChange = lastCommitted === null ? false : Math.abs((stock.currentValue || 0) - lastCommitted) > 0.001;
          if(!hasPendingChange) {
              const randPct = parseFloat((STABLE_RANGE[0] + Math.random() * (STABLE_RANGE[1] - STABLE_RANGE[0])).toFixed(2));
              const mult = 1 + randPct / 100;
              stock.currentValue = Math.max(0, Math.round(stock.currentValue * mult * 100) / 100);
              stock.trend = 'stable';
          }
          stock.history.push({ value: stock.currentValue, date: now });
          if(stock.history.length > 30) stock.history.shift();
          stock.updatedAt = now;
          if(Math.abs((stock.currentValue || 0) - oldValue) > 0.001) {
              await applyStockValueChange(stock, oldValue, stock.currentValue);
          }
          await stock.save();
      }
      const stocks = await getEnrichedStocks();
      io.emit('stocks_updated', stocks);
  });

  // Admin â€” dÃ©finir le chiffre d'affaires d'une entreprise
  socket.on('admin_set_company_revenue', async ({ charId, companyName, revenue }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      const char = await Character.findById(charId);
      if(!char) return;
      const idx = char.companies ? char.companies.findIndex(co => co.name === companyName) : -1;
      if(idx < 0) return;
      char.companies[idx].revenue = Math.max(0, Number(revenue) || 0);
      char.markModified('companies');
      await char.save();
      io.emit('char_updated', char.toObject());
      await emitCharacterProfileData(char);
      const stocksRefresh = await getEnrichedStocks();
      io.emit('stocks_updated', stocksRefresh);
  });

  socket.on('admin_update_company', async ({ charId, companyIndex, company, oldCompanyName }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      const char = await Character.findById(charId);
      const safeCompanyIndex = asIndex(companyIndex);
      if(!char || !Array.isArray(char.companies) || safeCompanyIndex < 0 || safeCompanyIndex >= char.companies.length) {
          socket.emit('admin_action_result', { success: false, error: 'Entreprise introuvable.' });
          return;
      }
      companyIndex = safeCompanyIndex;
      const nextCompany = {
          name: (company?.name || '').trim(),
          logo: company?.logo || '',
          role: company?.role || '',
          description: company?.description || '',
          headquarters: company?.headquarters || '',
          revenue: Math.max(0, Number(company?.revenue) || 0)
      };
      if(!nextCompany.name) {
          socket.emit('admin_action_result', { success: false, error: 'Nom de l\'entreprise requis.' });
          return;
      }
      const previousName = oldCompanyName || char.companies[companyIndex].name;
      char.companies[companyIndex] = nextCompany;
      char.markModified('companies');
      await char.save();

      const stock = await Stock.findOne({ charId: String(char._id), companyName: previousName });
      if(stock) {
          stock.companyName = nextCompany.name;
          stock.companyLogo = nextCompany.logo || '';
          stock.headquarters = nextCompany.headquarters || null;
          stock.updatedAt = new Date();
          await stock.save();
      }

      io.emit('char_updated', char.toObject());
      await emitCharacterProfileData(char);
      io.emit('stocks_updated', await getEnrichedStocks());
      socket.emit('admin_action_result', { success: true, msg: 'Entreprise mise Ã  jour.' });
  });

  socket.on('admin_transfer_company', async ({ fromCharId, toCharId, companyIndex }) => {
      const user = await getSocketUser(socket);
      if(!user || !user.isAdmin) return;
      if(!fromCharId || !toCharId || String(fromCharId) === String(toCharId)) {
          socket.emit('admin_action_result', { success: false, error: 'Choisis un autre personnage propriétaire.' });
          return;
      }
      const [fromChar, toChar] = await Promise.all([
          Character.findById(fromCharId),
          Character.findById(toCharId)
      ]);
      if(!fromChar || !toChar) {
          socket.emit('admin_action_result', { success: false, error: 'Personnage introuvable.' });
          return;
      }
      companyIndex = asIndex(companyIndex);
      if(!Array.isArray(fromChar.companies) || companyIndex < 0 || companyIndex >= fromChar.companies.length) {
          socket.emit('admin_action_result', { success: false, error: 'Entreprise introuvable.' });
          return;
      }

      const company = { ...(fromChar.companies[companyIndex].toObject?.() || fromChar.companies[companyIndex]) };
      if((toChar.companies || []).some(entry => String(entry?.name || '').toLowerCase() === String(company.name || '').toLowerCase())) {
          socket.emit('admin_action_result', { success: false, error: 'Ce personnage possède déjà une entreprise du même nom.' });
          return;
      }

      fromChar.companies.splice(companyIndex, 1);
      toChar.companies.push(company);
      fromChar.markModified('companies');
      toChar.markModified('companies');
      await Promise.all([fromChar.save(), toChar.save()]);

      const stock = await Stock.findOne({ charId: String(fromChar._id), companyName: company.name });
      if(stock) {
          stock.charId = String(toChar._id);
          stock.charName = toChar.name || stock.charName;
          stock.charColor = toChar.color || stock.charColor;
          stock.companyLogo = company.logo || '';
          stock.description = company.description || '';
          stock.headquarters = company.headquarters || null;
          stock.updatedAt = new Date();
          await stock.save();
      }

      io.emit('char_updated', fromChar.toObject());
      io.emit('char_updated', toChar.toObject());
      await Promise.all([
          emitCharacterProfileData(fromChar),
          emitCharacterProfileData(toChar)
      ]);
      io.emit('stocks_updated', await getEnrichedStocks());
      socket.emit('admin_action_result', { success: true, msg: 'Propriétaire de l\'entreprise modifié.' });
  });
  // ========== [FIN BOURSE SOCKET] ==========
  // ========== [WIKI] SOCKET EVENTS ==========
  socket.on('request_wiki_pages', async () => {
      const pages = await WikiPage.find().sort({ category: 1, createdAt: -1 }).limit(WIKI_PAGES_MAX).lean();
      socket.emit('wiki_pages_data', pages);
  });

  socket.on('create_wiki_page', async ({ title, category, content, coverImage, authorName }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      const page = new WikiPage({ title, category: category || 'histoire', content, coverImage: coverImage || null, authorName: authorName || user.username });
      await page.save();
      const pages = await WikiPage.find().sort({ category: 1, createdAt: -1 }).limit(WIKI_PAGES_MAX).lean();
      io.emit('wiki_pages_data', pages);
  });

  socket.on('edit_wiki_page', async ({ pageId, title, category, content, coverImage }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      const update = { updatedAt: new Date() };
      if(title !== undefined) update.title = title;
      if(category !== undefined) update.category = category;
      if(content !== undefined) update.content = content;
      if(coverImage !== undefined) update.coverImage = coverImage;
      await WikiPage.findByIdAndUpdate(pageId, update);
      const pages = await WikiPage.find().sort({ category: 1, createdAt: -1 }).limit(WIKI_PAGES_MAX).lean();
      io.emit('wiki_pages_data', pages);
  });

  socket.on('delete_wiki_page', async ({ pageId }) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      await WikiPage.findByIdAndDelete(pageId);
      const pages = await WikiPage.find().sort({ category: 1, createdAt: -1 }).limit(WIKI_PAGES_MAX).lean();
      io.emit('wiki_pages_data', pages);
  });
  // ========== [FIN WIKI SOCKET] ==========

  // ========== [ADMIN PANEL] SOCKET EVENTS ==========
  socket.on('request_admin_stats', async () => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      const [userCount, charCount, postCount, articleCount, msgCount, roomCount] = await Promise.all([
          User.countDocuments(),
          Character.countDocuments(),
          Post.countDocuments({ isArticle: { $ne: true } }),
          Post.countDocuments({ isArticle: true }),
          Message.countDocuments({ roomId: { $nin: ['dm'] }, isCharDm: { $ne: true } }),
          Room.countDocuments()
      ]);
      const onlineUsersList = [...new Set(Object.values(onlineUsers))].sort((a, b) => a.localeCompare(b, 'fr'));
      socket.emit('admin_stats_data', {
          userCount, charCount, postCount, articleCount, msgCount, roomCount,
          onlineCount: Object.keys(onlineUsers).length,
          onlineUsers: onlineUsersList
      });
  });

  socket.on('request_admin_logs', async () => {
      const user = await getSocketUser(socket);
      if(!user || !user.isAdmin) return;
      socket.emit('admin_logs_data', await getRecentAdminLogs());
  });

  socket.on('admin_get_users', async () => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      socket.emit('admin_users_data', await buildAdminUsersPayload());
  });

  socket.on('admin_set_admin', async (payload) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      const { value, makeAdmin } = isPlainObject(payload) ? payload : {};
      const targetUserId = asId(payload?.targetUserId);
      const targetUsername = asString(payload?.targetUsername);
      if(!targetUserId && !targetUsername) return;
      const target = targetUserId
          ? await User.findById(targetUserId)
          : await User.findOne({ username: targetUsername });
      if(!target) {
          socket.emit('admin_action_result', { success: false, error: 'Utilisateur introuvable.' });
          return;
      }
      if(target.username === username) {
          socket.emit('admin_action_result', { success: false, error: 'Impossible de modifier votre propre rÃ´le admin.' });
          return;
      }
      target.isAdmin = typeof makeAdmin === 'boolean' ? makeAdmin : !!value;
      await target.save();
      socket.emit('admin_action_result', { success: true });
      // Meme forme que admin_get_users (_id en chaine + characters) : evite de perdre la liste des persos cote admin
      socket.emit('admin_users_data', await buildAdminUsersPayload());
      await logAdminAction({
          actorUser: user,
          actionType: target.isAdmin ? 'admin_granted' : 'admin_revoked',
          targetType: 'user',
          targetId: String(target._id),
          targetLabel: target.username,
          message: `${user.username} a ${target.isAdmin ? 'accordÃ©' : 'retirÃ©'} les droits admin Ã  ${target.username}`,
          meta: { redirectView: 'admin', redirectData: { userId: String(target._id) } }
      });
  });

  socket.on('admin_delete_user', async (payload) => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      const targetUserId = asId(payload?.targetUserId);
      const targetUsername = asString(payload?.targetUsername);
      if(!targetUserId && !targetUsername) return;
      const target = targetUserId
          ? await User.findById(targetUserId)
          : await User.findOne({ username: targetUsername });
      if(!target) {
          socket.emit('admin_action_result', { success: false, error: 'Utilisateur introuvable.' });
          return;
      }
      if(target.username === username) {
          socket.emit('admin_action_result', { success: false, error: 'Impossible de supprimer votre propre compte.' });
          return;
      }
      // Remove user's characters (et leurs actions en bourse devenues orphelines)
      const removedChars = await Character.find({ ownerId: target.secretCode }).select('_id').lean();
      await Character.deleteMany({ ownerId: target.secretCode });
      await User.deleteOne({ _id: target._id });
      identity.forget(target);
      // Ferme les sessions ouvertes du compte supprime
      Object.entries(onlineUsers).forEach(([socketId, name]) => { if(name === target.username) delete onlineUsers[socketId]; });
      broadcastUserList();
      if(removedChars.length) {
          const removedStocks = await Stock.deleteMany({ charId: { $in: removedChars.map(char => String(char._id)) } });
          if(removedStocks.deletedCount) io.emit('stocks_updated', await getEnrichedStocks());
      }
      socket.emit('admin_action_result', { success: true, msg: `Utilisateur "${target.username}" supprimÃ©.` });
      socket.emit('admin_users_data', await buildAdminUsersPayload());
      await logAdminAction({
          actorUser: user,
          actionType: 'user_deleted',
          targetType: 'user',
          targetId: String(target._id),
          targetLabel: target.username,
          message: `${user.username} a supprimÃ© l'utilisateur ${target.username}`,
          meta: { redirectView: 'admin', redirectData: null }
      });
  });

  socket.on('admin_clear_all_posts', async () => {
      const username = onlineUsers[socket.id];
      const user = username ? await User.findOne({ username }) : null;
      if(!user || !user.isAdmin) return;
      await Post.deleteMany({ isArticle: { $ne: true } });
      io.emit('reload_posts');
      socket.emit('admin_action_result', { success: true, msg: 'Tous les posts supprimÃ©s.' });
      await broadcastWorldTimeline();
      await logAdminAction({
          actorUser: user,
          actionType: 'posts_cleared',
          targetType: 'feed',
          targetLabel: 'Flux social',
          message: `${user.username} a vidÃ© tout le flux social`,
          meta: { redirectView: 'feed', redirectData: null }
      });
  });
  // ========== [FIN ADMIN PANEL SOCKET] ==========
  });
};
