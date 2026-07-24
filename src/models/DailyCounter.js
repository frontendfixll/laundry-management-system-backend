const mongoose = require('mongoose');

// Atomic daily sequence counter — prevents duplicate order numbers under concurrent load.
// Key: "ORD_<YYMMDD>_<tenancyId>"  Value: last seq used
const dailyCounterSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  seq: { type: Number, default: 0 }
}, { timestamps: false });

dailyCounterSchema.statics.nextSeq = async function (key) {
  const doc = await this.findOneAndUpdate(
    { key },
    { $inc: { seq: 1 } },
    { upsert: true, new: true }
  );
  return doc.seq;
};

module.exports = mongoose.models.DailyCounter || mongoose.model('DailyCounter', dailyCounterSchema);
