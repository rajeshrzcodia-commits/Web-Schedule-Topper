#!/usr/bin/env node
/**
 * cleanupUnownedData.js
 * ---------------------
 * Standalone maintenance script to find (and optionally delete) records that
 * lack a `userId` (legacy/unowned data) across Target, ScanResult, and
 * EmailLog collections.
 *
 * NOT run on startup. Run manually when needed, e.g.:
 *   node backend/scripts/cleanupUnownedData.js          --dry-run (default, lists only)
 *   node backend/scripts/cleanupUnownedData.js --delete   (actually deletes)
 *
 * Requires MONGODB_URI to be set in the environment.
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '..', '.env') });

const mongoose = require('mongoose');
const { createLogger } = require('../src/config/logger');
const Target = require('../src/models/Target');
const ScanResult = require('../src/models/ScanResult');
const EmailLog = require('../src/models/EmailLog');

const logger = createLogger('cleanup');

const DELETE = process.argv.includes('--delete') || process.argv.includes('-d');

const unownedFilter = { $or: [{ userId: { $exists: false } }, { userId: null }] };

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    logger.error('MONGODB_URI is not set. Aborting.');
    process.exit(1);
  }

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 25000,
    socketTimeoutMS: 45000,
    connectTimeoutMS: 25000,
    family: 4,
  });

  try {
    const [targetCount, scanCount, emailCount] = await Promise.all([
      Target.countDocuments(unownedFilter),
      ScanResult.countDocuments(unownedFilter),
      EmailLog.countDocuments(unownedFilter),
    ]);

    logger.info(
      `Unowned records found — Targets: ${targetCount}, ScanResults: ${scanCount}, EmailLogs: ${emailCount}`
    );

    if (!DELETE) {
      logger.info('DRY RUN: no records were deleted. Re-run with --delete to remove them.');
      return;
    }

    const [tRes, sRes, eRes] = await Promise.all([
      Target.deleteMany(unownedFilter),
      ScanResult.deleteMany(unownedFilter),
      EmailLog.deleteMany(unownedFilter),
    ]);

    logger.info(
      `Deleted — Targets: ${tRes.deletedCount}, ScanResults: ${sRes.deletedCount}, EmailLogs: ${eRes.deletedCount}`
    );
  } finally {
    await mongoose.connection.close();
    logger.info('Database connection closed.');
  }
}

main().catch((err) => {
  logger.error(`Cleanup failed: ${err.message}`);
  process.exit(1);
});
