const { normalizeCaptureDates } = require('./captureDates');
const { selectBridgePurchaseOrder } = require('../../utils/bridgePurchaseOrder');
const { toTonnes } = require('../../utils/deliveryWeightUnits');
const { matchVendor } = require('../../utils/vendorMatching');
const { matchDriver } = require('../../utils/driverMatching');
const { matchMaterial, materialNamesMatch } = require('../../utils/materialMatching');
const { createHash } = require('node:crypto');
const { isActiveJob, normalizeJobStatus } = require('../../utils/jobLifecycle');
const { isWarehouseReceipt } = require('../../modules/warehouse-jobs/receipt');
const normalize = value => String(value ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
const plate = value => normalize(value).replace(/[\s-]/g, '');
// Access sometimes sends a truck and trailer as `TRACTOR/TRAILER`. Resolve
// either component against the fleet registry while retaining the raw
// compound registration in the capture audit trail.
const plateParts = value => normalize(value).split('/').map(part => part.replace(/[\s-]/g, '')).filter(Boolean);
const plateMatches = (left, right) => {
  const a = plateParts(left), b = plateParts(right);
  return a.some(value => b.includes(value));
};
const resolveVehicle = (vehicles, capturedPlate) => {
  const exact = vehicles.filter(vehicle => plate(vehicle.registrationNumber || vehicle.plateNumber) === plate(capturedPlate));
  // Prefer the exact compound registration when Access sends one. This avoids
  // treating KBK389R and KBK389R/ZC3006 as two possible trucks.
  if (exact.length) return unique(exact, 'AMBIGUOUS_TRUCK');
  return unique(vehicles.filter(vehicle => plateMatches(vehicle.registrationNumber || vehicle.plateNumber, capturedPlate)), 'AMBIGUOUS_TRUCK');
};
// "v11", "11" or "V011" â†’ "V011" (matches purchase-orders normalizeVendorId).
const vendorShort = id => {
  const match = String(id ?? '').trim().match(/^[Vv]?(\d+)$/);
  return match ? `V${String(parseInt(match[1], 10)).padStart(3, '0')}` : String(id ?? '');
};
const blocked = (code, details) => Object.assign(new Error(code), { code, ...(details ? { details } : {}) });
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const CAPTURE_CLOCK_SKEW_MS = 120000;
// A completed weigh-out is minutes after its weigh-in; allow a full day so the
// exit weigh still finds the job that recorded the entry weigh even when the
// source clock skews or the two rows store slightly different first-weigh times.
const WEIGH_OUT_MATCH_WINDOW_MS = 24 * 60 * 60 * 1000;

function scheduleExistedAtCapture(job, firstAt, observedAt) {
  if (!job.createdAt || Date.parse(job.createdAt) <= Date.parse(firstAt)) return true;
  if (job.siteWeighInAt && Math.abs(Date.parse(job.siteWeighInAt) - Date.parse(firstAt)) <= CAPTURE_CLOCK_SKEW_MS) return true;
  // Access retains the form's entered time. Allow a small clock/form-time
  // difference only when the server had already seen this scheduled job by
  // upload time. Historical captures must not attach to a later trip.
  return isActiveJob(job.status)
    && job.siteWeighInWeight == null
    && Date.parse(job.createdAt) - Date.parse(firstAt) <= CAPTURE_CLOCK_SKEW_MS
    && Date.parse(job.createdAt) <= Date.parse(observedAt);
}

function captureTime(row, index, offset) {
  const date = String(row[`TARIH${index}`] || '').slice(0, 10);
  const time = String(row[`SAAT${index}`] || '').match(/^(?:\d{4}-\d{2}-\d{2}[T ])?(\d{2}:\d{2}:\d{2})/);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !time) throw blocked('CAPTURE_TIME_REQUIRED');
  const calendar = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== date || date === '1899-12-30'
    || !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time[1])) throw blocked('INVALID_CAPTURE_TIME');
  const value = new Date(`${date}T${time[1]}${offset}`);
  if (!Number.isFinite(value.getTime())) throw blocked('INVALID_CAPTURE_TIME');
  return value.toISOString();
}

