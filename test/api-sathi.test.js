// The API Sathi client and the RC reply reader, with HTTP faked: success,
// verified:false, 422, 402, 429 then success, 5xx retries exhausted; and
// every date format and field name seen in their docs and their sandbox.

const test = require('node:test');
const assert = require('node:assert/strict');

const api = require('../services/apiSathi');
const rc = require('../services/rcLookup');

/** fetch answering [answers] in turn; records each request. */
function fakeFetch(answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const next = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (next instanceof Error) throw next;
    const { status = 200, body = {}, headers = {} } = next;
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', 'x-call-id': `call-${calls.length}`, ...headers }
    });
  };
  return { fetchImpl, calls };
}

const waits = [];
const sleep = async (ms) => { waits.push(ms); };

test('API Sathi client', async (t) => {
  const saved = process.env.API_SATHI_KEY;
  t.after(() => { process.env.API_SATHI_KEY = saved; });
  process.env.API_SATHI_KEY = 'live_unit_test_key';

  await t.test('success: their URL with the trailing slash, one key header, an idempotency key', async () => {
    const { fetchImpl, calls } = fakeFetch([{ body: { verified: true, insurance_upto: '2027-01-15' } }]);
    const answer = await api.call('vehicle-rc-v1', { rc_number: 'KL07AB1234' }, { fetchImpl, sleep });
    assert.equal(calls[0].url, 'https://apisathi.in/gw/v1/vehicle-rc-v1/');
    assert.equal(calls[0].headers['X-API-Key'], 'live_unit_test_key');
    assert.match(calls[0].headers['Idempotency-Key'], /^[0-9a-f-]{36}$/);
    assert.equal(calls[0].headers['X-Tenant-ID'], undefined);
    assert.deepEqual(calls[0].body, { rc_number: 'KL07AB1234' });
    assert.equal(answer.callId, 'call-1');
    assert.equal(answer.sandbox, false);
  });

  await t.test('422: not retried; the code, status and call id carried', async () => {
    const { fetchImpl, calls } = fakeFetch([{
      status: 422, body: { error: { code: 'INVALID_INPUT', message: 'bad rc', call_id: 'c-422' } }
    }]);
    await assert.rejects(api.call('vehicle-rc-v1', {}, { fetchImpl, sleep }), (e) =>
      e instanceof api.ApiSathiError && e.code === 'INVALID_INPUT' && e.httpStatus === 422 && e.callId === 'c-422');
    assert.equal(calls.length, 1);
  });

  await t.test('402 wallet empty: not retried', async () => {
    const { fetchImpl, calls } = fakeFetch([{ status: 402, body: { error: { code: 'INSUFFICIENT_BALANCE', message: 'recharge' } } }]);
    await assert.rejects(api.call('vehicle-rc-v1', {}, { fetchImpl, sleep }), { code: 'INSUFFICIENT_BALANCE', httpStatus: 402 });
    assert.equal(calls.length, 1);
  });

  await t.test('429 then success: waits Retry-After, same idempotency key', async () => {
    waits.length = 0;
    const { fetchImpl, calls } = fakeFetch([
      { status: 429, body: { error: { code: 'RATE_LIMITED' } }, headers: { 'retry-after': '3' } },
      { body: { verified: true } }
    ]);
    const answer = await api.call('vehicle-rc-v1', {}, { fetchImpl, sleep });
    assert.equal(answer.callId, 'call-2');
    assert.deepEqual(waits, [3000]);
    assert.equal(calls[0].headers['Idempotency-Key'], calls[1].headers['Idempotency-Key']);
  });

  await t.test('5xx: retried twice (2 s, 6 s), then given up', async () => {
    waits.length = 0;
    const { fetchImpl, calls } = fakeFetch([{ status: 502, body: { error: { code: 'VENDOR_ERROR', call_id: 'c-502' } } }]);
    await assert.rejects(api.call('vehicle-rc-v1', {}, { fetchImpl, sleep }), (e) =>
      e.code === 'VENDOR_ERROR' && e.transient && e.callId === 'c-502');
    assert.equal(calls.length, 3);
    assert.deepEqual(waits, [2000, 6000]);
  });

  await t.test('5xx then success', async () => {
    const { fetchImpl } = fakeFetch([{ status: 503, body: { error: { code: 'ROUTER_NO_VENDOR' } } }, { body: { verified: true } }]);
    assert.equal((await api.call('vehicle-rc-v1', {}, { fetchImpl, sleep })).callId, 'call-2');
  });

  await t.test('no answer at all: retried, then a timeout error', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const { fetchImpl, calls } = fakeFetch([timeout]);
    await assert.rejects(api.call('vehicle-rc-v1', {}, { fetchImpl, sleep }), { code: 'TIMEOUT', httpStatus: 504 });
    assert.equal(calls.length, 3);
  });

  await t.test('a long Retry-After is not waited out', async () => {
    const { fetchImpl, calls } = fakeFetch([{ status: 429, body: {}, headers: { 'retry-after': '120' } }]);
    await assert.rejects(api.call('vehicle-rc-v1', {}, { fetchImpl, sleep }), { httpStatus: 429 });
    assert.equal(calls.length, 1);
  });

  await t.test('without a key: refused before any call; a test_ key is the sandbox', async () => {
    delete process.env.API_SATHI_KEY;
    const { fetchImpl, calls } = fakeFetch([{ body: {} }]);
    await assert.rejects(api.call('vehicle-rc-v1', {}, { fetchImpl, sleep }), { code: 'NOT_CONFIGURED' });
    assert.equal(calls.length, 0);
    process.env.API_SATHI_KEY = 'test_abc';
    assert.equal(api.isSandbox(), true);
  });
});

