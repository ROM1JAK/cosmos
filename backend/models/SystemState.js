const mongoose = require('mongoose');

// Petites valeurs persistantes du serveur (ex. date de la dernière mise à jour quotidienne)
const SystemStateSchema = new mongoose.Schema({
    key:       { type: String, required: true, unique: true },
    value:     { type: String, default: '' },
    updatedAt: { type: Date, default: Date.now }
}, { versionKey: false });

module.exports = mongoose.model('SystemState', SystemStateSchema);
