const mongoose = require('mongoose');
const { config } = require('../config/env');

const scanResultSchema = new mongoose.Schema(
  {
    url: {
      type: String,
      required: true,
      index: true,
      trim: true,
    },
    name: {
      type: String,
      trim: true,
      default: '',
    },
    status: {
      type: String,
      enum: ['up', 'down'],
      required: true,
      index: true,
    },
    statusCode: {
      type: Number,
      default: null,
    },
    responseTimeMs: {
      type: Number,
      default: null,
    },
    error: {
      type: String,
      default: null,
    },
    consecutiveFailures: {
      type: Number,
      default: 0,
      min: 0,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      index: true,
    },
    targetId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Target',
      index: true,
    },
    scheduledAt: {
      type: Date,
      index: true,
    },
    triggerSource: {
      type: String,
      enum: ['scheduled', 'manual', 'initial'],
      default: 'scheduled',
    },
  },
  {
    timestamps: { createdAt: 'timestamp', updatedAt: false },
  }
);

scanResultSchema.index({ url: 1, timestamp: -1 });
scanResultSchema.index({ targetId: 1, timestamp: -1 });

const retentionSeconds = Math.max(1, config.scan.retentionDays) * 24 * 60 * 60;
scanResultSchema.index(
  { timestamp: 1 },
  { expireAfterSeconds: retentionSeconds, name: 'scan_result_ttl' }
);

scanResultSchema.statics.getLastResult = async function (url, userId) {
  const filter = { url, userId: userId || null };
  return this.findOne(filter).sort({ timestamp: -1 }).lean();
};

scanResultSchema.statics.getRecentResults = async function (
  url,
  limit = 50,
  userId
) {
  const filter = { url };
  if (userId) filter.userId = userId;
  return this.find(filter)
    .sort({ timestamp: -1 })
    .limit(limit)
    .lean();
};

scanResultSchema.statics.getLatestPerUrl = async function (userId) {
  const pipeline = [
    { $sort: { timestamp: -1 } },
  ];
  if (userId) {
    const userObjectId = mongoose.Types.ObjectId.isValid(userId)
      ? new mongoose.Types.ObjectId(userId)
      : userId;
    pipeline.unshift({ $match: { userId: userObjectId } });
  }
  pipeline.push(
    { $group: { _id: '$url', doc: { $first: '$$ROOT' } } },
    { $replaceRoot: { newRoot: '$doc' } },
    { $sort: { timestamp: -1 } }
  );
  return this.aggregate(pipeline).exec();
};

const ScanResult = mongoose.model('ScanResult', scanResultSchema);

module.exports = ScanResult;
