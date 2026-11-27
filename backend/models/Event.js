const mongoose = require('mongoose');

const EventSchema = new mongoose.Schema({
    jour: String, date: String, heure: String, evenement: String,
    timestamp: { type: Date, default: Date.now }
});

EventSchema.index({ timestamp: -1 });
EventSchema.index({ date: 1, heure: 1 });

module.exports = mongoose.model('Event', EventSchema);
