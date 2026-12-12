require('dotenv').config();
const { db } = require('../config/firebase');
const crypto = require('node:crypto');

const eventId = process.argv[2];
const sourceId = process.env.TARTIM_SOURCE_ID || process.env.ACCESS_BRIDGE_SOURCE_ID;
if (!eventId || !sourceId) throw new Error('Usage: node scripts/requeue-zero-net-access-event.js <event-id>');

(async () => {
  const source = db.collection('accessBridgeSources').doc(sourceId);
  const eventRef = source.collection('events').doc(eventId);
  const snapshot = await eventRef.get();
  if (!snapshot.exists) throw new Error('BRIDGE_EVENT_NOT_FOUND');
  const event = snapshot.data();
  if (event.table_name !== 'KAYITLAR' || event.record_key !== '3372' || event.reason !== 'INVALID_SITE_WEIGHT') {
    throw new Error('BRIDGE_EVENT_GUARD_MISMATCH');
  }
  const row = JSON.parse(event.payload);
  if (String(row.PLAKA || '').replace(/[\s-]/g, '').toUpperCase() !== 'KDY655X'
    || Number(row.TARTIM1) !== 18500 || Number(row.TARTIM2) !== 18500 || Number(row.NET) !== 0) {
    throw new Error('BRIDGE_CAPTURE_GUARD_MISMATCH');
  }
  const payload = JSON.stringify(Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key] ?? null])));
  const hash = crypto.createHash('sha256').update(payload).digest('hex');
  const snapshotRef = source.collection('snapshots').doc(crypto.createHash('sha256').update('KAYITLAR:3372').digest('hex'));
  const now = new Date().toISOString();
  await db.runTransaction(async transaction => {
    transaction.set(snapshotRef, { hash, payload, table: 'KAYITLAR', updatedAt: now }, { merge: true });
    transaction.update(eventRef, { payload, status: 'pending', reason: null, details: null, nextAttemptAt: now,
      repairedAt: now, repairReason: 'REQUEUED_EQUAL_WEIGHTS_ZERO_NET' });
  });
  console.log(`Requeued zero-net Access bridge event ${eventId}.`);
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => db.terminate());
