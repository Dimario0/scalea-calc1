'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../data');
const I = require('../income');
const b = (id, checkIn, checkOut, price = 60, extra={}) => ({ id, guest: 'ДЕМО ' + id, checkIn, checkOut, price, ...extra });
const date = '2027-01-02';
const advance = (amountCents, receivedOn) => ({ status:'received', ...(amountCents == null ? {} : {amountCents}), ...(receivedOn ? {receivedOn} : {}) });
const payments = (id, amountCents, receivedOn) => ({[id]: {id, amountCents, ...(receivedOn ? {receivedOn} : {})}});
const crossing = D.buildBookingEdit({total:'300.01'}, b('cross','2026-12-30','2027-01-04',50,{
    advancePayment:advance(10000,'2026-11-10'), paymentEntries:payments('late',5000,'2027-02-01')
}));
const free = D.buildBookingEdit({total:'0'}, b('free','2027-01-10','2027-01-12'));
const legacy = b('old','2027-01-05','2027-01-08',25.55);
const quote = D.quoteStay('2027-06-30','2027-07-02');
const automatic = D.buildBooking({id:'tariff', checkIn:'2027-06-30',checkOut:'2027-07-02',price:quote.averagePrice,quote,
    advancePayment:advance(2500),guest:'=DEMO'});
const future = b('outside','2028-01-01','2028-01-04',60,{advancePayment:advance(2000,'2027-01-01')});
const unknownOutside = b('unknown-outside','2028-02-01','2028-02-03',60,{advancePayment:advance(null,'2027-01-03')});
const data = D.normalizeData({bookings:[crossing,free,legacy,automatic,future,unknownOutside], prices:[9], meta:{test:true}});
const report = (year, month) => I.getReport(data,year,month,date);
test('checkout excluded, crossing year exact cents reconcile and today counted as upcoming', () => {
    const dec = report(2026,12), jan = report(2027,1);
    assert.deepEqual([dec.stay.pastNights,dec.stay.totalCents], [2,12001]);
    const row = jan.stay.rows.find(r=>r.id==='cross');
    assert.deepEqual([row.pastNights,row.futureNights,row.totalCents,row.pastCents,row.futureCents], [1,2,18000,6000,12000]);
    assert.equal(dec.stay.totalCents+row.totalCents,30001);
    assert.equal(jan.stay.rows.find(r=>r.id==='free').futureNights,2);
    assert.equal(jan.stay.rows.find(r=>r.id==='free').totalCents,0);
    assert.equal(jan.stay.rows.find(r=>r.id==='old').totalCents,7700); // legacy rounded displayed total
});
test('actual receipt month independent of stay, deposit counted once', () => {
    const nov=report(2026,11), jan=report(2027,1), feb=report(2027,2), year=report(2027,0);
    assert.equal(nov.stay.totalCents,0); assert.equal(nov.receipts.totalCents,10000);
    assert.equal(jan.receipts.totalCents,2000); assert.equal(jan.receipts.rows[0].id,'outside');
    assert.equal(feb.stay.totalCents,0); assert.equal(feb.receipts.totalCents,5000);
    assert.deepEqual([year.receipts.advanceCents,year.receipts.laterCents,year.receipts.totalCents],[2000,5000,7000]);
});
test('undated and balances have explicitly overlap-based whole-booking scope', () => {
    const jun=report(2027,6), jul=report(2027,7), yr=report(2027,0);
    assert.equal(jun.stay.totalCents,8500); assert.equal(jul.stay.totalCents,11000);
    for (const r of [jun,jul]) { assert.equal(r.undated.totalCents,2500); assert.equal(r.balances.totalCents,17000); }
    assert.equal(yr.undated.totalCents,2500);
    assert.equal(yr.balances.rows.filter(r=>r.id==='tariff').length,1);
    // For crossing booking we have exact balance based on all payments, not monthly share.
    assert.equal(report(2026,12).balances.rows[0].amountCents,15001);
    assert.equal(report(2027,1).balances.rows.find(r=>r.id==='cross').amountCents,15001);
});
test('complimentary means known zero; historical unknown not invented; unknown dated advance is flagged even outside stay', () => {
    const jan=report(2027,1);
    assert.equal(jan.balances.knownCount,2);
    assert.deepEqual(jan.questions.map(r=>r.id),['old','unknown-outside']);
    assert.equal(jan.questions[1].dateInPeriod,true);
    assert.ok(!jan.balances.rows.some(r=>r.id==='old' || r.id==='free'));
    assert.equal(jan.receipts.totalCents,2000);
});
test('later undated payment and dated advance are separated; legacy unknown plus recorded receipts', () => {
    const rows = {bookings:[
        b('demo-one','2027-03-01','2027-03-03',60,{advancePayment:advance(1000,'2027-02-01'),paymentEntries:payments('later',2000)}),
        b('demo-two','2027-03-03','2027-03-05',60,{paymentEntries:payments('old-payment',1500,'2027-03-01')})
    ]};
    const r = I.getReport(D.normalizeData(rows),2027,3,date);
    assert.equal(r.receipts.totalCents,1500); assert.equal(r.undated.totalCents,2000);
    assert.equal(r.balances.totalCents,9000); assert.equal(r.questions[0].id,'demo-two');
});
test('year equals sum of months for nights and dated receipts (not balance or undated)', () => {
    for (const year of [2026,2027,2028]) {
        const months=Array.from({length:12},(_,i)=>report(year,i+1));
        const annual=report(year,0);
        for (const key of ['totalCents','pastNights','futureNights','pastCents','futureCents']) assert.equal(annual.stay[key],months.reduce((s,m)=>s+m.stay[key],0));
        assert.equal(annual.receipts.totalCents,months.reduce((s,m)=>s+m.receipts.totalCents,0));
    }
});
test('empty period, leap day, limits and no data mutations', () => {
    const before=JSON.stringify(data);
    const empty=report(2027,4);
    assert.equal(empty.stay.totalCents,0); assert.equal(empty.receipts.rows.length,0); assert.equal(empty.questions.length,0);
    assert.throws(()=>report(2027,-1),RangeError); assert.throws(()=>report(0,0),RangeError);
    assert.equal(I.getReport({bookings:[b('leap','2028-02-28','2028-03-01')]},2028,2,date).stay.futureNights,2);
    assert.equal(report(9999,12).stay.totalCents,0);
    report(2027,0); I.csv(report(2027,0)); assert.equal(JSON.stringify(data),before);
});
test('CSV detailed rows, exact decimal amounts, BOM, formula-safe user fields',()=>{
    const csv=I.csv(report(2027,0));
    assert.ok(csv.startsWith('\ufeff')); assert.ok(csv.includes('"170,00"'));
    assert.ok(csv.includes('"\'=DEMO"')); assert.ok(csv.includes('не сумма за месяц'));
    assert.ok(csv.includes('"Уточнить"')); assert.ok(csv.includes('"2027-02-01"'));
    assert.ok(csv.split('\r\n').length>10);
});

