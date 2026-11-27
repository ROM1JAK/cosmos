const mongoose = require('mongoose');

const UserSchema = new mongoose.Schema({
    username: { type: String, unique: true },
    secretCode: String,
    isAdmin: { type: Boolean, default: false },
    uiTheme: { type: String, default: 'default' },
    ombraAlias: { type: String, default: null }
}, { timestamps: true });

// Index : recherche par code secret (login, ownerId) a chaque requete socket
UserSchema.index({ secretCode: 1 });

module.exports = mongoose.model('User', UserSchema);
