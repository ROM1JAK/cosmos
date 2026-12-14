const mongoose = require('mongoose');

// Historique léger de la Tension du Cosmos : un point par heure au plus,
// plus un point à chaque variation notable. Supprimé automatiquement après 35 jours (index TTL).
const TensionSnapshotSchema = new mongoose.Schema({
    value:     { type: Number, required: true },
    delta:     { type: Number, default: 0 },
    reason:    { type: String, default: '' },
    createdAt: { type: Date, default: Date.now }
}, { versionKey: false });

TensionSnapshotSchema.index({ createdAt: 1 }, { expireAfterSeconds: 35 * 24 * 60 * 60 });

module.exports = mongoose.model('TensionSnapshot', TensionSnapshotSchema);