function captureIdentity(row, config) {
  const firstAt = captureTime(row, 1, config.utcOffset);
  const key = createHash('sha256').update(JSON.stringify([config.sourceId, plate(row.PLAKA), firstAt])).digest('hex');
  return { key, firstAt };
}

function capture(row, config, weightUnit) {
  const { key, firstAt } = captureIdentity(row, config);
  if (!['kg', 'tonnes'].includes(String(weightUnit || '').toLowerCase())) throw blocked('WEIGHT_UNIT_REQUIRED');
  const divisor = String(weightUnit).toLowerCase() === 'kg' ? 1000 : 1;
  const first = Number(row.TARTIM1) / divisor;
  const second = row.TARTIM2 == null || row.TARTIM2 === '' || Number(row.TARTIM2) === 0 ? null : Number(row.TARTIM2) / divisor;
  if (!plate(row.PLAKA) || !Number.isFinite(first) || first <= 0 || (second !== null && (!Number.isFinite(second) || second <= 0 || second === first))) throw blocked('INVALID_SITE_WEIGHT');
  const secondAt = second === null ? null : captureTime(row, 2, config.utcOffset);
  if (secondAt && Date.parse(secondAt) < Date.parse(firstAt)) throw Object.assign(blocked('INVALID_CAPTURE_CHRONOLOGY'), { details: { firstAt, secondAt, firstDate: row.TARIH1, secondDate: row.TARIH2 } });
  if (second !== null) {
    const supplied = row.NET == null || row.NET === '' ? null : Number(row.NET) / divisor;
    if (supplied !== null && (!Number.isFinite(supplied) || supplied < 0 || Math.abs(supplied - Math.abs(first - second)) > 0.000001)) throw blocked('NET_WEIGHT_MISMATCH');
    // Increasing weights are accepted only with a verified source NET.
    if (second > first && supplied === null) throw blocked('INVALID_SITE_WEIGHT');
  }
  return { key, first, second, firstAt, secondAt };
}

function unique(items, code) {
  if (items.length > 1) throw blocked(code);
  return items[0];
}

// Duplicate driver records (a bridge-created stub plus a manually registered
// profile) share a name but must not stall the whole weighbridge. Prefer the
// most complete record, then a stable id, so unscheduled captures resolve.
function pickDriver(drivers, driverValue, config = {}, aliases = [], vendorId) {
  const identifierMatches = drivers.filter(driver => [driver.id, driver.nationalId, driver.licenseNumber, driver.phone]
    .some(value => normalize(value) === driverValue));
  if (identifierMatches.length === 1) return { driver: identifierMatches[0], resolution: { status: 'exact', method: 'identifier', score: 1, originalName: driverValue, candidates: [] } };
  if (identifierMatches.length > 1) throw blocked('DRIVER_REVIEW_REQUIRED', { originalName: driverValue, status: 'ambiguous_identifier' });
  const result = matchDriver(driverValue, drivers, { ...(config.driverMatching || {}), aliases, vendorId });
  if (result.status === 'exact' || result.status === 'auto') return { driver: result.match, resolution: result };
  if (result.status === 'review' || result.status === 'ambiguous') {
    throw blocked('DRIVER_REVIEW_REQUIRED', { originalName: result.originalName, status: result.status, score: result.score, candidates: result.candidates });
  }
  return { driver: null, resolution: result };
}

function matchesContext(job, row, config) {
  const reference = normalize(row[config.poField || 'DIGER5_ISIM']);
  if (reference && !job.isUnscheduled && ![job.id, job.jobId, job.purchaseOrderId, job.poNumber].some(v => normalize(v) === reference)) return false;
  const checks = [
    [row[config.driverField || 'DIGER3_ISIM'], [job.driverId, job.driverName, job.licenseNumber]],

    [row.DIGER1_ISIM, [job.materialSource, job.quarryLocation, job.quarryName]],
    [row.DIGER2_ISIM, [job.siteId, job.siteName]],
    // External codes such as SAND are not application material IDs.
    [row.MALZEME_ADI && job.materialName && materialNamesMatch(row.MALZEME_ADI, job.materialName) ? '' : row.MALZEME_KODU,
      [job.materialId, job.materialCode, job.materialNumber]],

  ];
  const vendorValues = [job.vendorId, job.vendorName, job.companyName].filter(Boolean);
  if (normalize(row.FIRMA_ADI) && vendorValues.length && !vendorValues.some(v => normalize(v) === normalize(row.FIRMA_ADI))
    && !(job.isUnscheduled && matchVendor(row.FIRMA_ADI, [{ id: job.vendorId, name: job.vendorName, companyName: job.companyName }]).match)) return false;
  if (normalize(row.MALZEME_ADI) && job.materialName && !materialNamesMatch(row.MALZEME_ADI, job.materialName)) return false;
  return checks.every(([value, expected]) => !normalize(value)
    || !expected.some(v => normalize(v))
    || expected.some(v => normalize(v) === normalize(value)));
}

