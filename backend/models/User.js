const mongoose = require('mongoose');

const SessionTokenSchema = new mongoose.Schema({
    tokenHash: { type: String, required: true },
    createdAt: { type: Date, default: Date.now }
}, { _id: false });

const UserSchema = new mongoose.Schema({
    username: { type: String, unique: true },
    secretCode: String,
    isAdmin: { type: Boolean, default: false },
    uiTheme: { type: String, default: 'default' },
    ombraAlias: { type: String, default: null },
    // Jetons de connexion automatique (seule l'empreinte SHA-256 est stockee, jamais le jeton)
    sessionTokens: { type: [SessionTokenSchema], default: undefined },
    // Changement de code secret en cours (voir secretCodeRotation.js) : ancien code -> nouveau.
    // Jamais emis (cle retiree par le filtre d'identite).
    pendingCodeMigration: {
        type: new mongoose.Schema({ from: String, to: String, startedAt: Date }, { _id: false }),
        default: undefined
    }
}, { timestamps: true });

// Index : recherche par code secret (login, ownerId) a chaque requete socket
UserSchema.index({ secretCode: 1 });
// Index : connexion automatique par jeton de session
UserSchema.index({ 'sessionTokens.tokenHash': 1 }, { sparse: true });

module.exports = mongoose.model('User', UserSchema);
