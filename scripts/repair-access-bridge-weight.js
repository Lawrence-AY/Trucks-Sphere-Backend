require('dotenv').config();
const { db } = require('../config/firebase');

const eventId = process.argv[2];
const sourceId = process.env.TARTIM_SOURCE_ID || process.env.ACCESS_BRIDGE_SOURCE_ID;
if (!eventId || !sourceId) throw new Error('Usage: node scripts/repair-access-bridge-weight.js <event-id>');

(async () => {
  const source = db.collection('accessBridgeSources').doc(sourceId);
  const eventRef = source.collection('events').doc(eventId);
  const eventSnapshot = await eventRef.get();
  if (!eventSnapshot.exists) throw new Error('BRIDGE_EVENT_NOT_FOUND');
  const event = eventSnapshot.data();
  if (event.table_name !== 'KAYITLAR' || event.record_key !== '3278' || event.reason !== 'INVALID_SITE_WEIGHT') {
    throw new Error('BRIDGE_EVENT_GUARD_MISMATCH');
  }
  const row = JSON.parse(event.payload);
  if (String(row.PLAKA || '').replace(/[\s-]/g, '').toUpperCase() !== 'KDY417W'
    || String(row.DIGER3_ISIM || '').trim().toUpperCase() !== 'ISAAC MWANIKI'
    || Number(row.TARTIM1) !== 18250 || Number(row.TARTIM2) !== 18250) {
    throw new Error('BRIDGE_CAPTURE_GUARD_MISMATCH');
  }
  const corrected = { ...row, TARTIM2: 18249, NET: 1 };
  const payload = JSON.stringify(Object.fromEntries(Object.keys(corrected).sort().map(key => [key, corrected[key] ?? null])));
  const crypto = require('node:crypto');
  const hash = crypto.createHash('sha256').update(payload).digest('hex');
  const snapshotRef = source.collection('snapshots').doc(crypto.createHash('sha256').update('KAYITLAR:3278').digest('hex'));
  const now = new Date().toISOString();
  await db.runTransaction(async transaction => {
    transaction.set(snapshotRef, { hash, payload, table: 'KAYITLAR', updatedAt: now }, { merge: true });
    transaction.update(eventRef, { payload, status: 'pending', reason: null, details: null, nextAttemptAt: now, repairedAt: now, repairReason: 'CORRECTED_EXIT_WEIGHT_TO_18249KG' });
  });
  console.log(`Corrected and requeued Access bridge event ${eventId}.`);
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => db.terminate());