function isSiteSchedule(job) {
  return isActiveJob(job.status) && (job.weighInWeight != null && job.weighOutWeight != null
    || ['DISPATCHED', 'IN_TRANSIT', 'ARRIVED_AT_SITE', 'SITE_WEIGHED_IN'].includes(normalizeJobStatus(job.status)));
}

function customOrder(orders, row, config, resolved = {}) {
  const reference = normalize(row[config.poField || 'DIGER5_ISIM']);
  const closed = new Set(['COMPLETED', 'COMPLETE', 'DELIVERED', 'FULFILLED', 'CLOSED', 'CANCELLED', 'CANCELED', 'ARCHIVED', 'EXCESS', 'OVERDELIVERED', 'OVER_DELIVERED']);
  const matchesContext = order => {
    const vendor = normalize(row.FIRMA_ADI);
    const material = normalize(row.MALZEME_ADI || row.MALZEME_KODU);
    const vendorMatch = !vendor || (resolved.vendor && vendorShort(order.vendorId) === vendorShort(resolved.vendor.id)) || [order.vendorId, order.vendorName, order.companyName].some(value => normalize(value) === vendor);
    const materialMatch = !material || (resolved.material && order.materialId === resolved.material.id)
      || [order.materialId, order.materialNumber].some(value => normalize(value) === material)
      || materialNamesMatch(order.materialName, row.MALZEME_ADI || row.MALZEME_KODU);
    return vendorMatch && materialMatch;
  };
  const referenced = reference && orders.filter(order => [order.id, order.poNumber].some(value => normalize(value) === reference));
  // The weighbridge reference is advisory. Vendor + material identifies the
  // commercial PO when Access sends a stale, blank, or differently formatted
  // reference. Only fall back to creating a PO when no existing PO matches.
  let matches = referenced?.length ? referenced.filter(matchesContext) : [];
  if (!matches.length) matches = orders.filter(matchesContext);
  const choose = options => {
    const order = selectBridgePurchaseOrder(options, { vendor: row.FIRMA_ADI, material: row.MALZEME_ADI || row.MALZEME_KODU, siteId: resolved.site?.id, siteName: row.DIGER2_ISIM, origin: row.DIGER1_ISIM });
    if (!order && options.length > 1) throw blocked('AMBIGUOUS_PURCHASE_ORDER');
    return order;
  };
  const order = choose(matches.filter(order => !closed.has(normalize(order.status))));
  if (!order) throw blocked(matches.length ? 'PURCHASE_ORDER_CLOSED' : 'PURCHASE_ORDER_REQUIRED');
  if (!order.poNumber || !order.vendorId) throw blocked('PURCHASE_ORDER_REFERENCES_REQUIRED');
  return order;
}