test('Owner release: 475 and 250 euros; 800 fully paid history and separate free April; tariffs alter new quotes only',()=>{
    const old1=D.buildBookingEdit({total:'400'},b('old1','2026-01-22','2026-02-22',15,{advancePayment:advance(40000)}));
    const old2=D.buildBookingEdit({total:'400'},b('old2','2026-02-22','2026-03-22',15,{advancePayment:advance(40000)}));
    const april=D.buildBookingEdit({total:'0'},b('april','2026-04-05','2026-04-08'));
    const auto=(id,start,end,root)=>D.buildBooking({id,guest:'Учебный '+id,checkIn:start,checkOut:end,pricingMode:'tariff',advancePayment:{status:'not_received'}},root);
    let original={bookings:[old1,old2,april],tariffsByYear:{'2028':{version:1,m01:8000}}};
    original.bookings.push(auto('475','2027-06-28','2027-07-03',original),auto('250','2027-07-31','2027-08-02',original),auto('220','2027-12-31','2028-01-03',original));
    assert.deepEqual(original.bookings.map(D.getBookingTotalCents),[40000,40000,0,47500,25000,22000]);
    let changed=D.reduceOperation(original,{type:'setTariffs',year:2027,expected:D.getYearTariffs(original,2027),record:{version:1,m06:9900,m07:13000,m08:15500,m12:6000}});
    changed=D.reduceOperation(changed,{type:'setTariffs',year:2028,expected:D.getYearTariffs(changed,2028),record:{version:1,m01:9000}});
    assert.equal(D.quoteStay('2027-12-31','2028-01-03',changed).totalCents,24000);
    assert.equal(D.quoteStay('2027-06-28','2027-07-03',changed).totalCents,55700);
    assert.deepEqual(changed.bookings,original.bookings);
    for(const yr of [2026,2027,2028])for(let month=0;month<=12;month++){
        const before=I.getReport(original,yr,month,'2027-06-01'),after=I.getReport(changed,yr,month,'2027-06-01');
        assert.deepEqual(after,before);assert.equal(I.csv(after),I.csv(before));
    }
    const r=I.getReport(changed,2026,0,'2027-06-01'),csv=I.csv(r);
    assert.deepEqual([r.stay.totalCents,r.receipts.totalCents,r.undated.totalCents,r.balances.totalCents],[80000,0,80000,0]);
    assert.equal(r.stay.rows.find(row=>row.id==='april').pastNights,3);assert.equal(r.stay.rows.find(row=>row.id==='april').totalCents,0);
    assert.match(csv,/"Согласовано всего".*?"800,00"/);assert.match(csv,/"Без даты · всего".*?"800,00"/);
    assert.equal(D.getPaymentSummary(old1).fullyPaid,true);assert.equal(D.getPaymentSummary(old2).fullyPaid,true);
    assert.throws(()=>D.quoteStay('2028-01-31','2028-02-02',changed),e=>e.code==='UNSUPPORTED_YEAR'&&e.year===2028&&e.month===2);
});