test('RC reply reader', async (t) => {
  await t.test('numbers: spaces, dashes and case don\'t matter; junk is refused', () => {
    assert.equal(rc.normaliseRcNumber('kl 07 ab-1234'), 'KL07AB1234');
    assert.equal(rc.normaliseRcNumber('KL-03-Q-5708'), 'KL03Q5708');
    assert.equal(rc.normaliseRcNumber('KL'), null);
    assert.equal(rc.normaliseRcNumber('22BH1234AA'), null);
    assert.equal(rc.normaliseRcNumber(''), null);
  });

  await t.test('dates in every format seen, as that day\'s midnight', () => {
    const day = (d) => d && [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours()];
    assert.deepEqual(day(rc.parseRcDate('2027-08-20')), [2027, 8, 20, 0]);
    assert.deepEqual(day(rc.parseRcDate('20-08-2027')), [2027, 8, 20, 0]);
    assert.deepEqual(day(rc.parseRcDate('20/08/2027')), [2027, 8, 20, 0]);
    assert.deepEqual(day(rc.parseRcDate('20-Aug-2027')), [2027, 8, 20, 0]);
    assert.deepEqual(day(rc.parseRcDate('2027-08-20T00:00:00')), [2027, 8, 20, 0]);
    for (const bad of ['', 'NA', 'LTT', '31-02-2027', '1990-01-15', null, undefined]) {
      assert.equal(rc.parseRcDate(bad), null, String(bad));
    }
  });

  await t.test('their documented reply: fitness and insurance, no tax or PUC', () => {
    const { status, details } = rc.readReply({
      verified: true, rc_number: 'KL07AB1234', maker_model: 'MAHINDRA BOLERO', owner_name: 'SOMEONE',
      fitness_upto: '2027-03-01', insurance_upto: '2027-01-15', vehicle_class: 'LMV', fuel_type: 'DIESEL',
      registration_date: '2015-06-01'
    });
    assert.equal(status, 'found');
    assert.deepEqual(Object.keys(details.dates).sort(), ['insuranceExpiry', 'testDate']);
    assert.equal(details.model, 'MAHINDRA BOLERO');
    assert.equal(JSON.stringify(details).includes('SOMEONE'), false, 'no owner name kept');
  });

  await t.test('the sandbox\'s reply: tax and PUC names, dd-mm-yyyy, no "verified"', () => {
    const { status, details } = rc.readReply({
      result_code: 0, maker: 'TATA', model: 'NEXON', insurance_upto: '2026-08-20',
      tax_upto: '31-03-2027', pucc_upto: '15/01/2027', reg_date: '01-01-2020', owner_name: 'X'
    });
    assert.equal(status, 'found');
    assert.deepEqual(Object.keys(details.dates).sort(), ['insuranceExpiry', 'pollutionDate', 'taxDate']);
    assert.equal(details.manufacturer, 'TATA');
    assert.equal(details.model, 'NEXON');
  });

  await t.test('a live reply (Kerala goods vehicle): all four dates, fitness from the raw record', () => {
    // The shape of a real 200 from vehicle-rc-v1 (2026-12-01); number and
    // policy made up.
    const live = {
      raw: {
        rcInsuranceUpto: '12-May-2027', rcTaxUpto: '31-Dec-2026', rcPuccUpto: '06-Nov-2026',
        rcFitUpto: '15-May-2027', rcMakerDesc: 'MAHINDRA & MAHINDRA LIMITED', rcMakerModel: 'MAXX PICK UP',
        rcVhClassDesc: 'Goods Carrier', rcVhType: 'T', rcInsurancePolicyNo: '0000000000', rcRegnNo: 'KL99ZZ0001'
      },
      maker: 'MAHINDRA & MAHINDRA LIMITED', model: 'MAXX PICK UP', reg_no: 'KL99ZZ0001', status: 'ACTIVE',
      message: 'Valid Authentication', reg_date: '07-11-2005', tax_upto: '31-12-2026', fuel_type: 'DIESEL',
      pucc_upto: '06-11-2026', owner_name: null, result_code: 101, is_commercial: true,
      vehicle_class: 'Goods Carrier', insurance_upto: '12-05-2027', rc_expiry_date: '15-05-2027',
      insurance_policy_number: '0000000000'
    };
    const { status, details } = rc.readReply(live);
    assert.equal(status, 'found');
    const ymd = (d) => [d.getFullYear(), d.getMonth() + 1, d.getDate()];
    assert.deepEqual(ymd(details.dates.insuranceExpiry), [2027, 5, 12]);
    assert.deepEqual(ymd(details.dates.taxDate), [2026, 12, 31]);
    assert.deepEqual(ymd(details.dates.pollutionDate), [2026, 11, 6]);
    assert.deepEqual(ymd(details.dates.testDate), [2027, 5, 15]);
    assert.equal(details.model, 'MAXX PICK UP');
    assert.equal(details.manufacturer, 'MAHINDRA & MAHINDRA LIMITED');
    assert.deepEqual(details.classification, { category: 'Goods Carriers', type: 'Pickup' });

    // Without rcFitUpto, a transport vehicle's RC expiry is its fitness.
    const { details: noFit } = rc.readReply({ ...live, raw: { ...live.raw, rcFitUpto: null } });
    assert.deepEqual(ymd(noFit.dates.testDate), [2027, 5, 15]);
    // A private vehicle's RC expiry is its 15-year registration: not a test date.
    const { details: privateCar } = rc.readReply({
      result_code: 101, is_commercial: false, vehicle_class: 'Motor Car', rc_expiry_date: '06-11-2035'
    });
    assert.equal(privateCar.dates.testDate, undefined);
  });

  await t.test('the vehicle type suggested from the RC: class, model, weight', () => {
    const s = (vehicleClass, model, extra = {}) => rc.suggestClassification({ vehicleClass, model, ...extra });
    const t2 = (category, type) => ({ category, type });
    // The live reply: a goods carrier named a pickup.
    assert.deepEqual(s('Goods Carrier', 'MAXX PICK UP MAHINDRA', { transport: true, unladenKg: 1620 }), t2('Goods Carriers', 'Pickup'));
    assert.deepEqual(s('Goods Carrier', 'BOLERO PIK-UP'), t2('Goods Carriers', 'Pickup'));
    assert.deepEqual(s('Goods Carrier', 'TATA ACE HT'), t2('Goods Carriers', 'Tempo'));
    assert.deepEqual(s('Three Wheeler (Goods)', 'PIAGGIO APE XTRA'), t2('Goods Carriers', 'Tempo'));
    assert.deepEqual(s('Goods Carrier', 'EICHER PRO 2049'), t2('Goods Carriers', 'Mini Truck'));
    // An unknown name: the weight decides.
    assert.deepEqual(s('Goods Carrier', 'XYZ 100', { unladenKg: 800 }), t2('Goods Carriers', 'Tempo'));
    assert.deepEqual(s('Goods Carrier', 'XYZ 100', { unladenKg: 3500 }), t2('Goods Carriers', 'Mini Truck'));
    // Passengers: the model, as he groups them.
    assert.deepEqual(s('Motor Cab', 'BOLERO SLX', { transport: true }), t2('Passenger Carriers', 'Bolero'));
    assert.deepEqual(s('Motor Cab', 'MAHINDRA MAJOR', { transport: true }), t2('Passenger Carriers', 'Jeep'));
    assert.deepEqual(s('Maxi Cab', 'FORCE TEMPO TRAVELLER', { transport: true }), t2('Passenger Carriers', 'Van'));
    assert.deepEqual(s('Motor Cab', 'TOYOTA ETIOS', { transport: true }), t2('Commercial', 'Taxi'));
    assert.deepEqual(s('Three Wheeler (Passenger)', 'BAJAJ RE'), t2('Commercial', 'Auto-Rickshaw'));
    assert.deepEqual(s('Bus', 'TATA STARBUS'), t2('Commercial', 'Bus'));
    assert.deepEqual(s('Motor Car', 'MARUTI SWIFT'), t2('Passenger Carriers', 'Car'));
    // "van" inside a word is not a van; "ace" inside a word is not an Ace.
    assert.deepEqual(s('Motor Car', 'SAVANNA PLACE'), t2('Passenger Carriers', 'Car'));
    assert.equal(s('', ''), null);
  });

  await t.test('a date only in the raw source record is still found', () => {
    const { details } = rc.readReply({ verified: true, raw: { rc_fit_upto: '10-Dec-2027', rc_tax_upto: 'LTT' } });
    assert.deepEqual(Object.keys(details.dates), ['testDate']);
  });

  await t.test('verified:false, by result code', () => {
    assert.equal(rc.readReply({ verified: false, result_code: 103 }).status, 'notFound');
    assert.equal(rc.readReply({ verified: false, result_code: 102 }).status, 'invalid');
    assert.equal(rc.readReply({ verified: false, result_code: 106 }).status, 'multiple');
    assert.equal(rc.readReply({ verified: false }).status, 'notFound');
  });

  await t.test('dates only move forward', () => {
    const vehicle = {
      insuranceExpiry: new Date(2026, 7, 20), taxDate: new Date(2027, 2, 31),
      testDate: new Date(2027, 0, 1), pollutionDate: new Date(2026, 5, 1)
    };
    const out = rc.compareDates(vehicle, {
      insuranceExpiry: new Date(2027, 7, 20), // renewed in VAHAN
      taxDate: new Date(2027, 2, 31), // same
      testDate: new Date(2026, 0, 1) // VAHAN behind: he renewed already
    });
    assert.deepEqual(out.changes.map((c) => c.field), ['insuranceExpiry']);
    assert.deepEqual(out.same, ['taxDate']);
    assert.deepEqual(out.older.map((o) => o.field), ['testDate']);
    assert.deepEqual(out.missing, ['pollutionDate']);
  });
});