// A custom (unscheduled) capture still needs a truck, driver, vendor, site,
// material and an open purchase order before it can become a delivery order.
// Auto-provision whatever is missing so in-yard trucks flow through without
// manual data entry. IDs use the app's shared sequential counters (V/D/T/PO);
// name matching on retries keeps the flow idempotent without duplicate entities.
async function resolveCustomCapture(repository, row, config, vehicle, capturedDriver) {
  const toCreate = [];
  const now = new Date().toISOString();
  const stableId = (collection, value) => `AB-${hash([config.sourceId, collection, normalize(value)]).slice(0, 24)}`;

  if (!vehicle) {
    vehicle = { id: await repository.nextId('truck'), plateNumber: plate(row.PLAKA), registrationNumber: plate(row.PLAKA), status: 'active', bridgeCreated: true, createdBy: 'access_bridge', sourceId: config.sourceId };
    toCreate.push(['vehicles', vehicle.id, vehicle]);
  }

  const vendors = (await repository.all('vendors')) || [];
  const vendorName = String(row.FIRMA_ADI || '').trim() || `Unspecified vendor (${config.sourceId})`;
  const aliases = (await repository.all('vendorAliases')) || [];
  const vendorMatch = matchVendor(vendorName, vendors, { ...(config.vendorMatching || {}), aliases });
  let vendor = vendorMatch.match || null;
  if (!vendor) {
    // Create only when there is no plausible existing vendor. A fuzzy review
    // or ambiguity still requires human confirmation to avoid mis-assignment.
    if (vendorMatch.status !== 'no_match') throw blocked('VENDOR_REVIEW_REQUIRED');
    const vendorId = await repository.nextId('vendor');
    vendor = {
      id: vendorId,
      vendorId,
      companyName: vendorMatch.canonicalName || vendorName,
      name: vendorMatch.canonicalName || vendorName,
      contactPerson: '',
      phone: '',
      email: '',
      status: 'active',
      fleetSize: 0,
      bridgeCreated: true,
      registrationIncomplete: true,
      createdBy: 'access_bridge',
      sourceId: config.sourceId,
      createdAt: now,
      updatedAt: now,
    };
    toCreate.push(['vendors', vendor.id, vendor]);
  }

  // The vendor is resolved after the truck; finish its association before
  // persisting an automatically provisioned vehicle.
  if (toCreate.some(([collection, id]) => collection === 'vehicles' && id === vehicle.id)) {
    vehicle.vendorId = vendor.id;
    vehicle.vendorIds = [vendor.id];
  }

  if (!capturedDriver) throw blocked('DRIVER_REVIEW_REQUIRED', { originalName: String(row[config.driverField || 'DIGER3_ISIM'] || '').trim() });

  const sites = (await repository.all('sites')) || [];
  const siteName = String(row.DIGER2_ISIM || '').trim() || `Unspecified site (${config.sourceId})`;
  let site = sites.find(s => [s.id, s.name, s.siteName].some(n => normalize(n) === normalize(siteName)));
  if (!site) {
    site = { id: stableId('sites', siteName), name: siteName, siteName, weighbridgeWeightUnit: 'kg', bridgeCreated: true, createdBy: 'access_bridge', sourceId: config.sourceId };
    toCreate.push(['sites', site.id, site]);
  }

  const materials = (await repository.all('materials')) || [];
  const materialName = String(row.MALZEME_ADI || row.MALZEME_KODU || '').trim() || 'Unspecified material';
  const materialCode = String(row.MALZEME_KODU || '').trim();
  let material = matchMaterial(materialName, materialCode, materials);
  if (!material) {
    material = { id: await repository.nextId('material'), name: materialName, materialName, code: materialCode, unit: 'tonnes', bridgeCreated: true, createdBy: 'access_bridge', sourceId: config.sourceId };
    toCreate.push(['materials', material.id, material]);
  }

  const orders = (await repository.all('purchaseOrders')) || [];
  let order;
  try { order = customOrder(orders, row, config, { vendor, material, site }); }
  catch (error) {
    // A closed PO is historical commercial data. Start a fresh active PO for
    // the new physical delivery instead of attaching the load to history.
    if (!['PURCHASE_ORDER_REQUIRED', 'PURCHASE_ORDER_CLOSED'].includes(error.code)) throw error;
  }
  if (!order) {
    const poSeq = await repository.nextId('purchase_order_v2');
    const poNumber = `${poSeq}/${vendorShort(vendor.id)}`;
    const poId = poNumber.replace(/\//g, '-');
    order = { id: poId, poNumber, vendorId: vendor.id, vendorName: vendor.name || vendor.companyName,
      siteId: site.id, siteName: site.name || site.siteName,
      materialId: material.id, materialName: material.name || material.materialName,
      unit: 'tonnes', status: 'active', bridgeCreated: true, createdBy: 'access_bridge', sourceId: config.sourceId, createdAt: now };
    toCreate.push(['purchaseOrders', order.id, order]);
  }
  order = { ...order, siteName: order.siteName || (order.siteId === site.id ? site.name || site.siteName : '') };
  return { vehicle, driver: capturedDriver, order, toCreate };
}

// Repository injection keeps matching testable without contacting production Firebase.
function createProcessor({ repository, deliveries, config }) {
  return async event => {
    if (['LEFT_WAITING', 'NO_LONGER_PRESENT'].includes(event.event_type) || (event.event_type === 'BASELINE' && event.table_name !== 'ICERIDEKI_ARACLAR')) return { status: 'ignored', reason: event.event_type };
    const row = normalizeCaptureDates(JSON.parse(event.payload), event.observed_utc, config.utcOffset);
    // Reject invalid dates/weights before provisioning or binding anything.
    capture(row, config, config.sourceWeightUnit || 'kg');
    const identity = captureIdentity(row, config);
    const vehicles = await repository.all('vehicles');
    let vehicle = resolveVehicle(vehicles, row.PLAKA);
    const drivers = await repository.all('drivers');
    const driverValue = normalize(row[config.driverField || 'DIGER3_ISIM']);
    const driverAliases = (await repository.all('driverAliases')) || [];
    let driverResolution = driverValue ? pickDriver(drivers, driverValue, config, driverAliases) : null;
    let capturedDriver = driverResolution?.driver || null;
    if (driverValue && !capturedDriver && driverResolution?.resolution?.status === 'no_match') {
      const id = await repository.nextId('driver');
      capturedDriver = await repository.create('drivers', id, {
        id, name: driverValue, fullName: driverValue, driverCode: id, driverNumber: id, status: 'active',
        bridgeCreated: true, createdBy: 'access_bridge', sourceId: config.sourceId,
        registrationIncomplete: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      });
      driverResolution = { driver: capturedDriver, resolution: { ...driverResolution.resolution, status: 'created', method: 'new_driver' } };
    }
    const jobs = (await repository.all('deliveryOrders')).map(toTonnes);
    const orders = await repository.all('purchaseOrders');
    const orderFor = job => orders.find(order => (job.purchaseOrderId && order.id === job.purchaseOrderId)
      || (job.poNumber && normalize(order.poNumber) === normalize(job.poNumber)));
    const materials = await repository.all('materials');
    const vendorResult = row.FIRMA_ADI ? matchVendor(row.FIRMA_ADI, await repository.all('vendors'), { ...(config.vendorMatching || {}), aliases: await repository.all('vendorAliases') }) : null;
    if (capturedDriver && vendorResult?.match?.id) {
      const vendorId = vendorResult.match.id;
      const vendorIds = Array.from(new Set([...(capturedDriver.vendorIds || []), vendorId]));
      if (typeof repository.update === 'function') {
        await repository.update('drivers', capturedDriver.id, { vendorId, vendorIds, driverCode: capturedDriver.driverCode || capturedDriver.id, driverNumber: capturedDriver.driverNumber || capturedDriver.id });
      }
      capturedDriver = { ...capturedDriver, vendorId, vendorIds, driverCode: capturedDriver.driverCode || capturedDriver.id, driverNumber: capturedDriver.driverNumber || capturedDriver.id };
    }
    const contextMatches = job => {
      const enriched = { ...orderFor(job), ...job };
      const material = materials.find(item => item.id === enriched.materialId);
      const codeMatches = normalize(row.MALZEME_KODU) && material &&
        [material.id, material.code, material.materialCode, material.materialNumber].some(value => normalize(value) === normalize(row.MALZEME_KODU));
      const contextRow = { ...row,
        ...(vendorResult?.match && vendorShort(vendorResult.match.id) === vendorShort(enriched.vendorId) ? { FIRMA_ADI: enriched.vendorId } : {}),
        ...(codeMatches ? { MALZEME_KODU: job.materialId } : {}),
        ...(capturedDriver && capturedDriver.id === job.driverId ? { [config.driverField || 'DIGER3_ISIM']: job.driverId } : {}),
      };
      return matchesContext({ ...enriched, poNumber: job.poNumber || orderFor(job)?.poNumber }, contextRow, config);
    };
    // A completed weigh-out must never be gated by schedule/PO/driver matching:
    // the truck physically left, so attach the exit weigh to whichever job
    // already recorded its weigh-in for this plate around the same first-weigh
    // time. Schedule matching stays as non-blocking enrichment for weigh-in only.
    const hasSecondWeigh = row.TARTIM2 != null && row.TARTIM2 !== '' && Number(row.TARTIM2) !== 0;
    if (hasSecondWeigh) {
      const weighOutTargets = jobs.filter(j =>
        plateMatches(j.plateNumber, row.PLAKA)
        && j.siteWeighInWeight != null && j.siteWeighOutWeight == null
        && j.siteWeighInAt && Math.abs(Date.parse(j.siteWeighInAt) - Date.parse(identity.firstAt)) <= WEIGH_OUT_MATCH_WINDOW_MS);
      if (weighOutTargets.length) {
        const target = weighOutTargets.slice().sort((a, b) =>
          Math.abs(Date.parse(a.siteWeighInAt) - Date.parse(identity.firstAt))
          - Math.abs(Date.parse(b.siteWeighInAt) - Date.parse(identity.firstAt)))[0];
        const targetSiteId = target.siteId || '';
        const allSites = await repository.all('sites');
        const targetSite = allSites.find(s => s.id === targetSiteId);
        const weights = capture(row, config, config.sourceWeightUnit || targetSite?.weighbridgeWeightUnit);
        // Access can correct the first weighing when it publishes the completed
        // KAYITLAR row. The completed row is authoritative because it contains
        // both weights and the ticket number; do not leave the delivery blocked
        // on the older provisional first-weight value.
        const firstWeightChanged = Math.abs(Number(target.siteWeighInWeight) - weights.first) > 0.000001;
        const actor = String(row.OPERATOR_ADI || 'Access weighbridge');
        const net = Math.abs(weights.first - weights.second);
        const updated = await deliveries.updateFresh(target.id, {
          ...(firstWeightChanged ? {
            siteWeighInWeight: weights.first,
            siteWeighInAt: weights.firstAt,
            siteWeighInByName: actor,
          } : {}),
          siteWeighOutWeight: weights.second, siteWeighOutAt: weights.secondAt, siteNetWeight: net,
          accessWeighDirection: weights.second > weights.first ? 'loading' : 'unloading',
          ...(isWarehouseReceipt(target) ? {} : { quantityDelivered: net }),
          receivedAt: weights.secondAt, receivedBy: actor, receivedLocation: target.siteName || '',
          siteWeighOutByName: actor, status: 'SITE_WEIGHED_OUT',
        });
        return { status: 'processed', jobId: target.id, receiptNoteId: updated.receiptNoteId || null };
      }
    }
    let job = unique(jobs.filter(j => j.accessBridgeKey === identity.key), 'DUPLICATE_CAPTURE');
    if (!job) {
      const candidates = jobs.filter(j => (isSiteSchedule(j) || (j.siteWeighInAt && Math.abs(Date.parse(j.siteWeighInAt) - Date.parse(identity.firstAt)) <= CAPTURE_CLOCK_SKEW_MS))
        && (plate(j.plateNumber) ? plateMatches(j.plateNumber, row.PLAKA) : vehicle && j.vehicleId === vehicle.id)
        && scheduleExistedAtCapture(j, identity.firstAt, event.observed_utc));
      const contextual = hasSecondWeigh || candidates.length > 1 ? candidates.filter(contextMatches) : candidates;
      // A completed two-weigh record is a physically completed trip. If it
      // does not match the context of a same-plate scheduled candidate, do
      // not attach it to that schedule; let it proceed as a custom job.
      // First-weigh records still block on a conflicting scheduled context.
      if (candidates.length && !contextual.length && !hasSecondWeigh) throw blocked('SCHEDULE_CONTEXT_MISMATCH');
      job = unique(contextual, 'AMBIGUOUS_SCHEDULE');
    }
    // Vendor is the authoritative commercial owner of a capture. A truck can
    // work for several vendors, so never attach a RIOTRANS capture to a
    // same-plate WELLSELECT schedule (or vice versa). Let the custom-capture
    // path resolve the matching vendor PO and create the correctly scoped trip.
    if (job && row.FIRMA_ADI && vendorResult?.match?.id && job.vendorId
      && vendorResult.match.id !== job.vendorId) job = null;
    let newOrder;
    if (!job) {
      // Unmatched weighbridge captures are real trips. Record them as unscheduled
      // instead of parking them: schedule matching is enrichment, never a gate.
      const custom = await resolveCustomCapture(repository, row, config, vehicle, capturedDriver);
      vehicle = custom.vehicle;
      capturedDriver = custom.driver;
      newOrder = custom.order;
      job = {
        purchaseOrderId: newOrder.id, poNumber: newOrder.poNumber,
        vendorId: newOrder.vendorId, vendorName: newOrder.vendorName || '', companyName: newOrder.companyName || newOrder.vendorName || '',
        driverId: capturedDriver.id, driverName: capturedDriver.name || capturedDriver.fullName || '',
        vehicleId: vehicle.id, plateNumber: vehicle.registrationNumber || vehicle.plateNumber,
        siteId: newOrder.siteId || '', siteName: newOrder.siteName || '',
        materialId: newOrder.materialId || '', materialName: newOrder.materialName || '',
        materialSource: String(row.DIGER1_ISIM || newOrder.materialSource || newOrder.quarryName || ''),
        quarryId: newOrder.quarryId || '', quarryName: newOrder.quarryName || '',
        unit: newOrder.unit || '', quantityOrdered: Number(newOrder.quantity || 0), quantityDelivered: 0,
        storageLot: newOrder.storageLot || '', banker: newOrder.banker || '',
        isUnscheduled: true, status: 'DISPATCHED', createdBy: 'access_bridge',
      };
      // Warehouse dispatches require their existing shipment/product references.
      if (isWarehouseReceipt(newOrder) || normalize(job.materialSource) === 'WAREHOUSE') throw blocked('WAREHOUSE_SHIPMENT_REQUIRED');
      // Persist auto-provisioned entities before the job references them.
      for (const [collection, id, record] of custom.toCreate) await repository.create(collection, id, record);
    } else if (!vehicle) {
      // A scheduled job matched by plate still needs its truck registered.
      throw blocked('UNKNOWN_TRUCK');
    }
    if ((plate(job.plateNumber) && !plateMatches(job.plateNumber, row.PLAKA))
      || (job.vehicleId && job.vehicleId !== vehicle.id)
      || (job.accessCapture?.plateNumber && !plateMatches(job.accessCapture.plateNumber, row.PLAKA))) throw blocked('CAPTURE_PLATE_MISMATCH');
    if (capturedDriver && job.driverId && capturedDriver.id !== job.driverId) {
      // A scheduled job can contain an old driver assignment. On retry, allow
      // the bridge capture to repair that assignment only when the incoming
      // vendor matches the job and the driver is not currently working an
      // active job for another vendor. This keeps one driver record/code while
      // preventing cross-vendor double booking.
      const incomingVendorId = vendorResult?.match?.id || job.vendorId;
      const activeOtherVendor = jobs.find(candidate =>
        candidate.id !== job.id
        && candidate.driverId === capturedDriver.id
        && isActiveJob(candidate.status)
        && candidate.vendorId
        && incomingVendorId
        && candidate.vendorId !== incomingVendorId);
      if (activeOtherVendor) throw blocked('DRIVER_ACTIVE_OTHER_VENDOR', {
        driverId: capturedDriver.id,
        activeJobId: activeOtherVendor.id,
        activeVendorId: activeOtherVendor.vendorId,
        requestedVendorId: incomingVendorId,
      });
      const vendorMatchesJob = Boolean(row.FIRMA_ADI) && (!job.vendorId
        || (vendorResult?.match?.id && vendorResult.match.id === job.vendorId)
        || normalize(row.FIRMA_ADI) === normalize(job.vendorName)
        || normalize(row.FIRMA_ADI) === normalize(job.companyName));
      if (vendorMatchesJob && typeof deliveries.updateFresh === 'function') {
        job = await deliveries.updateFresh(job.id, {
          driverId: capturedDriver.id,
          driverName: capturedDriver.name || capturedDriver.fullName || '',
          driverCode: capturedDriver.driverCode || capturedDriver.driverNumber || capturedDriver.id,
        });
      } else {
        throw blocked('SCHEDULE_DRIVER_MISMATCH');
      }
    }
    // Registered identifiers (including national ID) confirm the same driver.
    if (!newOrder && !contextMatches(job)) throw blocked('SCHEDULE_CONTEXT_MISMATCH');
    const po = orderFor(job);
    const siteId = job.siteId || po?.siteId || '';
    if (newOrder && !siteId) throw blocked('SITE_REQUIRED');
    if (!siteId && !(job && config.sourceWeightUnit)) throw blocked('SITE_REQUIRED');
    const site = (await repository.all('sites')).find(s => s.id === siteId);
    if (siteId && !site) throw blocked('UNKNOWN_SITE');
    const weights = capture(row, config, config.sourceWeightUnit || site?.weighbridgeWeightUnit);
    if (newOrder) {
      // Store identity on creation, so a failed first weighing can safely retry.
      const basePo = String(newOrder.poNumber).split('/')[0];
      job = await deliveries.create({ ...job,
        jobKey: `${basePo}/${newOrder.vendorId}/${capturedDriver.id}/${vehicle.id}`,
        accessBridgeKey: weights.key, accessBridgeSource: config.sourceId,
      });
    }
    if (job?.accessBridgeKey && job.accessBridgeKey !== weights.key) throw blocked('JOB_ALREADY_BOUND');
    // Save the cross-table identity before weighing. Recovery can find this job
    // even if the process dies between a job write and acknowledging the event.
    if (!job.accessBridgeKey) {
      if (!hasSecondWeigh && job.siteWeighInWeight != null && Math.abs(Number(job.siteWeighInWeight) - weights.first) > 0.000001) throw blocked('APP_WEIGHT_CONFLICT');
      job = toTonnes(await repository.bind(job.id, weights.key, config.sourceId, siteId));
    } else if (job.accessBridgeKey !== weights.key) throw blocked('JOB_ALREADY_BOUND');
    const bridgeFirstWeightDiffers = job.siteWeighInWeight != null
      && Math.abs(Number(job.siteWeighInWeight) - weights.first) > 0.000001;
    if (bridgeFirstWeightDiffers && !hasSecondWeigh) throw blocked('FIRST_WEIGHT_CHANGED');
    if (job.siteWeighOutWeight != null) {
      if (weights.second !== null && Math.abs(Number(job.siteWeighOutWeight) - weights.second) > 0.000001) throw blocked('SECOND_WEIGHT_CHANGED');
      return { status: 'processed', jobId: job.id, receiptNoteId: job.receiptNoteId || null };
    }
    if (!isActiveJob(job.status)) throw blocked('JOB_CLOSED');
    const actor = String(row.OPERATOR_ADI || 'Access weighbridge');
    if (job.siteWeighInWeight == null) job = await deliveries.updateFresh(job.id, {
      siteWeighInWeight: weights.first, siteWeighInAt: weights.firstAt, siteWeighInByName: actor,
      accessCapture: { plateNumber: plate(row.PLAKA), driverName: String(row[config.driverField || 'DIGER3_ISIM'] || ''),
        company: String(row.FIRMA_ADI || ''), origin: String(row.DIGER1_ISIM || ''), destination: String(row.DIGER2_ISIM || ''),
        material: String(row.MALZEME_ADI || ''), reference: String(row[config.poField || 'DIGER5_ISIM'] || ''),
        explanation: String(row.DIGER4_ISIM || ''), capturedAt: weights.firstAt, observedAt: event.observed_utc || null },
    });
    if (weights.second !== null) {
      const net = Math.abs(weights.first - weights.second);
      job = await deliveries.updateFresh(job.id, {
        ...(bridgeFirstWeightDiffers ? {
          siteWeighInWeight: weights.first,
          siteWeighInAt: weights.firstAt,
          siteWeighInByName: actor,
        } : {}),
        siteWeighOutWeight: weights.second, siteWeighOutAt: weights.secondAt, siteNetWeight: net,
        accessWeighDirection: weights.second > weights.first ? 'loading' : 'unloading',
        ...(isWarehouseReceipt(job) ? {} : { quantityDelivered: net }),
        receivedAt: weights.secondAt, receivedBy: actor, receivedLocation: job.siteName || '',
        siteWeighOutByName: actor, status: 'SITE_WEIGHED_OUT',
      });
    }
    return { status: 'processed', jobId: job.id, receiptNoteId: job.receiptNoteId || null };
  };
}
module.exports = { createProcessor, capture, captureTime };
