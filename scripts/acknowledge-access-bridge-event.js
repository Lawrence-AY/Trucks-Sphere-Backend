require('dotenv').config();
const { db } = require('../config/firebase');

const eventId = process.argv[2];
const sourceId = process.env.TARTIM_SOURCE_ID || process.env.ACCESS_BRIDGE_SOURCE_ID;
if (!eventId || !sourceId) throw new Error('Usage: node scripts/acknowledge-access-bridge-event.js <event-id>');

(async () => {
  const ref = db.collection('accessBridgeSources').doc(sourceId).collection('events').doc(eventId);
  const snapshot = await ref.get();
  if (!snapshot.exists) throw new Error('BRIDGE_EVENT_NOT_FOUND');
  const event = snapshot.data();
  if (event.table_name !== 'KAYITLAR' || event.record_key !== '3210' || event.reason !== 'INVALID_SITE_WEIGHT') {
    throw new Error('BRIDGE_EVENT_GUARD_MISMATCH');
  }
  await ref.update({
    status: 'ignored',
    reason: 'MANUALLY_ACKNOWLEDGED_ALREADY_RECORDED',
    nextAttemptAt: '9999-12-31T00:00:00.000Z',
    processedAt: new Date().toISOString(),
  });
  console.log(`Acknowledged Access bridge event ${eventId}; it will no longer be retried.`);
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => db.terminate());
