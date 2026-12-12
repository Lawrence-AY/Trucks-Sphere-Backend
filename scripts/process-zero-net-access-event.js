require('dotenv').config();
const { db } = require('../config/firebase');
const { readConfig } = require('../src/integrations/access-bridge/config');
const { createProcessor } = require('../src/integrations/access-bridge/processor');
const deliveries = require('../src/modules/delivery-orders/service');

const eventId = process.argv[2];
const config = readConfig();
if (!eventId) throw new Error('Usage: node scripts/process-zero-net-access-event.js <event-id>');

(async () => {
  const source = db.collection('accessBridgeSources').doc(config.sourceId);
  const eventRef = source.collection('events').doc(eventId);
  const snapshot = await eventRef.get();
  if (!snapshot.exists) throw new Error('BRIDGE_EVENT_NOT_FOUND');
  const event = { ...snapshot.data(), id: snapshot.id };
  if (event.table_name !== 'KAYITLAR' || event.record_key !== '3372' || event.reason !== 'INVALID_SITE_WEIGHT') {
    throw new Error('BRIDGE_EVENT_GUARD_MISMATCH');
  }
  const row = JSON.parse(event.payload);
  if (String(row.PLAKA || '').replace(/[\s-]/g, '').toUpperCase() !== 'KDY655X'
    || Number(row.TARTIM1) !== 18500 || Number(row.TARTIM2) !== 18500 || Number(row.NET) !== 0) {
    throw new Error('BRIDGE_CAPTURE_GUARD_MISMATCH');
  }

  // Keep the background poller from retrying this exact event while this
  // one-off run uses the updated local processor.
  await eventRef.update({ status: 'processing', nextAttemptAt: '9999-12-31T00:00:00.000Z' });
  const repository = {
    async all(collection) {
      const result = await db.collection(collection).get();
      return result.docs.map(doc => ({ ...doc.data(), id: doc.id }));
    },
    async create(collection, id, record) {
      const ref = db.collection(collection).doc(id);
      await ref.set({ ...record, id });
      return { ...record, id };
    },
    async update(collection, id, patch) {
      await db.collection(collection).doc(id).set({ ...patch, updatedAt: new Date().toISOString() }, { merge: true });
      return { id, ...patch };
    },
    async nextId(type) {
      return require('../src/utils/counterService').getNextId(type);
    },
    async bind(id, key, sourceId, siteId) {
      const ref = db.collection('deliveryOrders').doc(id);
      return db.runTransaction(async transaction => {
        const current = await transaction.get(ref);
        if (!current.exists) throw new Error('JOB_NOT_FOUND');
        const job = current.data();
        if (job.accessBridgeKey && job.accessBridgeKey !== key) throw new Error('JOB_ALREADY_BOUND');
        if (job.siteId && job.siteId !== siteId) throw new Error('SITE_MISMATCH');
        const patch = { accessBridgeKey: key, accessBridgeSource: sourceId, siteId };
        transaction.update(ref, patch);
        return { ...job, ...patch, id };
      });
    },
  };
  try {
    const result = await createProcessor({ repository, deliveries, config })(event);
    await eventRef.update({ ...result, reason: null, nextAttemptAt: '9999-12-31T00:00:00.000Z', processedAt: new Date().toISOString() });
    console.log(`Processed Access bridge event ${eventId}: ${result.status}, job ${result.jobId || 'n/a'}, receipt ${result.receiptNoteId || 'n/a'}.`);
  } catch (error) {
    await eventRef.update({ status: 'blocked', reason: error.code || error.message, details: error.details || null,
      nextAttemptAt: new Date(Date.now() + 30000).toISOString(), processedAt: new Date().toISOString() });
    throw error;
  }
})().catch(error => {
  console.error(error.code || error.message);
  process.exitCode = 1;
}).finally(() => db.terminate());
