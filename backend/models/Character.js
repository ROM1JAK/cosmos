const mongoose = require('mongoose');

const CharacterSchema = new mongoose.Schema({
    name: String, color: String, avatar: String, role: String,
    ownerId: String, ownerUsername: String, description: String,
    followers: [String],
    followerCountDisplay: { type: String, default: '' },
    partyName: String, partyLogo: String,
    partyFounder: String, partyCreationDate: String, partyMotto: String, partyDescription: String,
    isOfficial: { type: Boolean, default: false },
    companies: [{ name: String, logo: String, role: String, description: String, headquarters: String, revenue: { type: Number, default: 0 } }],
    capital: { type: Number, default: 0 },
    politicalRole: { type: String, default: '' }
});

// Index : requetes frequentes par proprietaire, nom (profil, mentions) et pseudo en ligne
CharacterSchema.index({ ownerId: 1 });
CharacterSchema.index({ name: 1, _id: -1 });
CharacterSchema.index({ ownerUsername: 1 });
CharacterSchema.index({ partyName: 1 });

module.exports = mongoose.model('Character', CharacterSchema);
