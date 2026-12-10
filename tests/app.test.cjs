'use strict';

// The real app runs against an in-memory DOM and a retrying Firebase substitute.
// No SDK, browser, network, accounts or persisted calendar are used by these tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {webcrypto} = require('node:crypto');
const B = require('../backup.js');
const D = require('../data.js');
const appSource = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const incomeSource = fs.readFileSync(path.join(__dirname, '..', 'income.js'), 'utf8');
const backupSource = fs.readFileSync(path.join(__dirname, '..', 'backup.js'), 'utf8');
const dataSource = fs.readFileSync(path.join(__dirname, '..', 'data.js'), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));
const snapshot = value => ({ val: () => clone(value) });
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

function booking(id, start, end, extra = {}) {
    return { id, guest: 'SYNTHETIC', phone: '', notes: '', source: 'Прямая бронь', checkIn: start, checkOut: end, price: 60, ...extra };
}

function dom({ withoutRecoveryUI = false } = {}) {
    const elements = new Map();
    const documentListeners = new Map();
    const controls = ['bookingFields', 'confirmDeleteBtn', 'importDesktop', 'importMobile', 'depositEditor', 'paymentEditor'];
    const exports = ['exportDesktop', 'exportMobile'];
    const defaults = {
        depositStatus: 'unknown', modalDepositStatus: 'unknown',
        bookingFilter: 'all', bookingSourceFilter: 'all', bookingSort: 'arrival',
        cleaningStatus: 'unknown', inquirySource: 'unknown'
    };
    const get = id => {
        if (withoutRecoveryUI && ['loginSubmitBtn', 'resetPasswordBtn', 'loginRecoveryStatus'].includes(id)) return null;
        if (elements.has(id)) return elements.get(id);
        let classes = new Set(['actionError', 'deleteModalError', 'deleteModal', 'deleteModalChanged', 'dataModalStatus', 'deleteModalStatus', 'loginError', 'loginRecoveryStatus', 'appContainer', 'previewBanner'].includes(id) ? ['hidden'] : []);
        let html = '';
        const listeners = new Map();
        const element = {
            id, value: defaults[id] ?? '', textContent: '', min: '', max: '', disabled: false,
            style: {}, dataset: {}, children: [], tagName: 'DIV', resetCount: 0,
            classList: {
                add: (...names) => names.forEach(name => classes.add(name)),
                remove: (...names) => names.forEach(name => classes.delete(name)),
                contains: name => classes.has(name),
                toggle(name, force) {
                    const on = force === undefined ? !classes.has(name) : Boolean(force);
                    if (on) classes.add(name); else classes.delete(name);
                    return on;
                }
            },
            addEventListener: (name, listener) => listeners.set(name, listener),
            dispatch: (name, event = {}) => listeners.get(name)?.(event),
            querySelectorAll() { return []; },
            setAttribute(name, value) { this[name] = String(value); },
            getAttribute(name) { return this[name] ?? null; },
            checkValidity() {
                this.validityChecks = (this.validityChecks || 0) + 1;
                return id !== 'emailInput' || /^[^\s@]+@[^\s@]+$/.test(this.value.trim());
            },
            focus() { this.focused = true; }, select() { this.selected = true; }, scrollIntoView() {},
            appendChild(child) { this.children.push(child); },
            click() { this.clicked = true; }, remove() { this.removed = true; },
            reset() {
                this.resetCount++;
                const fields = id === 'advancePaymentForm' ? ['modalDepositStatus', 'modalDepositAmount', 'modalDepositDate']
                    : id === 'paymentForm' ? ['paymentAmount', 'paymentDate', 'paymentNote']
                    : ['guestName', 'guestPhone', 'guestNotes', 'checkIn', 'checkOut', 'price', 'depositStatus', 'depositAmount', 'depositDate',
                        'guestCount', 'arrivalTime', 'departureTime', 'cleaningStatus', 'inquirySource', 'agreedTotal'];
                fields.forEach(name => { get(name).value = defaults[name] ?? ''; });
            }
        };
        Object.defineProperty(element, 'className', { get: () => [...classes].join(' '), set: value => { classes = new Set(value.split(/\s+/).filter(Boolean)); } });
        Object.defineProperty(element, 'innerHTML', { get: () => html, set: value => { html = value; element.children = []; } });
        elements.set(id, element);
        return element;
    };
    let created = 0;
    const document = {
        body: { dataset: {}, appendChild() {} },
        getElementById: get,
        createElement: type => { const element = get(`created-${type}-${++created}`); element.tagName = type.toUpperCase(); return element; },
        querySelectorAll: selector => (selector === '[data-write]' ? controls : selector === '[data-export]' ? exports : []).map(get),
        addEventListener: (name, listener) => documentListeners.set(name, listener)
    };
    return { document, get, controls, exports, documentListeners };
}

class World {
    constructor(data = { bookings: [] }) {
        this.data = clone(data);
        this.clients = [];
        this.pending = [];
        this.heldAcknowledgments = [];
    }

    client(name, { load = true, online = true, signedIn = true, withoutRecoveryUI = false,
        locationHref = 'https://synthetic.example.invalid/calculator/?view=calendar#calendar', backupEnabled = false } = {}) {
        const ui = dom({ withoutRecoveryUI });
        const c = {
            name, ui, connected: false, cache: null, subscriptions: { data: [], connection: [] },
            paths: [], freshReads: [], readFailure: null, onFreshRead: null, transactions: [], intervals:new Map(), authCallback: null, blob: null, timers: [], windows: [], signOutCalls: 0, uuid: 0,
            signInCalls: [], passwordResetRequests: [], confirmCalls: [], confirmResult: true,
            navigationAttempts: [], navigations: [], navigationError: null
        };
        const kindForPath = pathName => pathName === '.info/connected' ? 'connection' : 'data';
        const refs = new Map();
        const ref = pathName => {
            c.paths.push(pathName);
            if (refs.has(pathName)) return refs.get(pathName);
            const kind = kindForPath(pathName);
            const result = {
                on: (event, callback, error) => { assert.equal(event, 'value'); c.subscriptions[kind].push({ callback, error }); },
                off: (event, callback) => { assert.equal(event, 'value'); c.subscriptions[kind] = c.subscriptions[kind].filter(item => item.callback !== callback); },
                get: async () => {
                    assert.equal(kind,'data');
                    const activeListeners = c.subscriptions.data.length;
                    c.freshReads.push(activeListeners);
                    if (c.onFreshRead) await c.onFreshRead();
                    if (c.readFailure) throw c.readFailure;
                    return snapshot(activeListeners ? c.cache : this.data);
                },
                set: () => { throw new Error('Whole-state set is forbidden'); },
                transaction: (update, completion, applyLocally) => {
                    assert.equal(applyLocally, false, 'No local success events before server confirmation');
                    assert.equal(completion, undefined);
                    let resolve, reject;
                    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
                    const op = { client: c, update, resolve, reject, retries: 1, initial: update(clone(c.cache)) };
                    c.transactions.push(op);
                    if (op.initial === undefined) resolve({ committed: false, snapshot: snapshot(c.cache) });
                    else this.pending.push(op);
                    return promise;
                }
            };
            refs.set(pathName, result);
            return result;
        };
        const auth = {
            onAuthStateChanged: callback => { c.authCallback = callback; },
            signInWithEmailAndPassword: async (email, password) => { c.signInCalls.push({ email, password }); return {}; },
            sendPasswordResetEmail: email => new Promise((resolve, reject) => {
                c.passwordResetRequests.push({ email, resolve, reject, settled: false });
            }),
            signOut: async () => { c.signOutCalls++; c.authenticate(null); }
        };
        c.resolvePasswordReset = (index = c.passwordResetRequests.length - 1) => {
            const request = c.passwordResetRequests[index];
            assert.ok(request && !request.settled, 'Expected an unsettled synthetic password reset');
            request.settled = true; request.resolve();
        };
        c.rejectPasswordReset = (code, index = c.passwordResetRequests.length - 1) => {
            const request = c.passwordResetRequests[index];
            assert.ok(request && !request.settled, 'Expected an unsettled synthetic password reset');
            request.settled = true; request.reject(Object.assign(new Error('SYNTHETIC_AUTH_ERROR'), { code }));
        };
        const windowListeners = new Map();
        class SyntheticURL extends URL {
            static createObjectURL(blob) { c.blob = blob; return 'blob:synthetic'; }
            static revokeObjectURL() {}
        }
        const context = {
            document: ui.document, innerWidth: 1280, Blob,
            URL: SyntheticURL,
            location: {
                href: locationHref,
                replace(value) {
                    c.navigationAttempts.push(String(value));
                    if (c.navigationError) throw c.navigationError;
                    c.navigations.push(String(value));
                }
            },
            crypto: { randomUUID: () => `synthetic-${name}-${++c.uuid}`, subtle:webcrypto.subtle },
            TextEncoder, TextDecoder,
            confirm: message => { c.confirmCalls.push(message); return c.confirmResult; },
            setTimeout: (callback, delay) => { c.timers.push(callback); return c.timers.length; },
            clearTimeout: () => {},
            setInterval: (callback, delay) => {const id=c.intervals.size+1;c.intervals.set(id,{callback,delay});return id;},
            clearInterval: id => c.intervals.delete(id),
            addEventListener: (event, callback) => windowListeners.set(event, callback),
            navigator: { clipboard: { writeText: async value => { if(c.clipboardDenied) throw new Error('synthetic denied'); (c.clipboardTexts??=[]).push(value); } } },
            open: (...args) => c.windows.push(args),
            firebase: { SDK_VERSION:'10.8.1', initializeApp: config => assert.equal(Object.keys(config).length, 0), auth: () => auth, database: () => ({ ref }) }
        };
        context.window = context;
        c.windowEvent = (name,event={}) => windowListeners.get(name)?.(event);
        c.runInterval = delay => [...c.intervals.values()].filter(i=>i.delay===delay).forEach(i=>i.callback());
        c.context = vm.createContext(context);
        c.run = code => vm.runInContext(code, c.context, { timeout: 1000 });
        c.get = ui.get;
        c.authenticate = user => c.authCallback(user);
        c.connect = connected => {
            c.connected = connected;
            c.subscriptions.connection.forEach(item => item.callback(snapshot(connected)));
        };
        c.receive = value => {
            c.cache = clone(value);
            c.subscriptions.data.forEach(item => item.callback(snapshot(value)));
        };
        c.failRead = () => c.subscriptions.data.forEach(item => item.error(Object.assign(new Error('synthetic denied'), { code: 'PERMISSION_DENIED' })));
        c.fill = (start, end, price = 60, guest = 'SYNTHETIC') => {
            c.get('checkIn').value = start; c.get('checkOut').value = end;
            c.get('pricingMode').value='manual'; c.get('price').value = String(price); c.get('guestName').value = guest;
        };
        c.submit = () => c.get('bookingForm').onsubmit({ preventDefault() {} });
        c.signIn = () => c.get('loginForm').onsubmit({ preventDefault() {} });
        c.resetPassword = () => c.get('resetPasswordBtn').onclick();
        c.refresh = () => c.context.refreshCalculator();
        c.remove = id => { c.context.openDeleteModal(id); return c.get('confirmDeleteBtn').onclick(); };
        c.setAdvance = (prefix, status, amount = '', receivedOn = '') => {
            const ids = prefix === 'modal'
                ? ['modalDepositStatus', 'modalDepositAmount', 'modalDepositDate']
                : ['depositStatus', 'depositAmount', 'depositDate'];
            [status, amount, receivedOn].forEach((value, index) => { c.get(ids[index]).value = value; });
            c.get(ids[0]).dispatch('change');
            c.get(ids[1]).dispatch('input');
            c.get(ids[2]).dispatch('input');
        };
        c.saveAdvance = () => c.get('advancePaymentForm').onsubmit({ preventDefault() {} });
        c.setPayment = (amount, receivedOn = '', note = '') => {
            c.get('paymentAmount').value = amount;
            c.get('paymentDate').value = receivedOn;
            c.get('paymentNote').value = note;
            ['paymentAmount', 'paymentDate', 'paymentNote'].forEach(id => c.get(id).dispatch('input'));
        };
        c.savePayment = () => c.get('paymentForm').onsubmit({ preventDefault() {} });
        c.edit = id => { c.context.openDeleteModal(id); c.context.editSelectedBooking(); };
        c.filter = (id, value) => { c.get(id).value = value; c.get(id).dispatch(id === 'bookingSearch' ? 'input' : 'change'); };
        c.listHTML = () => c.get('bookingList').innerHTML;
        c.currentAdvance = () => {
            const match = c.get('deleteModalInfo').innerHTML.match(/<div id="modalCurrentAdvance" class="([^"]*)">([^<]*)<\/div>/);
            assert.ok(match, 'The rendered booking card must contain its saved advance status');
            return { className: match[1], textContent: match[2] };
        };
        c.import = value => {
            const input = { value: 'selected', files: [{ size: 100, text: async () => JSON.stringify(value) }] };
            return c.context.uploadBackup(input);
        };
        c.export = async () => { c.context.downloadBackup(); return c.blob ? JSON.parse(await c.blob.text()) : null; };
        c.beforeUnload = () => {
            const event = { prevented: false, preventDefault() { this.prevented = true; } };
            windowListeners.get('beforeunload')?.(event);
            return event;
        };
        c.run(dataSource);
        c.run(incomeSource);
        c.run(backupSource);
        if (backupEnabled) {
            context.isSecureContext = true; context.showDirectoryPicker = async () => ({});
            context.indexedDB = {}; context.navigator.locks = {request:async (_,cb)=>cb()};
            context.ScaleaBackup = {...context.ScaleaBackup,createIDBStore:()=>({get:async()=>null,put:async()=>{}}),createCoordinator:options=>{
                c.backupOptions=options;
                return {refresh:async()=>true,tick:async()=>false,dispose:()=>{},busy:false};
            }};
        }
        c.run('const firebaseConfig = {};\n' + appSource);
        this.clients.push(c);
        if (signedIn) c.authenticate({ uid: `synthetic-user-${name}` });
        if (online) c.connect(true);
        if (load && signedIn) c.receive(this.data);
        return c;
    }

    commit(client, { holdAck = false } = {}) {
        const op = this.pending.find(item => item.client === client);
        assert.ok(op, `Expected a pending write for ${client.name}`);
        assert.equal(client.connected, true, 'A disconnected transaction waits for reconnection');
        this.pending.splice(this.pending.indexOf(op), 1);
        op.retries++;
        const next = op.update(clone(this.data));
        const result = { committed: next !== undefined, snapshot: snapshot(next === undefined ? this.data : next) };
        if (next !== undefined) {
            this.data = clone(next);
            this.clients.filter(item => item.connected).forEach(item => item.receive(this.data));
        }
        if (holdAck) this.heldAcknowledgments.push(() => op.resolve(result));
        else op.resolve(result);
        return op;
    }

    acknowledge() { assert.ok(this.heldAcknowledgments.length); this.heldAcknowledgments.shift()(); }

    reject(client) {
        const op = this.pending.find(item => item.client === client);
        assert.ok(op);
        this.pending.splice(this.pending.indexOf(op), 1);
        op.reject(Object.assign(new Error('SYNTHETIC_PERMISSION_DENIED'), { code: 'PERMISSION_DENIED' }));
    }
}

function refreshDraft(kind) {
    const old = booking('refresh-record', '2027-02-01', '2027-02-06', { advancePayment: { status: 'not_received' } });
    const w = new World({ bookings: [old] }), c = w.client('REFRESH');
    let fields;
    if (kind === 'new') {
        c.fill('2027-03-01', '2027-03-04', 60, 'KEEP NEW REFRESH DRAFT');
        c.get('guestNotes').value = 'KEEP NEW NOTE';
        fields = ['guestName', 'checkIn', 'checkOut', 'price', 'guestNotes'];
    } else if (kind === 'edit') {
        c.edit(old.id); c.get('guestNotes').value = 'KEEP EDIT REFRESH DRAFT';
        c.get('agreedTotal').value = '275'; c.get('agreedTotal').dispatch('input');
        fields = ['guestName', 'checkIn', 'checkOut', 'guestNotes', 'agreedTotal'];
    } else if (kind === 'advance') {
        c.context.openDeleteModal(old.id); c.setAdvance('modal', 'received', '50', '2027-01-30');
        fields = ['modalDepositStatus', 'modalDepositAmount', 'modalDepositDate'];
    } else {
        assert.equal(kind, 'payment');
        c.context.openDeleteModal(old.id); c.setPayment('35', '2027-01-30', 'KEEP PAYMENT REFRESH DRAFT');
        c.context.closeDeleteModal();
        fields = ['paymentAmount', 'paymentDate', 'paymentNote'];
    }
    return { w, c, values: Object.fromEntries(fields.map(id => [id, c.get(id).value])) };
}

test('refresh preserves the app URL and refreshes untouched forms without a confirmation or a write', async () => {
    const locationHref = 'https://synthetic.example.invalid/nested/calculator.html?mode=review&tag=a&tag=b&_refresh=old&_refresh=older#bookings';
    for (const view of ['initial', 'open-card', 'edit']) {
        const old = booking('refresh-record', '2027-02-01', '2027-02-06', {
            advancePayment: { status: 'received', amountCents: 5000, receivedOn: '2027-01-30' }
        });
        const w = new World({ bookings: [old] }), c = w.client('REFRESH', { locationHref });
        if (view === 'open-card') c.context.openDeleteModal(old.id);
        if (view === 'edit') c.edit(old.id);
        const earliest = Date.now(); await c.refresh(); const latest = Date.now();
        assert.equal(c.confirmCalls.length, 0, view);
        assert.equal(c.navigations.length, 1, view);
        const target = new URL(c.navigations[0]), original = new URL(locationHref);
        assert.equal(target.origin, original.origin); assert.equal(target.pathname, original.pathname); assert.equal(target.hash, original.hash);
        assert.equal(target.searchParams.get('mode'), 'review'); assert.deepEqual(target.searchParams.getAll('tag'), ['a', 'b']);
        assert.equal(target.searchParams.getAll('_refresh').length, 1);
        const refreshedAt = Number(target.searchParams.get('_refresh'));
        assert.ok(Number.isInteger(refreshedAt) && refreshedAt >= earliest && refreshedAt <= latest);
        assert.equal(c.get('refreshCalculatorBtn').disabled, true);
        assert.equal(c.get('bookingFields').disabled, true, 'Reloading must block edits until navigation completes');
        assert.match(c.get('refreshCalculatorBtn').textContent, /Обновляем/);
        await c.refresh();
        assert.equal(c.navigationAttempts.length, 1, 'A second click cannot start another navigation');
        assert.equal(c.transactions.length, 0); assert.equal(c.signOutCalls, 0);
        assert.deepEqual(w.data.bookings, [old]);
    }
});

test('canceling refresh preserves new, edited, advance and closed-card payment drafts', async () => {
    for (const kind of ['new', 'edit', 'advance', 'payment']) {
        const { w, c, values } = refreshDraft(kind), before = clone(w.data);
        c.confirmResult = false; await c.refresh();
        assert.equal(c.confirmCalls.length, 1, kind);
        assert.equal(c.navigationAttempts.length, 0, kind);
        for (const [id, value] of Object.entries(values)) assert.equal(c.get(id).value, value, `${kind}: ${id}`);
        assert.equal(c.get('refreshCalculatorBtn').disabled, false);
        assert.equal(c.transactions.length, 0); assert.equal(c.signOutCalls, 0); assert.deepEqual(w.data, before);
    }
});

test('canceling refresh preserves a tariff recalculation even when the visible price and total stay the same', async () => {
    const old = booking('same-total-recalculation', '2027-06-30', '2027-07-02', {
        price: 97.5, totalCents: 19500,
        nightlyRates: [{ date: '2027-06-30', cents: 9750 }, { date: '2027-07-01', cents: 9750 }]
    });
    const w = new World({ bookings: [old] }), c = w.client('REFRESH');
    c.edit(old.id);
    const fields = ['checkIn', 'checkOut', 'price', 'agreedTotal'];
    const before = Object.fromEntries(fields.map(id => [id, String(c.get(id).value)]));
    c.get('recalculateBooking').onclick();
    assert.deepEqual(Object.fromEntries(fields.map(id => [id, String(c.get(id).value)])), before);
    c.confirmResult = false; await c.refresh();
    assert.equal(c.confirmCalls.length, 1, 'Changing only the nightly tariff breakdown is still an unsaved edit');
    assert.equal(c.navigationAttempts.length, 0); assert.equal(c.transactions.length, 0);
    assert.deepEqual(w.data.bookings, [old]);
    const saved = c.submit(); w.commit(c); await saved;
    assert.deepEqual(w.data.bookings[0].nightlyRates, [
        { date: '2027-06-30', cents: 8500 }, { date: '2027-07-01', cents: 11000 }
    ], 'The canceled refresh keeps the quote available for a later intentional save');
    assert.equal(D.getBookingTotalCents(w.data.bookings[0]), 19500);
    assert.equal(c.navigationAttempts.length, 0);
});

test('confirmed refresh prompts once for each kind of draft and does not save or sign out', async () => {
    for (const kind of ['new', 'edit', 'advance', 'payment']) {
        const { w, c } = refreshDraft(kind), before = clone(w.data);
        await c.refresh();
        assert.equal(c.confirmCalls.length, 1, kind);
        assert.equal(c.navigations.length, 1, kind);
        assert.equal(c.transactions.length, 0); assert.equal(c.signOutCalls, 0); assert.deepEqual(w.data, before);
    }
});

test('refresh cannot interrupt a pending save even after its server snapshot arrives', async () => {
    const w = new World(), c = w.client('REFRESH');
    c.fill('2027-03-01', '2027-03-04', 60, 'PENDING REFRESH DRAFT');
    const pending = c.submit();
    assert.equal(c.get('refreshCalculatorBtn').disabled, true);
    await c.refresh();
    assert.equal(c.navigationAttempts.length, 0); assert.equal(c.confirmCalls.length, 0);
    assert.equal(c.get('guestName').value, 'PENDING REFRESH DRAFT');
    assert.equal(c.get('actionError').classList.contains('hidden'), false);
    w.commit(c, { holdAck: true }); await flush();
    await c.refresh();
    assert.equal(c.navigationAttempts.length, 0, 'A listener event is not the save acknowledgment');
    assert.equal(c.get('syncBanner').dataset.kind, 'saving');
    w.acknowledge(); await pending;
    assert.equal(c.get('refreshCalculatorBtn').disabled, false);
    await c.refresh();
    assert.equal(c.navigations.length, 1); assert.equal(c.confirmCalls.length, 0);
    assert.equal(c.transactions.length, 1); assert.equal(w.data.bookings.length, 1);
});

test('offline refresh retains the loaded calendar and draft until connectivity returns', async () => {
    const { w, c, values } = refreshDraft('new'), before = clone(w.data);
    c.connect(false); await c.refresh();
    assert.equal(c.navigationAttempts.length, 0); assert.equal(c.confirmCalls.length, 0);
    for (const [id, value] of Object.entries(values)) assert.equal(c.get(id).value, value, id);
    assert.equal(c.get('actionError').classList.contains('hidden'), false);
    assert.deepEqual((await c.export()).bookings, before.bookings);
    assert.equal(c.get('refreshCalculatorBtn').disabled, false);
    c.connect(true); c.confirmResult = false; await c.refresh();
    assert.equal(c.confirmCalls.length, 1); assert.equal(c.navigationAttempts.length, 0);
    assert.equal(c.transactions.length, 0); assert.deepEqual(w.data, before);
});

test('refresh remains available online before data loads or after a read failure', async () => {
    for (const failed of [false, true]) {
        const w = new World(), c = w.client('REFRESH', { load: false });
        if (failed) c.failRead();
        assert.equal(c.get('bookingFields').disabled, true);
        await c.refresh();
        assert.equal(c.navigations.length, 1, failed ? 'read failure' : 'initial loading');
        assert.equal(c.confirmCalls.length, 0); assert.equal(c.transactions.length, 0); assert.equal(c.signOutCalls, 0);
    }
});

test('a navigation failure retains the draft and makes refresh available for another explicit attempt', async () => {
    const { w, c, values } = refreshDraft('edit'), before = clone(w.data);
    c.navigationError = new Error('SYNTHETIC_NAVIGATION_ERROR');
    await c.refresh();
    assert.equal(c.confirmCalls.length, 1); assert.equal(c.navigationAttempts.length, 1); assert.equal(c.navigations.length, 0);
    assert.equal(c.get('refreshCalculatorBtn').disabled, false);
    assert.equal(c.get('bookingFields').disabled, false);
    assert.equal(c.get('actionError').classList.contains('hidden'), false);
    assert.ok(c.get('actionError').textContent.length > 0);
    assert.doesNotMatch(c.get('actionError').textContent, /SYNTHETIC_NAVIGATION_ERROR/);
    for (const [id, value] of Object.entries(values)) assert.equal(c.get(id).value, value, id);
    c.navigationError = null; await c.refresh();
    assert.equal(c.confirmCalls.length, 2); assert.equal(c.navigations.length, 1);
    assert.equal(c.transactions.length, 0); assert.equal(c.signOutCalls, 0); assert.deepEqual(w.data, before);
});

test('password recovery makes no requests on load, auth transitions or an ordinary sign-in', async () => {
    const w = new World(), c = w.client('AUTH', { signedIn: false });
    c.authenticate(null);
    assert.equal(c.passwordResetRequests.length, 0);
    c.get('emailInput').value = ' synthetic@example.invalid ';
    c.get('passwordInput').value = 'SYNTHETIC_PASSWORD';
    c.get('emailInput').dispatch('input'); c.get('passwordInput').dispatch('input');
    assert.equal(c.passwordResetRequests.length, 0, 'Editing credentials is not permission to send an email');
    await c.signIn();
    assert.deepEqual(c.signInCalls, [{ email: 'synthetic@example.invalid', password: 'SYNTHETIC_PASSWORD' }]);
    assert.equal(c.get('loginError').classList.contains('hidden'), true);
    assert.equal(c.passwordResetRequests.length, 0);
    c.authenticate({ uid: 'synthetic-authenticated-user' });
    assert.equal(c.passwordResetRequests.length, 0);
    assert.equal(c.transactions.length, 0);
    assert.deepEqual(w.data, { bookings: [] });
});

test('new auth code still signs in with cached markup that has no recovery controls', async () => {
    const w = new World(), c = w.client('LEGACY-AUTH', { signedIn: false, withoutRecoveryUI: true });
    for (const id of ['loginSubmitBtn', 'resetPasswordBtn', 'loginRecoveryStatus']) assert.equal(c.get(id), null);
    assert.equal(typeof c.authCallback, 'function', 'Missing optional controls must not abort auth initialization');
    c.authenticate(null);
    assert.equal(c.get('loginError').classList.contains('hidden'), true);
    assert.equal(typeof c.get('loginForm').onsubmit, 'function');
    c.get('emailInput').value = 'synthetic@example.invalid';
    c.get('passwordInput').value = 'SYNTHETIC_PASSWORD';
    const first = c.signIn(), duplicate = c.signIn();
    assert.equal(c.signInCalls.length, 1, 'The duplicate guard also works without the new button ID');
    await Promise.all([first, duplicate]);
    assert.deepEqual(c.signInCalls, [{ email: 'synthetic@example.invalid', password: 'SYNTHETIC_PASSWORD' }]);
    assert.equal(c.get('passwordInput').value, '');
    assert.equal(c.get('emailInput').disabled, false);
    assert.equal(c.get('passwordInput').disabled, false);
    assert.equal(c.get('loginError').classList.contains('hidden'), true);
    assert.equal(c.passwordResetRequests.length, 0);
    assert.equal(c.transactions.length, 0); assert.deepEqual(c.paths, []);
});

test('password recovery validates only the email and does not require a password', async () => {
    const w = new World(), c = w.client('AUTH', { signedIn: false });
    c.authenticate(null);
    for (const value of ['', '   ', 'not-an-email', 'bad@@example.invalid']) {
        c.get('emailInput').value = value;
        await c.resetPassword();
        assert.equal(c.passwordResetRequests.length, 0, value);
        assert.equal(c.get('loginError').classList.contains('hidden'), false);
        assert.equal(c.get('resetPasswordBtn').disabled, false);
    }
    c.get('emailInput').value = 'synthetic@example.invalid';
    c.get('passwordInput').value = '';
    const pending = c.resetPassword();
    assert.equal(c.passwordResetRequests.length, 1);
    assert.equal(c.passwordResetRequests[0].email, 'synthetic@example.invalid');
    assert.equal(c.get('passwordInput').validityChecks || 0, 0, 'Recovery must not validate the required sign-in password');
    c.resolvePasswordReset(); await pending;
    assert.equal(c.get('loginRecoveryStatus').classList.contains('hidden'), false);
    assert.equal(c.signInCalls.length, 0); assert.equal(c.transactions.length, 0);
    assert.deepEqual(c.paths, []);
});

test('an in-flight sign-in blocks duplicate sign-in and password reset until it finishes', async () => {
    const w = new World(), c = w.client('AUTH', { signedIn: false });
    c.authenticate(null);
    c.get('emailInput').value = 'synthetic@example.invalid';
    c.get('passwordInput').value = 'SYNTHETIC_PASSWORD';
    const first = c.signIn();
    for (const id of ['resetPasswordBtn', 'loginSubmitBtn', 'emailInput', 'passwordInput']) assert.equal(c.get(id).disabled, true, id);
    const duplicate = c.signIn(), recovery = c.resetPassword();
    assert.equal(c.signInCalls.length, 1);
    assert.equal(c.passwordResetRequests.length, 0);
    await Promise.all([first, duplicate, recovery]);
    for (const id of ['resetPasswordBtn', 'loginSubmitBtn', 'emailInput', 'passwordInput']) assert.equal(c.get(id).disabled, false, id);
    assert.equal(c.get('loginError').classList.contains('hidden'), true);
    assert.equal(c.get('passwordInput').value, '');
    assert.equal(c.transactions.length, 0); assert.deepEqual(c.paths, []);
});

test('a pending explicit reset prevents duplicate emails and simultaneous sign-in until completion', async () => {
    const w = new World(), c = w.client('AUTH', { signedIn: false });
    c.authenticate(null);
    c.get('emailInput').value = 'synthetic@example.invalid';
    c.get('passwordInput').value = 'KEEP_SYNTHETIC_PASSWORD';
    const pending = c.resetPassword();
    for (const id of ['resetPasswordBtn', 'loginSubmitBtn', 'emailInput', 'passwordInput']) assert.equal(c.get(id).disabled, true, id);
    assert.match(c.get('resetPasswordBtn').textContent, /Отправляем/);
    assert.equal(c.get('loginRecoveryStatus').classList.contains('hidden'), true, 'No success before the auth service responds');
    c.authenticate(null);
    for (const id of ['resetPasswordBtn', 'loginSubmitBtn', 'emailInput', 'passwordInput']) assert.equal(c.get(id).disabled, true, 'An auth callback must not unlock a pending request');
    const duplicate = c.resetPassword();
    assert.equal(c.passwordResetRequests.length, 1);
    await duplicate; await c.signIn();
    assert.equal(c.signInCalls.length, 0);
    assert.equal(c.get('emailInput').value, 'synthetic@example.invalid');
    assert.equal(c.get('passwordInput').value, 'KEEP_SYNTHETIC_PASSWORD');
    c.resolvePasswordReset(); await pending;
    for (const id of ['resetPasswordBtn', 'loginSubmitBtn', 'emailInput', 'passwordInput']) assert.equal(c.get(id).disabled, false, id);
    assert.equal(c.get('emailInput').value, 'synthetic@example.invalid');
    assert.equal(c.get('passwordInput').value, 'KEEP_SYNTHETIC_PASSWORD');
    assert.equal(c.get('loginRecoveryStatus').classList.contains('hidden'), false);
    assert.equal(c.transactions.length, 0); assert.deepEqual(c.paths, []);
});

test('password recovery gives the same generic confirmation for success, unknown and disabled accounts', async () => {
    let confirmation;
    for (const outcome of ['success', 'auth/user-not-found', 'auth/user-disabled']) {
        const w = new World(), c = w.client('AUTH', { signedIn: false });
        c.authenticate(null); c.get('emailInput').value = 'synthetic@example.invalid';
        const pending = c.resetPassword();
        if (outcome === 'success') c.resolvePasswordReset(); else c.rejectPasswordReset(outcome);
        await pending;
        const message = c.get('loginRecoveryStatus').textContent;
        assert.ok(message.length > 0);
        if (confirmation === undefined) confirmation = message;
        assert.equal(message, confirmation, outcome);
        assert.equal(c.get('loginRecoveryStatus').classList.contains('hidden'), false);
        assert.equal(c.get('loginError').classList.contains('hidden'), true);
        assert.equal(c.get('emailInput').value, 'synthetic@example.invalid');
        assert.equal(c.get('resetPasswordBtn').disabled, false);
        assert.equal(c.signInCalls.length, 0); assert.equal(c.transactions.length, 0);
        assert.deepEqual(c.paths, []);
    }
});

test('network and rate-limit reset failures preserve the email and allow an explicit successful retry', async () => {
    for (const code of ['auth/network-request-failed', 'auth/too-many-requests']) {
        const w = new World(), c = w.client('AUTH', { signedIn: false });
        c.authenticate(null); c.get('emailInput').value = 'synthetic@example.invalid';
        const first = c.resetPassword(); c.rejectPasswordReset(code); await first;
        assert.equal(c.get('loginRecoveryStatus').classList.contains('hidden'), true);
        assert.equal(c.get('loginError').classList.contains('hidden'), false);
        assert.ok(c.get('loginError').textContent.length > 0);
        assert.doesNotMatch(c.get('loginError').textContent, /auth\/|SYNTHETIC_AUTH_ERROR/);
        assert.equal(c.get('emailInput').value, 'synthetic@example.invalid');
        for (const id of ['resetPasswordBtn', 'loginSubmitBtn', 'emailInput', 'passwordInput']) assert.equal(c.get(id).disabled, false, id);
        assert.equal(c.passwordResetRequests.length, 1, 'An error must not automatically resend an email');
        const retry = c.resetPassword();
        assert.equal(c.passwordResetRequests.length, 2);
        assert.equal(c.passwordResetRequests[1].email, 'synthetic@example.invalid');
        c.resolvePasswordReset(); await retry;
        assert.equal(c.get('loginRecoveryStatus').classList.contains('hidden'), false);
        assert.equal(c.get('loginError').classList.contains('hidden'), true);
        assert.equal(c.get('emailInput').value, 'synthetic@example.invalid');
        assert.equal(c.transactions.length, 0); assert.deepEqual(c.paths, []);
    }
});

test('editing the email clears stale recovery messages without sending another request', async () => {
    const w = new World(), c = w.client('AUTH', { signedIn: false });
    c.authenticate(null); c.get('emailInput').value = 'synthetic@example.invalid';
    const first = c.resetPassword(); c.resolvePasswordReset(); await first;
    assert.equal(c.get('loginRecoveryStatus').classList.contains('hidden'), false);
    c.get('emailInput').value = 'other-synthetic@example.invalid'; c.get('emailInput').dispatch('input');
    assert.equal(c.get('loginRecoveryStatus').classList.contains('hidden'), true);
    assert.equal(c.passwordResetRequests.length, 1);
    const second = c.resetPassword(); c.rejectPasswordReset('auth/network-request-failed'); await second;
    assert.equal(c.get('loginError').classList.contains('hidden'), false);
    c.get('emailInput').value = 'third-synthetic@example.invalid'; c.get('emailInput').dispatch('input');
    assert.equal(c.get('loginError').classList.contains('hidden'), true);
    assert.equal(c.get('loginRecoveryStatus').classList.contains('hidden'), true);
    assert.equal(c.passwordResetRequests.length, 2);
    assert.equal(c.transactions.length, 0); assert.deepEqual(c.paths, []);
});

test('initial loading blocks writes even if the connection is ready', async () => {
    const w = new World(), c = w.client('A', { load: false });
    c.fill('2027-02-01', '2027-02-03');
    await c.submit();
    assert.equal(c.transactions.length, 0);
    assert.equal(c.get('bookingFields').disabled, true);
    assert.equal(c.get('syncBanner').dataset.kind, 'loading');
    assert.equal(await c.export(), null);
});

test('read error blocks all writes and never initializes defaults', async () => {
    const w = new World(), c = w.client('A', { load: false });
    c.failRead(); c.fill('2027-02-01', '2027-02-03'); await c.submit();
    assert.equal(c.transactions.length, 0);
    assert.equal(c.get('syncBanner').dataset.kind, 'error');
    assert.deepEqual(w.data, { bookings: [] });
});

test('offline editing is blocked while the last loaded copy remains exportable', async () => {
    const record = booking('old', '2026-01-01', '2026-01-03');
    const w = new World({ bookings: [record], custom: { retained: true } }), c = w.client('A');
    c.connect(false); c.fill('2027-02-01', '2027-02-03'); await c.submit();
    assert.equal(c.transactions.length, 0);
    assert.equal(c.get('syncBanner').dataset.kind, 'offline');
    const copy = await c.export();
    assert.deepEqual(copy.bookings, [record]); assert.equal(copy.custom.retained, true);
    assert.equal(copy._scaleaExport.connected, false);
});

test('two concurrent nonoverlapping app submissions survive transaction retries', async () => {
    const w = new World(), a = w.client('A'), b = w.client('B');
    a.fill('2027-02-01', '2027-02-03'); b.fill('2027-03-01', '2027-03-03');
    const pa = a.submit(), pb = b.submit();
    assert.equal(w.pending.length, 2); assert.equal(w.data.bookings.length, 0);
    w.commit(a); w.commit(b); await Promise.all([pa, pb]);
    assert.equal(w.data.bookings.length, 2);
    assert.equal((await a.export()).bookings.length, 2);
    assert.equal((await b.export()).bookings.length, 2);
    assert.equal(a.get('checkIn').value, ''); assert.equal(b.get('checkIn').value, '');
});

test('concurrent overlapping submissions reject the second without clearing its form', async () => {
    const w = new World(), a = w.client('A'), b = w.client('B');
    a.fill('2027-02-01', '2027-02-05'); b.fill('2027-02-03', '2027-02-06');
    const pa = a.submit(), pb = b.submit();
    w.commit(a); w.commit(b); await Promise.all([pa, pb]);
    assert.equal(w.data.bookings.length, 1);
    assert.equal(b.get('checkIn').value, '2027-02-03');
    assert.match(b.get('actionError').textContent, /даты уже заняты/);
});

test('a concurrent addition and deletion modify only their intended records', async () => {
    const old = booking('old', '2026-01-01', '2026-01-03', { price: 63.25, status: 'synthetic-confirmed' });
    const keep = booking('keep', '2026-02-01', '2026-02-03');
    const w = new World({ bookings: [old, keep], prices: [50], ownerMetadata: { unchanged: true } });
    const a = w.client('A'), b = w.client('B');
    a.fill('2027-03-01', '2027-03-03'); const pa = a.submit(), pb = b.remove('old');
    w.commit(a); w.commit(b); await Promise.all([pa, pb]);
    assert.equal(w.data.bookings.length, 2);
    assert.ok(w.data.bookings.find(item => item.id === 'keep'));
    assert.ok(w.data.bookings.find(item => item.id === 'synthetic-A-1'));
    assert.deepEqual(w.data.prices, [50]); assert.deepEqual(w.data.ownerMetadata, { unchanged: true });
    assert.equal(w.data.deletedBookingIds.old, true);
});

test('import concurrent with add merges new records and preserves existing prices', async () => {
    const w = new World({ bookings: [], prices: [50] }), a = w.client('A'), b = w.client('B');
    a.fill('2027-03-01', '2027-03-03');
    const pa = a.submit(), pb = b.import({ bookings: [booking('imported', '2027-04-01', '2027-04-03')], prices: [999] });
    await flush();
    assert.equal(w.pending.length, 2);
    w.commit(a); w.commit(b); await Promise.all([pa, pb]);
    assert.equal(w.data.bookings.length, 2); assert.deepEqual(w.data.prices, [50]);
});

test('an import conflicting with a concurrent add is rejected atomically', async () => {
    const w = new World(), a = w.client('A'), b = w.client('B');
    a.fill('2027-03-01', '2027-03-04');
    const pa = a.submit(), pb = b.import({ bookings: [booking('free', '2027-04-01', '2027-04-03'), booking('conflict', '2027-03-02', '2027-03-05')] });
    await flush(); w.commit(a); w.commit(b); await Promise.all([pa, pb]);
    assert.equal(w.data.bookings.length, 1);
    assert.ok(!w.data.bookings.find(item => item.id === 'free'));
    assert.match(b.get('actionError').textContent, /даты уже заняты/);
});

test('failed save preserves all form fields and displays an error', async () => {
    const w = new World(), c = w.client('A');
    c.fill('2027-02-01', '2027-02-03', 65.25, 'SYNTHETIC RETAIN');
    c.get('guestPhone').value = 'synthetic-phone'; c.get('guestNotes').value = 'synthetic notes';
    const resetCount = c.get('bookingForm').resetCount;
    const pending = c.submit();
    assert.equal(c.get('syncBanner').dataset.kind, 'saving');
    assert.doesNotMatch(c.get('cloudStatus').className, /emerald/);
    w.reject(c); await pending;
    assert.equal(c.get('bookingForm').resetCount, resetCount);
    assert.equal(c.get('guestName').value, 'SYNTHETIC RETAIN');
    assert.equal(c.get('guestPhone').value, 'synthetic-phone');
    assert.equal(c.get('guestNotes').value, 'synthetic notes');
    assert.equal(c.get('price').value, '65.25');
    assert.equal(c.get('actionError').classList.contains('hidden'), false);
    assert.match(c.get('actionError').textContent, /не разрешил/);
    assert.equal(c.get('syncBanner').dataset.kind, 'error');
    assert.match(c.get('cloudStatus').className, /bg-rose-500/);
    assert.doesNotMatch(c.get('cloudStatus').className, /emerald/);
    assert.equal(c.get('bookingFields').disabled, false, 'A rejected save may be retried without losing the draft');
    assert.equal(w.data.bookings.length, 0);
    const retry = c.submit();
    assert.equal(c.get('syncBanner').dataset.kind, 'saving');
    w.commit(c); await retry;
    assert.equal(w.data.bookings.length, 1);
    assert.equal(w.data.bookings[0].guest, 'SYNTHETIC RETAIN');
    assert.equal(c.get('syncBanner').dataset.kind, 'ready');
    assert.match(c.get('cloudStatus').className, /bg-emerald-400/);
    assert.equal(c.get('actionError').classList.contains('hidden'), true);
    assert.equal(c.get('checkIn').value, '');
});

test('server value events alone do not turn an unacknowledged save green', async () => {
    const w = new World(), c = w.client('A');
    c.fill('2027-02-01', '2027-02-03'); const pending = c.submit();
    w.commit(c, { holdAck: true }); await flush();
    assert.equal(c.get('syncBanner').dataset.kind, 'saving');
    assert.doesNotMatch(c.get('cloudStatus').className, /emerald/);
    assert.equal(c.get('checkIn').value, '2027-02-01');
    assert.equal(c.beforeUnload().prevented, true);
    w.acknowledge(); await pending;
    assert.equal(c.get('syncBanner').dataset.kind, 'ready');
    assert.match(c.get('cloudStatus').className, /emerald/);
    assert.equal(c.get('checkIn').value, '');
    assert.equal(c.beforeUnload().prevented, false);
});

test('loss of connectivity mid-save keeps the save pending and blocks logout', async () => {
    const w = new World(), c = w.client('A');
    c.fill('2027-02-01', '2027-02-03'); const pending = c.submit();
    c.connect(false); c.context.logout(); await flush();
    assert.equal(c.signOutCalls, 0);
    assert.equal(c.get('syncBanner').dataset.kind, 'saving');
    assert.match(c.get('syncBanner').textContent, /Связь прервалась/);
    assert.equal(c.get('checkIn').value, '2027-02-01');
    c.connect(true); w.commit(c); await pending;
    assert.equal(w.data.bookings.length, 1); assert.equal(c.get('checkIn').value, '');
});

test('late acknowledgments cannot overwrite a fresher listener snapshot', async () => {
    const w = new World(), a = w.client('A'), b = w.client('B');
    a.fill('2027-02-01', '2027-02-03'); const pa = a.submit();
    w.commit(a, { holdAck: true });
    b.fill('2027-03-01', '2027-03-03'); const pb = b.submit();
    w.commit(b); await pb;
    assert.equal((await b.export()).bookings.length, 2);
    w.acknowledge(); await pa;
    assert.equal((await a.export()).bookings.length, 2);
});

test('logout detaches listeners and a previous session callback cannot restore its data', async () => {
    const w = new World({ bookings: [booking('old', '2026-01-01', '2026-01-03')] }), c = w.client('A');
    const staleCallback = c.subscriptions.data[0].callback;
    c.context.logout(); await flush();
    assert.equal(c.signOutCalls, 1); assert.equal(c.subscriptions.data.length, 0);
    assert.equal(c.get('appContainer').classList.contains('hidden'), true);
    staleCallback(snapshot(w.data));
    assert.equal(await c.export(), null);
    c.authenticate({ uid: 'synthetic-other-user' }); c.connect(true);
    assert.equal(c.get('bookingFields').disabled, true);
    c.receive({ bookings: [] });
    assert.equal((await c.export()).bookings.length, 0);
});

test('an external auth transition during save cannot reset the next session draft', async () => {
    const w = new World(), c = w.client('A');
    c.fill('2027-02-01', '2027-02-03'); const pending = c.submit();
    c.authenticate({ uid: 'synthetic-new-session' }); c.connect(true); c.receive(w.data);
    c.fill('2027-05-01', '2027-05-03', 70, 'NEW SESSION DRAFT');
    w.commit(c); await pending;
    assert.equal(c.get('guestName').value, 'NEW SESSION DRAFT');
    assert.equal(c.get('checkIn').value, '2027-05-01');
});

test('date input listeners quote exact cross-month totals in the actual form', async () => {
    const w = new World(), c = w.client('A');
    c.get('checkIn').value = '2027-06-30'; c.get('checkOut').value = '2027-07-03';
    c.get('checkIn').dispatch('change');
    assert.equal(c.get('price').value, 101.67);
    assert.equal(c.get('liveTotal').textContent, '305 €');
    c.get('guestName').value='SYNTHETIC'; const pending = c.submit(); w.commit(c); await pending;
    assert.equal(w.data.bookings[0].totalCents, 30500);
    assert.equal(w.data.bookings[0].nightlyRates[0].cents, 8500);
    assert.equal(w.data.bookings[0].nightlyRates[1].cents, 11000);
});

test('manual price input invalidates the automatic quote', async () => {
    const w = new World(), c = w.client('A');
    c.get('checkIn').value = '2027-06-30'; c.get('checkOut').value = '2027-07-03'; c.get('checkIn').dispatch('change');
    c.get('price').value = '99.99'; c.get('price').dispatch('input');
    assert.equal(c.get('liveTotal').textContent, '299,97 €');
    c.get('guestName').value='SYNTHETIC'; const pending = c.submit(); w.commit(c); await pending;
    assert.equal(w.data.bookings[0].totalCents, 29997);
    assert.ok(w.data.bookings[0].nightlyRates.every(rate => rate.cents === 9999));
});

test('an unpriced year cannot accidentally reuse the 2027 table', () => {
    const w = new World(), c = w.client('A');
    c.get('checkIn').value = '2027-12-31'; c.get('checkOut').value = '2028-01-03'; c.get('checkIn').dispatch('change');
    assert.equal(c.get('price').value, '');
    assert.match(c.get('quoteHint').textContent, /Январь 2028/);
    assert.equal(c.get('liveTotal').textContent, '—');
});

test('old bookings open with an unknown advance payment without writing or inventing debt', async () => {
    const old = booking('old', '2026-01-01', '2026-01-05', { price: 63.25 });
    const w = new World({ bookings: [old] }), c = w.client('A');
    assert.equal(c.get('depositStatus').value, 'unknown');
    assert.equal(c.get('depositAmount').value, '');
    assert.equal(c.get('depositDate').value, '');
    c.context.openDeleteModal('old');
    assert.equal(c.get('modalDepositStatus').value, 'unknown');
    assert.equal(c.get('modalDepositAmount').value, '');
    assert.equal(c.get('modalDepositDate').value, '');
    assert.match(c.get('modalDepositSummary').textContent, /остаток пока неизвестен/i);
    assert.equal(c.transactions.length, 0);
    const saved = (await c.export()).bookings[0];
    assert.deepEqual(saved, old);
    assert.equal(D.getAdvancePayment(saved).remainingCents, null);
});

test('legacy monthly statistics agree with the preserved card total without rewriting the booking', async () => {
    for (const fixture of [
        { extra: {}, june: '101,67 €', july: '203,33 €', total: '305 €' },
        { extra: { totalCents: 10000 }, june: '33,34 €', july: '66,66 €', total: '100 €' }
    ]) {
        const old = booking('legacy', '2027-06-30', '2027-07-03', { price: 101.67, ...fixture.extra });
        const w = new World({ bookings: [old] }), c = w.client('A');
        c.get('checkIn').value = old.checkIn; c.get('checkOut').value = old.checkOut;
        c.get('checkIn').dispatch('change');
        assert.equal(c.get('displayMonth').textContent, 'Июнь');
        assert.equal(c.get('statIncome').textContent, fixture.june);
        assert.equal(c.get('statYearIncome').textContent, fixture.total);
        assert.equal(c.get('statDays').textContent, '1 ночей');
        c.context.openDeleteModal('legacy');
        assert.ok(c.get('deleteModalInfo').innerHTML.includes(`3 ночей · ${fixture.total}`));
        c.get('nextMonth').onclick();
        assert.equal(c.get('displayMonth').textContent, 'Июль');
        assert.equal(c.get('statIncome').textContent, fixture.july);
        assert.equal(c.get('statYearIncome').textContent, fixture.total);
        assert.equal(c.get('statDays').textContent, '2 ночей');
        assert.equal(c.transactions.length, 0, 'Reading and changing months must not migrate historical records');
        assert.deepEqual(w.data.bookings, [old]);
        assert.deepEqual((await c.export()).bookings, [old]);
        assert.equal(Object.hasOwn(w.data.bookings[0], 'nightlyRates'), false);
    }
});

test('a legacy stay crossing New Year allocates the preserved total to the correct month and year', async () => {
    const old = booking('legacy-year', '2026-12-31', '2027-01-03', { price: 101.67 });
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.get('checkIn').value = old.checkIn; c.get('checkOut').value = old.checkOut;
    c.get('checkIn').dispatch('change');
    assert.equal(c.get('displayYear').textContent, 2026);
    assert.equal(c.get('displayMonth').textContent, 'Декабрь');
    assert.equal(c.get('statIncome').textContent, '101,67 €');
    assert.equal(c.get('statYearIncome').textContent, '101,67 €');
    c.get('nextMonth').onclick();
    assert.equal(c.get('displayYear').textContent, 2027);
    assert.equal(c.get('displayMonth').textContent, 'Январь');
    assert.equal(c.get('statIncome').textContent, '203,33 €');
    assert.equal(c.get('statYearIncome').textContent, '203,33 €');
    c.context.openDeleteModal('legacy-year');
    assert.ok(c.get('deleteModalInfo').innerHTML.includes('3 ночей · 305 €'));
    assert.equal(c.transactions.length, 0);
    assert.deepEqual((await c.export()).bookings, [old]);
});

test('new received advance is included in the accommodation total and resets only after acknowledgment', async () => {
    const w = new World(), c = w.client('A');
    const receivedOn = D.todayStr();
    c.fill('2027-02-01', '2027-02-06', 60);
    c.setAdvance('new', 'received', '150', receivedOn);
    assert.match(c.get('depositSummary').textContent, /Остаток[^:]*: 150 €/);
    const pending = c.submit();
    assert.equal(c.get('depositStatus').value, 'received');
    assert.equal(c.get('depositAmount').value, '150');
    w.commit(c, { holdAck: true }); await flush();
    assert.equal(c.get('depositAmount').value, '150');
    w.acknowledge(); await pending;
    const saved = w.data.bookings[0];
    assert.equal(saved.totalCents, 30000);
    assert.deepEqual(saved.advancePayment, { status: 'received', amountCents: 15000, receivedOn });
    assert.equal(D.getAdvancePayment(saved).remainingCents, 15000);
    assert.equal(c.get('depositStatus').value, 'unknown');
    assert.equal(c.get('depositAmount').value, '');
    assert.equal(c.get('depositDate').value, '');
});

test('new unknown and not-received advance statuses stay distinct', async () => {
    const w = new World(), c = w.client('A');
    c.fill('2027-02-01', '2027-02-06', 60);
    const first = c.submit(); w.commit(c); await first;
    assert.equal(D.getAdvancePayment(w.data.bookings[0]).status, 'unknown');
    assert.equal(D.getAdvancePayment(w.data.bookings[0]).remainingCents, null);
    c.fill('2027-03-01', '2027-03-06', 60);
    c.setAdvance('new', 'not_received');
    const second = c.submit(); w.commit(c); await second;
    assert.equal(D.getAdvancePayment(w.data.bookings[1]).status, 'not_received');
    assert.equal(D.getAdvancePayment(w.data.bookings[1]).remainingCents, 30000);
});

test('received without a known amount does not invent a zero amount or remaining balance', async () => {
    const w = new World(), c = w.client('A');
    c.fill('2027-02-01', '2027-02-06', 60);
    c.setAdvance('new', 'received');
    const pending = c.submit(); w.commit(c); await pending;
    assert.deepEqual(w.data.bookings[0].advancePayment, { status: 'received' });
    const value = D.getAdvancePayment(w.data.bookings[0]);
    assert.equal(value.amountCents, null); assert.equal(value.remainingCents, null);
});

test('advance editor updates a historical booking without changing its agreed price or total', async () => {
    const old = booking('old', '2026-01-01', '2026-01-05', { price: 63.25, status: 'historical-confirmed', custom: { retained: true } });
    const w = new World({ bookings: [old], ownerMetadata: { preserved: true } }), c = w.client('A');
    c.context.openDeleteModal('old');
    c.setAdvance('modal', 'received', '100', D.todayStr());
    const pending = c.saveAdvance(); w.commit(c); await pending;
    const saved = w.data.bookings[0];
    const { advancePayment, ...otherFields } = saved;
    assert.deepEqual(otherFields, old);
    assert.equal(saved.price, 63.25);
    assert.equal(D.getBookingTotalCents(saved), 25300);
    assert.equal(D.getAdvancePayment(saved).remainingCents, 15300);
    assert.deepEqual(w.data.ownerMetadata, { preserved: true });
    assert.equal(c.get('modalDepositStatus').value, 'received');
    assert.equal(Number(c.get('modalDepositAmount').value), 100);
    assert.equal(c.get('modalDepositDate').value, D.todayStr());
    assert.match(c.get('modalDepositSummary').textContent, /Остаток[^:]*: 153 €/);
});

test('two stale advance edits conflict instead of silently overwriting the first phone', async () => {
    const old = booking('old', '2027-02-01', '2027-02-06');
    const w = new World({ bookings: [old] }), a = w.client('A'), b = w.client('B');
    a.context.openDeleteModal('old'); b.context.openDeleteModal('old');
    a.setAdvance('modal', 'received', '100'); b.setAdvance('modal', 'received', '150');
    const first = a.saveAdvance(), second = b.saveAdvance();
    w.commit(a); w.commit(b); await Promise.all([first, second]);
    assert.equal(w.data.bookings[0].advancePayment.amountCents, 10000);
    assert.equal(b.get('modalDepositAmount').value, '150');
    assert.equal(b.get('syncBanner').dataset.kind, 'error');
    assert.equal(b.get('deleteModalError').classList.contains('hidden'), false);
    assert.match(b.get('deleteModalError').textContent, /другом|измен|заново/);
});

test('an untouched open card refreshes its payment fields from the other phone', async () => {
    const old = booking('old', '2027-02-01', '2027-02-06');
    const w = new World({ bookings: [old] }), a = w.client('A'), b = w.client('B');
    a.context.openDeleteModal('old'); b.context.openDeleteModal('old');
    assert.equal(b.get('modalDepositStatus').value, 'unknown');
    a.setAdvance('modal', 'received', '100', D.todayStr());
    const first = a.saveAdvance(); w.commit(a); await first;
    assert.equal(b.get('modalDepositStatus').value, 'received');
    assert.equal(Number(b.get('modalDepositAmount').value), 100);
    assert.equal(b.get('modalDepositDate').value, D.todayStr());
    assert.match(b.get('modalDepositSummary').textContent, /Остаток[^:]*: 200 €/);
    assert.equal(b.get('deleteModalChanged').classList.contains('hidden'), true);
    assert.equal(b.transactions.length, 0, 'Refreshing an open card must remain read-only');
    // A subsequent edit must compare against the refreshed payment, not the old
    // unknown status that the card had when it first opened.
    b.setAdvance('modal', 'received', '150');
    const second = b.saveAdvance(); w.commit(b); await second;
    assert.equal(w.data.bookings[0].advancePayment.amountCents, 15000);
    assert.equal(b.get('syncBanner').dataset.kind, 'ready');
});

test('an edited open card keeps its draft, shows the new server payment and rejects a stale save', async () => {
    const old = booking('old', '2027-02-01', '2027-02-06');
    const w = new World({ bookings: [old] }), a = w.client('A'), b = w.client('B');
    a.context.openDeleteModal('old'); b.context.openDeleteModal('old');
    b.setAdvance('modal', 'received', '150', D.todayStr());
    a.setAdvance('modal', 'received', '100');
    const first = a.saveAdvance(); w.commit(a); await first;
    assert.equal(b.get('modalDepositStatus').value, 'received');
    assert.equal(b.get('modalDepositAmount').value, '150');
    assert.equal(b.get('modalDepositDate').value, D.todayStr());
    assert.match(b.get('modalDepositSummary').textContent, /Остаток[^:]*: 150 €/);
    assert.match(b.currentAdvance().textContent, /Залог получен · 100 €/);
    assert.equal(b.get('deleteModalChanged').classList.contains('hidden'), false);
    await b.saveAdvance();
    assert.equal(w.data.bookings[0].advancePayment.amountCents, 10000);
    assert.equal(b.get('modalDepositAmount').value, '150');
    assert.equal(b.get('syncBanner').dataset.kind, 'error');
    assert.equal(b.get('deleteModalError').classList.contains('hidden'), false);
    assert.match(b.get('deleteModalError').textContent, /другом|измен|заново/);
    assert.equal(w.pending.length, 0);
});

test('a dirty card follows a remote payment change back to its original unknown status', async () => {
    const old = booking('old', '2027-02-01', '2027-02-06', { advancePayment: { status: 'unknown' } });
    const w = new World({ bookings: [old] }), a = w.client('A'), b = w.client('B');
    a.context.openDeleteModal('old'); b.context.openDeleteModal('old');
    b.setAdvance('modal', 'received', '150', D.todayStr());
    a.setAdvance('modal', 'received', '100');
    const received = a.saveAdvance(); w.commit(a); await received;
    assert.match(b.currentAdvance().textContent, /Залог получен · 100 €/);
    assert.match(b.currentAdvance().className, /bg-emerald-50/);
    assert.equal(b.get('deleteModalChanged').classList.contains('hidden'), false);
    a.setAdvance('modal', 'unknown');
    const unknown = a.saveAdvance(); w.commit(a); await unknown;
    assert.equal(b.currentAdvance().textContent, 'Залог: не отмечено');
    assert.match(b.currentAdvance().className, /bg-slate-50/);
    assert.doesNotMatch(b.currentAdvance().className, /emerald/);
    assert.equal(b.get('deleteModalChanged').classList.contains('hidden'), true);
    assert.equal(b.get('modalDepositStatus').value, 'received');
    assert.equal(b.get('modalDepositAmount').value, '150');
    assert.equal(b.get('modalDepositDate').value, D.todayStr());
    assert.match(b.get('modalDepositSummary').textContent, /Остаток[^:]*: 150 €/);
    assert.equal(b.transactions.length, 0);
});

test('a rejected pending advance edit refreshes the saved badge from the latest listener without losing the draft', async () => {
    const old = booking('old', '2027-02-01', '2027-02-06', { advancePayment: { status: 'unknown' } });
    const w = new World({ bookings: [old] }), a = w.client('A'), b = w.client('B');
    a.context.openDeleteModal('old'); b.context.openDeleteModal('old');
    b.setAdvance('modal', 'received', '150', D.todayStr());
    const pendingB = b.saveAdvance();
    a.setAdvance('modal', 'received', '100');
    const pendingA = a.saveAdvance(); w.commit(a); await pendingA;
    assert.equal(b.get('syncBanner').dataset.kind, 'saving');
    assert.equal(b.get('modalDepositAmount').value, '150');
    w.reject(b); await pendingB;
    assert.equal(w.data.bookings[0].advancePayment.amountCents, 10000);
    assert.match(b.currentAdvance().textContent, /Залог получен · 100 €/);
    assert.match(b.currentAdvance().className, /bg-emerald-50/);
    assert.equal(b.get('deleteModalChanged').classList.contains('hidden'), false);
    assert.equal(b.get('modalDepositStatus').value, 'received');
    assert.equal(b.get('modalDepositAmount').value, '150');
    assert.equal(b.get('modalDepositDate').value, D.todayStr());
    assert.equal(b.get('syncBanner').dataset.kind, 'error');
    assert.equal(b.get('deleteModalError').classList.contains('hidden'), false);
});

test('deletion on the other phone closes an untouched card and reports the missing booking', async () => {
    const old = booking('old', '2027-02-01', '2027-02-06');
    const w = new World({ bookings: [old] }), a = w.client('A'), b = w.client('B');
    b.context.openDeleteModal('old');
    assert.equal(b.get('deleteModal').classList.contains('hidden'), false);
    const deletion = a.remove('old'); w.commit(a); await deletion;
    assert.equal(b.get('deleteModal').classList.contains('hidden'), true);
    assert.equal(b.get('actionError').classList.contains('hidden'), false);
    assert.match(b.get('actionError').textContent, /брони уже нет|удалили с другого телефона/i);
    assert.equal(w.data.bookings.length, 0);
    const writesBefore = b.transactions.length;
    await b.saveAdvance();
    assert.equal(b.transactions.length, writesBefore, 'A closed deleted record cannot be edited by a stale handler');
});

test('a rejected advance edit keeps the modal fields and permits a successful retry', async () => {
    const old = booking('old', '2027-02-01', '2027-02-06');
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.context.openDeleteModal('old'); c.setAdvance('modal', 'received', '150', D.todayStr());
    const pending = c.saveAdvance(); w.reject(c); await pending;
    assert.equal(c.get('modalDepositStatus').value, 'received');
    assert.equal(c.get('modalDepositAmount').value, '150');
    assert.equal(c.get('modalDepositDate').value, D.todayStr());
    assert.equal(c.get('depositEditor').disabled, false);
    assert.equal(c.get('syncBanner').dataset.kind, 'error');
    assert.equal(c.get('deleteModalError').classList.contains('hidden'), false);
    assert.deepEqual(w.data.bookings[0], old);
    const retry = c.saveAdvance(); w.commit(c); await retry;
    assert.equal(w.data.bookings[0].advancePayment.amountCents, 15000);
    assert.equal(c.get('syncBanner').dataset.kind, 'ready');
    assert.equal(c.get('deleteModalError').classList.contains('hidden'), true);
});

test('offline advance editor cannot submit a change', async () => {
    const old = booking('old', '2027-02-01', '2027-02-06');
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.context.openDeleteModal('old'); c.connect(false);
    assert.equal(c.get('depositEditor').disabled, true);
    c.setAdvance('modal', 'received', '100'); await c.saveAdvance();
    assert.equal(c.transactions.length, 0);
    assert.deepEqual(w.data.bookings[0], old);
});

test('imported historical advance is unknown and is not interpreted as unpaid accommodation', async () => {
    const old = booking('imported', '2026-01-01', '2026-01-05', { price: 63.25 });
    const w = new World(), c = w.client('A');
    const pending = c.import({ bookings: [old] }); await flush(); w.commit(c); await pending;
    const saved = (await c.export()).bookings[0];
    assert.deepEqual(saved, old);
    assert.equal(D.getAdvancePayment(saved).status, 'unknown');
    assert.equal(D.getAdvancePayment(saved).remainingCents, null);
    c.context.openDeleteModal('imported');
    assert.equal(c.get('modalDepositStatus').value, 'unknown');
    assert.equal(c.get('modalDepositAmount').value, '');
});

test('invalid advance amount is rejected by the form before a transaction is requested', async () => {
    const old = booking('old', '2027-02-01', '2027-02-06');
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.context.openDeleteModal('old'); c.setAdvance('modal', 'received', '301');
    await c.saveAdvance();
    assert.equal(c.transactions.length, 0);
    assert.equal(c.get('deleteModalError').classList.contains('hidden'), false);
    assert.equal(c.get('modalDepositAmount').value, '301');
    assert.deepEqual(w.data.bookings[0], old);
});

test('a booking continuing into the first day of a month keeps its name and a separate visible payment marker', () => {
    const continuing = booking('continuing', '2027-01-30', '2027-02-03', {
        guest: 'SYNTHETIC CONTINUING', advancePayment: { status: 'received', amountCents: 10000 }
    });
    const w = new World({ bookings: [continuing] }), c = w.client('A');
    c.get('checkIn').value = '2027-02-01'; c.get('checkOut').value = '2027-02-02';
    c.get('checkIn').dispatch('change');
    assert.equal(c.get('displayMonth').textContent, 'Февраль');
    const firstDay = c.get('calendarGrid').children.find(cell => />1<\/div>/.test(cell.innerHTML));
    assert.ok(firstDay, 'The first day of the displayed month must exist');
    const bar = firstDay.children.find(child => child.classList.contains('booking-visible-continuation'));
    assert.ok(bar, 'A stay which began in the previous month must have a labelled continuation');
    assert.match(bar.innerHTML, /SYNTHETIC CONTINUING/);
    assert.match(bar.innerHTML, /<span class="shrink-0 pl-1"[^>]*>✓<\/span><span class="truncate px-1">/);
    assert.match(bar.title, /Залог получен · 100 €/);
    assert.equal(c.transactions.length, 0);
});

test('booking list search, payment filters, sources and ordering are read-only', () => {
    const records = [
        booking('first', '2027-01-04', '2027-01-06', { guest: 'Zulu guest', inquirySource: 'website', advancePayment: { status: 'not_received' } }),
        booking('second', '2027-01-07', '2027-01-12', { guest: 'Alpha guest', inquirySource: 'social', advancePayment: { status: 'received', amountCents: 6000 } }),
        booking('third', '2027-01-13', '2027-01-16', { guest: 'Mike guest', inquirySource: 'referral', advancePayment: { status: 'received', amountCents: 18000 } }),
        booking('legacy', '2027-01-17', '2027-01-21', { guest: 'Unknown guest' })
    ];
    const w = new World({ bookings: records }), c = w.client('A');
    const contains = name => assert.match(c.listHTML(), new RegExp(name));
    const excludes = name => assert.doesNotMatch(c.listHTML(), new RegExp(name));
    const ordered = names => {
        const positions = names.map(name => c.listHTML().indexOf(name));
        positions.forEach(position => assert.ok(position >= 0));
        positions.slice(1).forEach((position, index) => assert.ok(position > positions[index], `${names.join(' → ')} must be ordered`));
    };
    ordered(['Zulu guest', 'Alpha guest', 'Mike guest', 'Unknown guest']);
    c.filter('bookingSearch', 'aLpHa'); contains('Alpha guest'); excludes('Zulu guest'); excludes('Mike guest');
    c.filter('bookingSearch', '');
    c.filter('bookingFilter', 'deposit'); contains('Zulu guest'); excludes('Alpha guest'); excludes('Unknown guest');
    c.filter('bookingFilter', 'balance'); contains('Zulu guest'); contains('Alpha guest'); excludes('Mike guest'); excludes('Unknown guest');
    c.filter('bookingFilter', 'paid'); contains('Mike guest'); excludes('Zulu guest'); excludes('Unknown guest');
    c.filter('bookingFilter', 'unknown'); contains('Unknown guest'); excludes('Zulu guest'); excludes('Alpha guest');
    c.filter('bookingFilter', 'all'); c.filter('bookingSourceFilter', 'website'); contains('Zulu guest'); excludes('Alpha guest');
    c.filter('bookingSourceFilter', 'unknown'); contains('Unknown guest'); excludes('Zulu guest');
    c.filter('bookingSourceFilter', 'all'); c.filter('bookingSort', 'balance'); ordered(['Alpha guest', 'Zulu guest']);
    c.filter('bookingSort', 'total'); ordered(['Alpha guest', 'Unknown guest', 'Mike guest', 'Zulu guest']);
    c.filter('bookingSort', 'guest'); ordered(['Alpha guest', 'Mike guest', 'Unknown guest', 'Zulu guest']);
    assert.equal(c.transactions.length, 0);
    assert.deepEqual(w.data.bookings, records);
});

test('upcoming filter separates future arrivals from past stays using calendar dates', () => {
    const today = D.todayStr();
    const records = [
        booking('past', D.addDays(today, -5), D.addDays(today, -3), { guest: 'PAST GUEST' }),
        booking('soon', D.addDays(today, 2), D.addDays(today, 4), { guest: 'SOON GUEST' }),
        booking('later', D.addDays(today, 8), D.addDays(today, 10), { guest: 'LATER GUEST' })
    ];
    const w = new World({ bookings: records }), c = w.client('A');
    c.filter('bookingFilter', 'upcoming');
    assert.doesNotMatch(c.listHTML(), /PAST GUEST/);
    assert.match(c.listHTML(), /SOON GUEST/); assert.match(c.listHTML(), /LATER GUEST/);
    assert.ok(c.listHTML().indexOf('SOON GUEST') < c.listHTML().indexOf('LATER GUEST'));
    assert.equal(c.transactions.length, 0);
});

test('editing dates preserves the agreed total until the explicit recalculation action', async () => {
    const old = booking('edit', '2027-02-01', '2027-02-06', { advancePayment: { status: 'not_received' }, custom: { retained: true } });
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.edit('edit');
    assert.equal(Number(c.get('agreedTotal').value), 300);
    c.get('checkOut').value = '2027-02-07'; c.get('checkOut').dispatch('change');
    c.get('guestName').value = 'EDITED GUEST'; c.get('guestNotes').value = 'EDITED NOTE';
    assert.equal(Number(c.get('agreedTotal').value), 300);
    const first = c.submit(); w.commit(c); await first;
    assert.equal(w.data.bookings.length, 1);
    assert.equal(w.data.bookings[0].checkOut, '2027-02-07');
    assert.equal(D.getBookingTotalCents(w.data.bookings[0]), 30000);
    assert.equal(w.data.bookings[0].guest, 'EDITED GUEST');
    assert.deepEqual(w.data.bookings[0].custom, { retained: true });
    c.edit('edit'); c.get('recalculateBooking').onclick();
    assert.equal(Number(c.get('agreedTotal').value), 360);
    const second = c.submit(); w.commit(c); await second;
    assert.equal(D.getBookingTotalCents(w.data.bookings[0]), 36000);
});

test('an existing legacy stay can become complimentary without changing its dates, metadata or absent payments', async () => {
    const old = booking('complimentary', '2027-06-30', '2027-07-03', {
        guest: 'COMPLIMENTARY SYNTHETIC', notes: 'KEEP SYNTHETIC NOTE', guestCount: 3,
        arrivalTime: '16:30', departureTime: '10:00', cleaningStatus: 'scheduled', inquirySource: 'referral',
        custom: { retained: true }
    });
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.get('checkIn').value = old.checkIn; c.get('checkOut').value = old.checkOut; c.get('checkIn').dispatch('change');
    c.edit(old.id); c.get('agreedTotal').value = '0'; c.get('agreedTotal').dispatch('input');
    assert.equal(c.get('liveTotal').textContent, '0 €');
    const pending = c.submit();
    assert.equal(w.pending.length, 1, 'Zero is a valid explicit correction to an existing agreement');
    w.commit(c, { holdAck: true }); await flush();
    assert.equal(c.get('agreedTotal').value, '0', 'Keep the entered correction until acknowledgment');
    assert.equal(c.get('syncBanner').dataset.kind, 'saving');
    w.acknowledge(); await pending;
    const saved = w.data.bookings[0], summary = D.getPaymentSummary(saved);
    assert.equal(D.getBookingTotalCents(saved), 0);
    for (const key of ['id', 'guest', 'phone', 'notes', 'source', 'checkIn', 'checkOut', 'guestCount', 'arrivalTime', 'departureTime', 'cleaningStatus', 'inquirySource', 'custom']) assert.deepEqual(saved[key], old[key], key);
    for (const key of ['advancePayment', 'paymentEntries', 'deletedPaymentIds']) assert.equal(Object.hasOwn(saved, key), false, key);
    assert.equal(summary.known, true); assert.equal(summary.receivedCents, 0); assert.equal(summary.remainingCents, 0);
    assert.equal(summary.recordedCents, 0); assert.equal(summary.fullyPaid, true); assert.deepEqual(summary.entries, []);
    for (const id of ['statIncome', 'statYearIncome', 'statReceived', 'statRemaining']) assert.equal(c.get(id).textContent, '0 €', id);
    assert.equal(c.get('statUnknown').textContent, '0 броней');
    assert.equal(c.get('statDays').textContent, '1 ночей', 'A complimentary night still occupies the apartment');
    assert.match(c.listHTML(), /COMPLIMENTARY SYNTHETIC/); assert.match(c.listHTML(), /Без оплаты/);
    assert.match(c.listHTML(), /Залог не требуется/);
    c.filter('bookingFilter', 'paid'); assert.doesNotMatch(c.listHTML(), /COMPLIMENTARY SYNTHETIC/, 'A free agreement is not a received payment');
    c.filter('bookingFilter', 'balance'); assert.doesNotMatch(c.listHTML(), /COMPLIMENTARY SYNTHETIC/);
    c.filter('bookingFilter', 'unknown'); assert.doesNotMatch(c.listHTML(), /COMPLIMENTARY SYNTHETIC/);
    c.context.openDeleteModal(old.id);
    assert.ok(c.get('deleteModalInfo').innerHTML.includes('3 ночей · 0 €'));
    assert.equal(c.currentAdvance().textContent, 'Залог не требуется');
    assert.match(c.get('paymentSummary').innerHTML, /Без оплаты/);
    assert.equal(c.get('paymentBaseHint').textContent, 'Бесплатное проживание: оплата и залог не требуются.');
    assert.equal(c.get('paymentEditor').disabled, true);
    assert.equal(c.get('paymentForm').classList.contains('hidden'), true);
    assert.equal(c.transactions.length, 1, 'Reading the corrected card and filters performs no additional write');
    assert.deepEqual((await c.export()).bookings, [saved]);
});

test('a complimentary stay can return to a positive agreed total without inventing payment information', async () => {
    const old = booking('return-positive', '2027-06-30', '2027-07-03', { guest: 'RETURN POSITIVE SYNTHETIC', custom: { retained: true } });
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.edit(old.id); c.get('agreedTotal').value = '0'; c.get('agreedTotal').dispatch('input');
    const complimentary = c.submit(); w.commit(c); await complimentary;
    c.edit(old.id); assert.equal(Number(c.get('agreedTotal').value), 0);
    c.get('agreedTotal').value = '150'; c.get('agreedTotal').dispatch('input');
    assert.equal(c.get('liveTotal').textContent, '150 €');
    const positive = c.submit(); w.commit(c); await positive;
    const saved = w.data.bookings[0], summary = D.getPaymentSummary(saved);
    assert.equal(D.getBookingTotalCents(saved), 15000);
    assert.equal(saved.checkIn, old.checkIn); assert.equal(saved.checkOut, old.checkOut); assert.deepEqual(saved.custom, old.custom);
    assert.equal(Object.hasOwn(saved, 'advancePayment'), false); assert.equal(Object.hasOwn(saved, 'paymentEntries'), false);
    assert.equal(summary.known, false); assert.equal(summary.remainingCents, null); assert.equal(summary.fullyPaid, false);
    c.filter('bookingFilter', 'unknown'); assert.match(c.listHTML(), /RETURN POSITIVE SYNTHETIC/);
    c.filter('bookingFilter', 'balance'); assert.doesNotMatch(c.listHTML(), /RETURN POSITIVE SYNTHETIC/);
    c.context.openDeleteModal(old.id);
    assert.equal(c.currentAdvance().textContent, 'Залог: не отмечено');
    assert.doesNotMatch(c.get('paymentSummary').innerHTML, /Без оплаты/);
    assert.equal(c.get('paymentEditor').disabled, true, 'The original unknown deposit needs clarification before taking a new payment');
});

test('a complimentary stay retains its old not-received metadata without a deposit warning or paid filter result', async () => {
    const old = booking('free-no-deposit', '2027-06-30', '2027-07-03', {
        guest: 'FREE WITHOUT DEPOSIT SYNTHETIC', advancePayment: { status: 'not_received' }
    });
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.get('checkIn').value = old.checkIn; c.get('checkOut').value = old.checkOut; c.get('checkIn').dispatch('change');
    c.edit(old.id); c.get('agreedTotal').value = '0'; c.get('agreedTotal').dispatch('input');
    const pending = c.submit(); w.commit(c); await pending;
    assert.deepEqual(w.data.bookings[0].advancePayment, old.advancePayment, 'The correction must not rewrite the original deposit status');
    c.filter('bookingFilter', 'all'); assert.match(c.listHTML(), /FREE WITHOUT DEPOSIT SYNTHETIC/);
    assert.match(c.listHTML(), /Залог не требуется/);
    for (const filter of ['deposit', 'paid', 'balance', 'unknown']) {
        c.filter('bookingFilter', filter);
        assert.doesNotMatch(c.listHTML(), /FREE WITHOUT DEPOSIT SYNTHETIC/, filter);
    }
    const bars = c.get('calendarGrid').children.flatMap(cell => cell.children);
    assert.ok(bars.length > 0, 'The saved free stay still appears on the calendar');
    for (const bar of bars) {
        assert.doesNotMatch(bar.innerHTML, /⏳/);
        assert.match(bar.title, /Залог не требуется/);
    }
    c.context.openDeleteModal(old.id);
    assert.equal(c.currentAdvance().textContent, 'Залог не требуется');
    assert.doesNotMatch(c.currentAdvance().className, /amber/);
    assert.equal(c.transactions.length, 1);
});

test('a complimentary correction cannot erase a received payment or create a new zero-priced nightly booking', async () => {
    const old = booking('received', '2027-06-30', '2027-07-03', { advancePayment: { status: 'received', amountCents: 10000 } });
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.edit(old.id); c.get('agreedTotal').value = '0'; c.get('guestNotes').value = 'KEEP FAILED CORRECTION';
    c.get('agreedTotal').dispatch('input'); await c.submit();
    assert.equal(c.transactions.length, 0); assert.deepEqual(w.data.bookings, [old]);
    assert.equal(c.get('agreedTotal').value, '0'); assert.equal(c.get('guestNotes').value, 'KEEP FAILED CORRECTION');
    assert.equal(c.get('actionError').classList.contains('hidden'), false);
    const freshWorld = new World(), fresh = freshWorld.client('NEW');
    fresh.fill('2027-06-30', '2027-07-03', 0, 'NEW ZERO SYNTHETIC'); await fresh.submit();
    assert.equal(fresh.transactions.length, 0); assert.deepEqual(freshWorld.data.bookings, []);
    assert.equal(fresh.get('guestName').value, 'NEW ZERO SYNTHETIC');
    assert.equal(fresh.get('actionError').classList.contains('hidden'), false);
});

test('a conflicting date edit is rejected without clearing the draft and can be cancelled', async () => {
    const old = booking('edit', '2027-02-01', '2027-02-03', { advancePayment: { status: 'not_received' } });
    const occupied = booking('occupied', '2027-02-05', '2027-02-07');
    const w = new World({ bookings: [old, occupied] }), c = w.client('A');
    c.edit('edit'); c.get('checkOut').value = '2027-02-06'; c.get('checkOut').dispatch('change');
    c.get('guestName').value = 'PRESERVED EDIT'; c.get('guestNotes').value = 'PRESERVED NOTE';
    await c.submit();
    assert.deepEqual(w.data.bookings, [old, occupied]);
    assert.equal(c.get('checkOut').value, '2027-02-06');
    assert.equal(c.get('guestName').value, 'PRESERVED EDIT');
    assert.equal(c.get('guestNotes').value, 'PRESERVED NOTE');
    assert.equal(c.get('actionError').classList.contains('hidden'), false);
    assert.match(c.get('actionError').textContent, /занят/);
    const attempts = c.transactions.length;
    c.context.cancelBookingEdit();
    assert.equal(c.get('guestName').value, ''); assert.equal(c.get('checkIn').value, '');
    assert.equal(c.transactions.length, attempts);
});

test('optional stay details survive creation, editing and export', async () => {
    const w = new World(), c = w.client('A');
    c.fill('2027-03-01', '2027-03-05', 60, 'DETAIL GUEST');
    const fields = { guestCount: '4', arrivalTime: '15:30', departureTime: '10:00', cleaningStatus: 'scheduled', inquirySource: 'social' };
    for (const [id, value] of Object.entries(fields)) c.get(id).value = value;
    const first = c.submit(); w.commit(c); await first;
    const record = w.data.bookings[0];
    assert.equal(record.guestCount, 4);
    for (const id of ['arrivalTime', 'departureTime', 'cleaningStatus', 'inquirySource']) assert.equal(record[id], fields[id]);
    c.edit(record.id);
    assert.equal(Number(c.get('guestCount').value), 4);
    for (const id of ['arrivalTime', 'departureTime', 'cleaningStatus', 'inquirySource']) assert.equal(c.get(id).value, fields[id]);
    c.get('cleaningStatus').value = 'ready';
    const second = c.submit(); w.commit(c); await second;
    const exported = (await c.export()).bookings[0];
    assert.equal(exported.cleaningStatus, 'ready'); assert.equal(exported.inquirySource, 'social');
    assert.equal(exported.guestCount, 4); assert.equal(exported.arrivalTime, '15:30'); assert.equal(exported.departureTime, '10:00');
});

test('a detail edit and a payment on two phones preserve both changes in either commit order', async () => {
    for (const order of ['edit-first', 'payment-first']) {
        const old = booking('edit', '2027-02-01', '2027-02-06', { advancePayment: { status: 'not_received' }, custom: { retained: true } });
        const w = new World({ bookings: [old] }), a = w.client('A'), b = w.client('B');
        a.edit('edit'); a.get('guestName').value = 'EDITED CONCURRENT'; a.get('guestNotes').value = 'DETAILS RETAINED';
        b.context.openDeleteModal('edit'); b.setPayment('100', D.todayStr(), 'SYNTHETIC PAYMENT');
        const edit = a.submit(), payment = b.savePayment();
        assert.equal(w.pending.length, 2);
        if (order === 'edit-first') { w.commit(a); w.commit(b); } else { w.commit(b); w.commit(a); }
        await Promise.all([edit, payment]);
        const saved = w.data.bookings[0], summary = D.getPaymentSummary(saved);
        assert.equal(saved.guest, 'EDITED CONCURRENT'); assert.equal(saved.notes, 'DETAILS RETAINED');
        assert.equal(D.getBookingTotalCents(saved), 30000);
        assert.equal(summary.receivedCents, 10000); assert.equal(summary.remainingCents, 20000);
        assert.equal(summary.entries.length, 1); assert.equal(summary.entries[0].note, 'SYNTHETIC PAYMENT');
        assert.deepEqual(saved.custom, { retained: true });
    }
});

test('an open edit can lower the total after another phone removes a payment without restoring it', async () => {
    const old = booking('edit', '2027-02-01', '2027-02-06', {
        advancePayment: { status: 'received', amountCents: 10000 },
        paymentEntries: { removed: { id: 'removed', amountCents: 10000, note: 'CORRECTION' } },
        custom: { retained: true }
    });
    const w = new World({ bookings: [old] }), a = w.client('A'), b = w.client('B');
    b.edit('edit'); b.get('guestName').value = 'PRESERVED EDIT DRAFT';
    a.context.openDeleteModal('edit');
    const removal = a.context.removeBookingPayment('removed'); w.commit(a); await removal;
    assert.equal(b.get('guestName').value, 'PRESERVED EDIT DRAFT');
    assert.equal(D.getPaymentSummary(w.data.bookings[0]).receivedCents, 10000);
    b.get('agreedTotal').value = '150'; b.get('agreedTotal').dispatch('input');
    assert.equal(b.get('liveTotal').textContent, D.formatMoney(15000));
    const edit = b.submit();
    assert.equal(w.pending.length, 1, 'The latest smaller received total permits the edit');
    w.commit(b); await edit;
    const saved = w.data.bookings[0], summary = D.getPaymentSummary(saved);
    assert.equal(saved.guest, 'PRESERVED EDIT DRAFT');
    assert.equal(D.getBookingTotalCents(saved), 15000);
    assert.deepEqual(saved.advancePayment, old.advancePayment);
    assert.deepEqual(saved.paymentEntries, {});
    assert.equal(saved.deletedPaymentIds.removed, true);
    assert.equal(summary.receivedCents, 10000); assert.equal(summary.remainingCents, 5000);
    assert.deepEqual(saved.custom, old.custom);
});

test('lowering the total respects a new payment before submission and during transaction retry', async () => {
    for (const order of ['payment-before-submit', 'payment-during-save']) {
        const old = booking('edit', '2027-02-01', '2027-02-06', { advancePayment: { status: 'received', amountCents: 10000 } });
        const w = new World({ bookings: [old] }), a = w.client('A'), b = w.client('B');
        b.edit('edit'); b.get('guestName').value = 'KEEP LOWER-TOTAL DRAFT';
        b.get('agreedTotal').value = '150'; b.get('agreedTotal').dispatch('input');
        a.context.openDeleteModal('edit'); a.setPayment('100', '', 'NEW PAYMENT');
        const payment = a.savePayment();
        let edit;
        if (order === 'payment-during-save') edit = b.submit();
        w.commit(a); await payment;
        if (order === 'payment-before-submit') {
            await b.submit();
            assert.equal(b.transactions.length, 0, 'A known excessive decrease is blocked before writing');
        } else {
            w.commit(b); await edit;
            assert.equal(b.transactions.length, 1, 'The transaction retry rechecks newer receipts');
        }
        assert.equal(D.getBookingTotalCents(w.data.bookings[0]), 30000);
        assert.equal(D.getPaymentSummary(w.data.bookings[0]).receivedCents, 20000);
        assert.equal(w.data.bookings[0].guest, old.guest);
        assert.equal(b.get('agreedTotal').value, '150');
        assert.equal(b.get('guestName').value, 'KEEP LOWER-TOTAL DRAFT');
        assert.equal(b.get('actionError').classList.contains('hidden'), false);
        assert.match(b.get('actionError').textContent, /оплаты.*превышать/i);
        b.get('agreedTotal').value = '250'; b.get('agreedTotal').dispatch('input');
        const retry = b.submit(); w.commit(b); await retry;
        const saved = w.data.bookings[0], summary = D.getPaymentSummary(saved);
        assert.equal(saved.guest, 'KEEP LOWER-TOTAL DRAFT');
        assert.equal(D.getBookingTotalCents(saved), 25000);
        assert.equal(summary.receivedCents, 20000); assert.equal(summary.remainingCents, 5000);
        assert.equal(summary.entries.length, 1); assert.equal(summary.entries[0].note, 'NEW PAYMENT');
    }
});

test('final payment is bounded by the balance, waits for ACK and marks the booking fully paid', async () => {
    const old = booking('payment', '2027-02-01', '2027-02-06', { guest: 'FINAL PAYMENT GUEST', advancePayment: { status: 'received', amountCents: 15000 } });
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.context.openDeleteModal('payment'); c.setPayment('151'); await c.savePayment();
    assert.equal(c.transactions.length, 0);
    assert.equal(c.get('paymentAmount').value, '151');
    assert.equal(c.get('deleteModalError').classList.contains('hidden'), false);
    c.setPayment('150', D.todayStr(), 'FINAL SYNTHETIC PAYMENT');
    const pending = c.savePayment(); w.commit(c, { holdAck: true }); await flush();
    assert.equal(c.get('paymentAmount').value, '150');
    assert.equal(c.get('paymentNote').value, 'FINAL SYNTHETIC PAYMENT');
    assert.equal(c.get('syncBanner').dataset.kind, 'saving');
    w.acknowledge(); await pending;
    const summary = D.getPaymentSummary(w.data.bookings[0]);
    assert.equal(summary.receivedCents, 30000); assert.equal(summary.remainingCents, 0); assert.equal(summary.fullyPaid, true);
    assert.equal(c.get('paymentAmount').value, ''); assert.equal(c.get('paymentNote').value, '');
    c.filter('bookingFilter', 'paid'); assert.match(c.listHTML(), /FINAL PAYMENT GUEST/);
});

test('a fully paid stay suppresses the missing-deposit warning without changing its payment history', async () => {
    const old = booking('fully-paid', '2027-06-30', '2027-07-04', {
        guest: 'SYNTHETIC FULLY PAID', price: 200, advancePayment: { status: 'not_received' },
        paymentEntries: { receipt: { id: 'receipt', amountCents: 80000, note: 'SYNTHETIC FULL RECEIPT' } },
        custom: { retained: true }
    });
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.get('checkIn').value = old.checkIn; c.get('checkOut').value = old.checkOut; c.get('checkIn').dispatch('change');
    c.context.openDeleteModal(old.id);
    assert.equal(D.getPaymentSummary(old).fullyPaid, true);
    assert.doesNotMatch(c.get('deleteModalInfo').innerHTML, /modalCurrentAdvance|Залог не получен/);
    assert.match(c.get('paymentSummary').innerHTML, /Оплачено полностью/);
    assert.match(c.get('paymentList').innerHTML, /800 €/);
    assert.match(c.get('paymentList').innerHTML, /SYNTHETIC FULL RECEIPT/);
    assert.match(c.listHTML(), /SYNTHETIC FULLY PAID/);
    assert.doesNotMatch(c.listHTML(), /Залог не получен/);
    assert.doesNotMatch(c.listHTML(), /<span class="ss-row">\s*<\/span>/, 'Omit the empty advance row as well as its text');
    const bars = c.get('calendarGrid').children.flatMap(cell => cell.children);
    assert.ok(bars.length > 0);
    for (const bar of bars) {
        assert.doesNotMatch(bar.innerHTML, /⏳/);
        assert.doesNotMatch(bar.title, /Залог не получен/);
    }
    c.filter('bookingFilter', 'deposit'); assert.doesNotMatch(c.listHTML(), /SYNTHETIC FULLY PAID/);
    c.filter('bookingFilter', 'paid'); assert.match(c.listHTML(), /SYNTHETIC FULLY PAID/);
    assert.equal(c.transactions.length, 0, 'Hiding a redundant warning must not rewrite the deposit or ledger');
    assert.deepEqual(w.data.bookings, [old]);
    assert.deepEqual((await c.export()).bookings, [old]);
});

test('a partially paid stay still shows its missing-deposit warning and remains in the deposit filter', async () => {
    const old = booking('partially-paid', '2027-06-30', '2027-07-04', {
        guest: 'SYNTHETIC PARTLY PAID', price: 200, advancePayment: { status: 'not_received' },
        paymentEntries: { receipt: { id: 'receipt', amountCents: 25000, note: 'SYNTHETIC PARTIAL RECEIPT' } }
    });
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.get('checkIn').value = old.checkIn; c.get('checkOut').value = old.checkOut; c.get('checkIn').dispatch('change');
    c.context.openDeleteModal(old.id);
    assert.equal(D.getPaymentSummary(old).remainingCents, 55000);
    assert.equal(c.currentAdvance().textContent, 'Залог не получен');
    assert.match(c.listHTML(), /Залог не получен/);
    const bars = c.get('calendarGrid').children.flatMap(cell => cell.children);
    assert.ok(bars.some(bar => /⏳/.test(bar.innerHTML)));
    c.filter('bookingFilter', 'deposit'); assert.match(c.listHTML(), /SYNTHETIC PARTLY PAID/);
    c.filter('bookingFilter', 'paid'); assert.doesNotMatch(c.listHTML(), /SYNTHETIC PARTLY PAID/);
    assert.equal(c.transactions.length, 0); assert.deepEqual((await c.export()).bookings, [old]);
});

test('removing a full payment on another phone restores the deposit warning in an open card', async () => {
    const old = booking('remove-full-payment', '2027-06-30', '2027-07-04', {
        guest: 'SYNTHETIC RESTORED WARNING', price: 200, advancePayment: { status: 'not_received' },
        paymentEntries: { receipt: { id: 'receipt', amountCents: 80000 } }, custom: { retained: true }
    });
    const w = new World({ bookings: [old] }), a = w.client('A'), b = w.client('B');
    b.get('checkIn').value = old.checkIn; b.get('checkOut').value = old.checkOut; b.get('checkIn').dispatch('change');
    a.context.openDeleteModal(old.id); b.context.openDeleteModal(old.id);
    assert.doesNotMatch(b.get('deleteModalInfo').innerHTML, /modalCurrentAdvance|Залог не получен/);
    const removal = a.context.removeBookingPayment('receipt'); w.commit(a); await removal;
    const saved = w.data.bookings[0];
    assert.deepEqual(saved.advancePayment, old.advancePayment);
    assert.deepEqual(saved.custom, old.custom);
    assert.equal(saved.deletedPaymentIds.receipt, true);
    assert.equal(Object.hasOwn(saved.paymentEntries, 'receipt'), false);
    assert.equal(D.getPaymentSummary(saved).remainingCents, 80000);
    assert.equal(b.currentAdvance().textContent, 'Залог не получен');
    b.filter('bookingFilter', 'deposit'); assert.match(b.listHTML(), /SYNTHETIC RESTORED WARNING/);
    const bars = b.get('calendarGrid').children.flatMap(cell => cell.children);
    assert.ok(bars.some(bar => /⏳/.test(bar.innerHTML)));
    assert.equal(b.transactions.length, 0, 'The second phone updates from the listener without an extra write');
});

test('a fully paid stay retains the visible history of a received deposit', async () => {
    const old = booking('received-and-paid', '2027-06-30', '2027-07-04', {
        guest: 'SYNTHETIC RECEIVED DEPOSIT', price: 200, advancePayment: { status: 'received', amountCents: 25000 },
        paymentEntries: { receipt: { id: 'receipt', amountCents: 55000, note: 'SYNTHETIC FINAL RECEIPT' } }
    });
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.context.openDeleteModal(old.id);
    assert.equal(D.getPaymentSummary(old).fullyPaid, true);
    assert.equal(c.currentAdvance().textContent, '✓ Залог получен · 250 €');
    assert.match(c.listHTML(), /✓ Залог получен · 250 €/);
    assert.match(c.get('paymentList').innerHTML, /250 €/); assert.match(c.get('paymentList').innerHTML, /550 €/);
    assert.match(c.get('paymentList').innerHTML, /SYNTHETIC FINAL RECEIPT/);
    assert.equal(c.transactions.length, 0); assert.deepEqual((await c.export()).bookings, [old]);
});

test('a rejected payment retains amount, date and note for a successful retry', async () => {
    const old = booking('payment', '2027-02-01', '2027-02-06', { advancePayment: { status: 'not_received' } });
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.context.openDeleteModal('payment'); c.setPayment('50', D.todayStr(), 'KEEP PAYMENT NOTE');
    const first = c.savePayment(); w.reject(c); await first;
    assert.equal(c.get('paymentAmount').value, '50');
    assert.equal(c.get('paymentDate').value, D.todayStr());
    assert.equal(c.get('paymentNote').value, 'KEEP PAYMENT NOTE');
    assert.equal(c.get('syncBanner').dataset.kind, 'error');
    assert.equal(c.get('paymentEditor').disabled, false);
    assert.deepEqual(w.data.bookings[0], old);
    const retry = c.savePayment(); w.commit(c); await retry;
    const summary = D.getPaymentSummary(w.data.bookings[0]);
    assert.equal(summary.entries.length, 1); assert.equal(summary.receivedCents, 5000);
    assert.equal(c.get('paymentAmount').value, ''); assert.equal(c.get('paymentDate').value, ''); assert.equal(c.get('paymentNote').value, '');
});

test('removing one ledger payment preserves the deposit and all other payments', async () => {
    const old = booking('payment', '2027-02-01', '2027-02-06', { advancePayment: { status: 'received', amountCents: 10000 } });
    let seed = { bookings: [old] };
    seed = D.reduceOperation(seed, { type: 'addPayment', id: old.id, payment: D.buildPayment({ id: 'first-payment', amount: '50', note: 'REMOVE THIS' }, seed.bookings[0]) });
    seed = D.reduceOperation(seed, { type: 'addPayment', id: old.id, payment: D.buildPayment({ id: 'second-payment', amount: '25', note: 'KEEP THIS' }, seed.bookings[0]) });
    const w = new World(seed), c = w.client('A');
    c.context.openDeleteModal('payment');
    const removal = c.context.removeBookingPayment('first-payment'); w.commit(c); await removal;
    const saved = w.data.bookings[0], summary = D.getPaymentSummary(saved);
    assert.deepEqual(saved.advancePayment, old.advancePayment);
    assert.equal(summary.entries.length, 1); assert.equal(summary.entries[0].id, 'second-payment'); assert.equal(summary.entries[0].note, 'KEEP THIS');
    assert.equal(saved.deletedPaymentIds['first-payment'], true);
    assert.equal(summary.receivedCents, 12500); assert.equal(summary.remainingCents, 17500);
    assert.equal(D.getBookingTotalCents(saved), 30000);
});

test('payment editor blocks offline writes and preserves a pending draft across reconnection', async () => {
    const old = booking('payment', '2027-02-01', '2027-02-06', { advancePayment: { status: 'not_received' } });
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.context.openDeleteModal('payment'); c.setPayment('70', '', 'OFFLINE DRAFT');
    c.connect(false); assert.equal(c.get('paymentEditor').disabled, true);
    await c.savePayment(); assert.equal(c.transactions.length, 0);
    c.connect(true); assert.equal(c.get('paymentEditor').disabled, false);
    const pending = c.savePayment(); c.connect(false); await flush();
    assert.equal(c.get('paymentAmount').value, '70'); assert.equal(c.get('paymentNote').value, 'OFFLINE DRAFT');
    assert.equal(c.get('syncBanner').dataset.kind, 'saving'); assert.equal(c.get('paymentEditor').disabled, true);
    c.connect(true); w.commit(c); await pending;
    assert.equal(D.getPaymentSummary(w.data.bookings[0]).receivedCents, 7000);
    assert.equal(c.get('paymentAmount').value, '');
});

test('unknown historical payment state is never treated as a debt or allowed to accept unexplained payments', async () => {
    const old = booking('unknown', '2026-01-01', '2026-01-05', { guest: 'UNKNOWN LEGACY GUEST', price: 63.25 });
    const w = new World({ bookings: [old] }), c = w.client('A');
    c.context.openDeleteModal('unknown');
    assert.equal(D.getPaymentSummary(old).known, false);
    assert.equal(D.getPaymentSummary(old).remainingCents, null);
    assert.equal(c.get('paymentEditor').disabled, true);
    c.setPayment('100'); await c.savePayment();
    assert.equal(c.transactions.length, 0); assert.deepEqual(w.data.bookings[0], old);
    c.filter('bookingFilter', 'balance'); assert.doesNotMatch(c.listHTML(), /UNKNOWN LEGACY GUEST/);
    c.filter('bookingFilter', 'unknown'); assert.match(c.listHTML(), /UNKNOWN LEGACY GUEST/);
});

test('integrated income uses the same read-only live data, period independently, CSV no transactions', async () => {
    const fixture=booking('demo-cross','2026-12-30','2027-01-03',{
        advancePayment:{status:'received',amountCents:10000,receivedOn:'2026-11-10'},
        paymentEntries:{p:{id:'p',amountCents:2000}}
    });
    const world=new World({bookings:[fixture]});
    const c=world.client('income');
    c.context.toggleMobileView('income');
    c.get('incomeYear').value='2027';c.get('incomeYear').dispatch('input');
    c.get('incomeMonth').value='1';c.get('incomeMonth').dispatch('change');
    assert.equal(c.get('incomeStayTotal').textContent,'120 €');
    assert.equal(c.get('incomeUndated').textContent,'20 €');
    assert.equal(c.get('incomeBalance').textContent,'120 €');
    assert.equal(c.get('incomeCash').textContent,'0 €');
    assert.equal(c.get('incomeReport').classList.contains('hidden'),false);
    c.get('incomeYear').value='2026';c.get('incomeYear').dispatch('input');
    c.get('incomeMonth').value='11';c.get('incomeMonth').dispatch('change');
    assert.equal(c.get('incomeStayTotal').textContent,'0 €');
    assert.equal(c.get('incomeCash').textContent,'100 €');
    c.get('incomeCsv').onclick();
    const csv=await c.blob.text();assert.match(csv,/Залог/);assert.match(csv,/2026-11-10/);
    assert.equal(c.transactions.length,0);assert.deepEqual(world.data.bookings,[fixture]);
    c.connect(false);
    assert.equal(c.get('incomeCsv').disabled,true);
    assert.match(c.get('incomeStatus').textContent,/Нет связи/);
    c.failRead();assert.equal(c.get('incomeReport').classList.contains('hidden'),true);
    c.connect(true);c.receive(world.data);assert.equal(c.get('incomeReport').classList.contains('hidden'),false);
    assert.equal(c.transactions.length,0);
});

test('candidate server snapshot detaches its sole cache listener, reads newer synthetic server data, restores live subscription and does not mutate server',async()=>{
    const world=new World({bookings:[booking('old','2027-01-01','2027-01-02')]});
    const c=world.client('backup',{backupEnabled:true});
    world.data={bookings:[booking('new','2027-01-03','2027-01-05')],extra:{synthetic:true}};
    const fresh=await c.backupOptions.readFresh();
    assert.deepEqual(clone(fresh.data),world.data);
    assert.deepEqual(c.freshReads,[0]);assert.equal(c.subscriptions.data.length,1);
    assert.equal(fresh.isCurrent(),true);assert.equal(c.transactions.length,0);
    assert.equal(c.get('editBookingBtn').disabled,true); c.receive(world.data);
    c.readFailure=Error('FAKE denied');
    await assert.rejects(c.backupOptions.readFresh(),/Кэш не сохранён/);
    assert.equal(c.subscriptions.data.length,1);
    assert.equal(c.get('editBookingBtn').disabled,true);c.receive(world.data);
    c.readFailure=null;c.onFreshRead=()=>{c.connect(false);};
    await assert.rejects(c.backupOptions.readFresh(),/Соединение изменилось/);
    assert.equal(c.subscriptions.data.length,1);assert.equal(fresh.isCurrent(),false);
    assert.equal(c.transactions.length,0);
});

test('R1 QA-01: open income refreshes on date timer/focus/visibility without backup and with backup; CSV uses same exact render',async()=>{
    for (const enabled of [false,true]) {
        const world=new World({bookings:[D.buildBookingEdit({total:'100.01'},booking('clock','2026-12-05','2026-12-08'))]});
        const c=world.client('date-'+enabled,{backupEnabled:enabled});
        c.run("globalThis.day=6; const OriginalDate=Date; globalThis.Date=class extends OriginalDate {constructor(...args){super(...(args.length?args:[2026,11,day,12]));}};");
        c.context.toggleMobileView('income');
        c.get('incomeYear').value='2026'; c.get('incomeYear').dispatch('input');
        c.get('incomeMonth').value='12'; c.get('incomeMonth').dispatch('change');
        assert.equal(c.get('incomePast').textContent,'33,34 €');
        assert.equal(c.get('incomeFuture').textContent,'66,67 €');
        c.run('day=7');c.runInterval(1000);
        assert.equal(c.get('incomePast').textContent,'66,68 €'); assert.equal(c.get('incomeFuture').textContent,'33,33 €');
        c.run('day=6');c.windowEvent('focus');
        assert.equal(c.get('incomePast').textContent,'33,34 €');
        c.run('day=7'); c.ui.document.visibilityState='visible'; c.ui.documentListeners.get('visibilitychange')();
        assert.equal(c.get('incomePast').textContent,'66,68 €');
        c.run('day=8'); c.get('incomeCsv').onclick(); // before next tick
        assert.equal(c.get('incomePast').textContent,'100,01 €');assert.equal(c.get('incomeFuture').textContent,'0 €');
        const csv=await c.blob.text();
        assert.match(csv,/"Прожитые ночи";"";"";"";"";"";"100,01"/);
        assert.match(csv,/"Предстоящие ночи";"";"";"";"";"";"0,00"/);
        assert.equal(c.get('incomeMonth').value,'12');assert.equal(c.transactions.length,0);
    }
});

test('R1 F1: actual imported old nightly ledger without total agrees in booking card, income, CSV and balance',async()=>{
    const record=booking('old-ledger','2027-05-01','2027-05-03',{price:62.43,nightlyRates:[{date:'2027-05-01',cents:5981},{date:'2027-05-02',cents:6504}],advancePayment:{status:'not_received'}});
    const averageOnly=booking('avg','2027-06-01','2027-06-03',{price:62.43,advancePayment:{status:'not_received'}});
    assert.equal(D.getBookingTotalCents(averageOnly),12500,'old average-only remains rounded');
    const w=new World(),c=w.client('amount');
    const importing=c.import({bookings:[record,averageOnly]});await flush();w.commit(c);await importing;
    assert.equal(w.data.bookings[0].totalCents,undefined); // no destructive normalization
    c.context.toggleMobileView('income');
    c.get('incomeYear').value='2027';c.get('incomeYear').dispatch('input');
    c.get('incomeMonth').value='5';c.get('incomeMonth').dispatch('change');
    assert.equal(c.get('incomeStayTotal').textContent,'124,85 €');assert.equal(c.get('incomeBalance').textContent,'124,85 €');
    c.get('incomeCsv').onclick();const csv=await c.blob.text();assert.equal((csv.match(/124,85/g)||[]).length>=3,true);
    c.context.openDeleteModal(record.id);
    assert.match(c.get('deleteModalInfo').innerHTML,/124,85/);assert.match(c.get('paymentSummary').innerHTML,/124,85/);
    c.context.editSelectedBooking();assert.equal(c.get('agreedTotal').value,'124.85');
});

test('R1 F4: fresh get does not enable edits before renewed valid listener; retired callbacks cannot enable writing',async()=>{
    const record=booking('sample','2027-01-01','2027-01-02'), w=new World({bookings:[record]});
    const c=w.client('renewed',{backupEnabled:true});
    const retired=c.subscriptions.data[0].callback;
    assert.equal(c.get('editBookingBtn').disabled,false);
    const result=await c.backupOptions.readFresh();
    assert.equal(result.isCurrent(),true);
    assert.equal(c.get('editBookingBtn').disabled,true);
    assert.match(c.get('syncBanner').textContent,/первое значение/);
    retired(snapshot({bookings:[record]}));
    assert.equal(c.get('editBookingBtn').disabled,true);
    c.fill('2027-02-01','2027-02-02');await c.submit();assert.equal(c.transactions.length,0);
    c.receive(w.data);
    assert.equal(c.get('editBookingBtn').disabled,false);
    c.fill('2027-02-01','2027-02-02');const p=c.submit();await flush();assert.equal(c.transactions.length,1);w.commit(c);await p;
    c.readFailure=Error('denied synthetic');
    await assert.rejects(c.backupOptions.readFresh(),/Кэш не сохранён/);
    assert.equal(c.get('editBookingBtn').disabled,true);
    c.failRead();assert.equal(c.get('editBookingBtn').disabled,true);
    c.readFailure=null;c.receive(w.data);assert.equal(c.get('editBookingBtn').disabled,false);
});

test('R1 F4: timeout and late read are drained before attaching; new session remains blocked until its own listener',async()=>{
    const w=new World({bookings:[booking('old','2027-01-01','2027-01-02')]});
    const c=w.client('late',{backupEnabled:true});
    const retired=c.subscriptions.data[0].callback;
    let release; c.onFreshRead=()=>new Promise(r=>{release=r;});
    const pending=c.backupOptions.readFresh();await flush();assert.ok(release);
    const timeout=c.timers.at(-1);timeout();
    await assert.rejects(pending,/вовремя/);
    assert.equal(c.subscriptions.data.length,0);assert.equal(c.get('editBookingBtn').disabled,true);
    // No attempt to write; assert that a changed synthetic session starts locked.
    c.authenticate({uid:'synthetic-new-session'});c.connect(true);
    retired(snapshot(w.data));assert.equal(c.subscriptions.data.length,0);assert.equal(c.get('editBookingBtn').disabled,true);
    release();await flush();
    // the tracked read can require a few extra microtasks after underlying completion
    for(let i=0;i<5&&!c.subscriptions.data.length;i++)await flush();
    assert.equal(c.subscriptions.data.length,1);
    assert.equal(c.get('editBookingBtn').disabled,true);
    c.receive({bookings:[]});assert.equal(c.get('editBookingBtn').disabled,false);
    assert.equal(c.transactions.length,0);
});

test('R1 manual import: pending synthetic file read invalidated when session changes, with no write or confirmation',async()=>{
    const w=new World(),c=w.client('import-session');
    const input=c.get('fileInputMobile');input.value='selected';
    let release;input.files=[{name:'synthetic.json',size:100,text:()=>new Promise(r=>{release=r;})}];
    const pending=c.context.uploadBackup(input);await flush();assert.ok(release);
    c.authenticate({uid:'different-synthetic-session'});c.connect(true);c.receive({bookings:[]});
    release(JSON.stringify({bookings:[]}));await pending;
    assert.equal(c.confirmCalls.length,0);assert.equal(c.transactions.length,0);assert.equal(input.value,'');
});

test('R1 manual import: cancelled/late proof-byte read cannot continue under a new synthetic session',async()=>{
    const w=new World(),c=w.client('proof-session');
    const at=new Date('2027-01-01T00:00:00Z');
    const text=JSON.stringify(B.makeExport({bookings:[]},at,'demo',true,true),null,2);
    const filename='synthetic.pending.json', actual=new File([text],filename);
    const digest=require('node:crypto').createHash('sha256').update(text).digest('hex');
    const marker=new File([JSON.stringify({format:'scaleastay-snapshot-proof-v1',filename,bytes:actual.size,sha256:digest})],'synthetic.verified');
    let release;
    const delayed={name:filename,size:actual.size,text:()=>actual.text(),arrayBuffer:()=>new Promise(r=>{release=r;})};
    const input=c.get('fileInputDesktop'); input.files=[delayed,marker]; input.value='selected';
    const pending=c.context.uploadBackup(input);
    for(let i=0;i<30&&!release;i++)await new Promise(r=>setTimeout(r,2));
    assert.ok(release);
    c.authenticate({uid:'new-synthetic-session'});c.connect(true);c.receive({bookings:[]});
    release(await actual.arrayBuffer());await pending;
    assert.equal(c.confirmCalls.length,0);assert.equal(c.transactions.length,0);assert.equal(input.value,'');
});

test('R1 QA-03: normal mobile/desktop input accepts valid JSON at limit−1 and exact, refuses limit+1 before confirmation',async t=>{
    const limit=B.MAX_IMPORT_BYTES;
    for(const [size,expected] of [[limit-1,true],[limit,true],[limit+1,false]]) {
        const w=new World(), c=w.client('size-'+size);
        const raw={bookings:[booking('sample','2027-09-01','2027-09-02')], padding:''};
        const at=new Date('2027-01-01T00:00:00Z');
        const serialize=()=>JSON.stringify(B.makeExport(raw,at,'demo',true,true),null,2);
        raw.padding='x'.repeat(size-Buffer.byteLength(serialize()));
        const text=serialize(), name='synthetic.pending.json';
        const file=new File([text],name), digest=require('node:crypto').createHash('sha256').update(text).digest('hex');
        assert.equal(file.size,size);
        const marker=new File([JSON.stringify({format:'scaleastay-snapshot-proof-v1',filename:name,bytes:size,sha256:digest})],'synthetic.verified');
        const input=c.get(size===limit?'fileInputDesktop':'fileInputMobile');input.files=[file,marker];input.value='selected';
        const pending=c.context.uploadBackup(input);
        if(expected){
            for(let i=0;i<300&&!w.pending.length;i++)await new Promise(r=>setTimeout(r,5));
            assert.equal(w.pending.length,1);w.commit(c);await pending;assert.equal(w.data.bookings.length,1);
        }else{await pending;assert.equal(c.transactions.length,0);assert.equal(c.confirmCalls.length,0);assert.match(c.get('actionError').textContent,/10 485 760/);}
        assert.equal(input.value,'');
        t.diagnostic('normal file input '+size+' bytes: '+(expected?'imported 1 booking':'rejected, 0 writes'));
    }
});

test('R1: ordinary single JSON download and normal input share the inclusive size limit',async t=>{
    for(const [size,expected] of [[B.MAX_IMPORT_BYTES,true],[B.MAX_IMPORT_BYTES+1,false]]) {
        const raw={bookings:[booking('single-file','2027-09-01','2027-09-02')],padding:''}, at=new Date('2027-01-01T00:00:00Z');
        const serialize=()=>JSON.stringify(B.makeExport(raw,at,'calendar',false,true),null,2);
        raw.padding='x'.repeat(size-Buffer.byteLength(serialize())); const text=serialize();
        const source=new World(raw).client('single-export-'+size);
        source.context.downloadBackup();
        if(expected){assert.equal(source.blob.size,size);assert.equal(JSON.parse(await source.blob.text()).bookings.length,1);}
        else{assert.equal(source.blob,null);assert.match(source.get('actionError').textContent,/10 485 760/);}
        const w=new World(),c=w.client('single-import-'+size), input=c.get('fileInputMobile');
        input.files=[new File([text],'ordinary-legacy.json')];
        const p=c.context.uploadBackup(input);
        if(expected){for(let i=0;i<300&&!w.pending.length;i++)await new Promise(r=>setTimeout(r,5));assert.equal(w.pending.length,1);w.commit(c);await p;}
        else{await p;assert.equal(c.transactions.length,0);assert.match(c.get('actionError').textContent,/10 485 760/);}
        assert.equal(w.data.bookings.length,expected?1:0);
        t.diagnostic('ordinary JSON '+size+': '+(expected?'download and import PASS':'both rejected'));
    }
});

// r4 acceptance on the real app code, VM DOM + isolated retrying transaction store.
function chooseDates(c,start,end,guest='SYNTHETIC R4') {
    c.context.startNewBooking();c.get('guestName').value=guest;
    c.get('checkIn').value=start;c.get('checkOut').value=end;c.get('checkIn').dispatch('change');
}
async function resolveChoice(w,c,choice) {
    c.get('conflictServer').checked=choice==='server'; c.get('conflictDraft').checked=choice==='draft';
    c.get(choice==='server'?'conflictServer':'conflictDraft').dispatch('change');
    assert.equal(c.get('confirmConflictBtn').disabled,false);
    const pending=c.get('confirmConflictBtn').onclick();w.commit(c);await pending;
}
test('R4-01/02 exact monthly guest quote, copy before/after, clipboard failure and report consistency',async()=>{
    const w=new World(),c=w.client('A');
    chooseDates(c,'2027-07-30','2027-08-03'); c.get('guestPhone').value='PRIVATE-SYNTHETIC';c.get('guestNotes').value='INTERNAL-SYNTHETIC';
    c.setAdvance('deposit','received','100','2027-06-01');
    assert.equal(c.get('liveTotal').textContent,'500 €');
    assert.match(c.get('draftBreakdown').innerHTML,/Июль 2027: 2 × 110 €.*220 €/);
    assert.match(c.get('draftBreakdown').innerHTML,/Август 2027: 2 × 140 €.*280 €/);
    assert.doesNotMatch(c.get('draftGuestText').value,/Получено:|Осталось оплатить:/);
    c.get('draftIncludePayments').checked=true;c.get('draftIncludePayments').dispatch('change');
    const text=c.get('draftGuestText').value;
    assert.match(text,/30\.07\.2027 – 03\.08\.2027 · 4 ночи/);assert.match(text,/Итого за квартиру: 500 €/);
    assert.match(text,/Получено: 100 €.*Осталось оплатить: 400 €/s);
    assert.doesNotMatch(text,/PRIVATE|INTERNAL|SYNTHETIC/);
    await c.get('copyDraftGuestBtn').onclick();assert.equal(c.clipboardTexts[0],text);assert.equal(c.transactions.length,0);
    c.clipboardDenied=true;await c.get('copyDraftGuestBtn').onclick();
    assert.match(c.get('draftCopyStatus').textContent,/вручную/);assert.equal(c.get('draftGuestText').selected,true);
    c.clipboardDenied=false;const p=c.submit();w.commit(c);await p;
    const saved=w.data.bookings[0]; assert.equal(D.getBookingTotalCents(saved),50000);
    const b=w.client('B');b.context.openDeleteModal(saved.id);
    assert.doesNotMatch(b.get('cardGuestText').value,/Получено:|Осталось оплатить:/);
    b.get('cardIncludePayments').checked=true;b.get('cardIncludePayments').dispatch('change');
    await b.get('copyCardGuestBtn').onclick();assert.equal(b.clipboardTexts[0],text);
    assert.match(b.get('deleteModalInfo').innerHTML,/Согласованная стоимость/);assert.equal(b.transactions.length,0);
    const I=require('../income.js');
    for(const [m,stay,cash,left] of [[6,0,10000,0],[7,22000,0,40000],[8,28000,0,40000],[0,50000,10000,40000]]) {
        const report=I.getReport(w.data,2027,m,'2027-06-01');
        assert.deepEqual([report.stay.totalCents,report.receipts.totalCents,report.balances.totalCents],[stay,cash,left]);
        const csv=I.csv(report);assert.ok(csv.includes('"Согласовано всего"'));assert.ok(csv.includes('"Получено по дате · всего"'));
    }
    console.log('R4-01/02: 220+280=500; receipt 100; remaining 400; clipboard exact; no writes on copy');
});
test('R4-02/03 unknown payment, manual cents, individual and explicit free stay',async()=>{
    const legacy=booking('old','2026-05-01','2026-05-03',{price:62.43,nightlyRates:[{date:'2026-05-01',cents:5981},{date:'2026-05-02',cents:6504}],advancePayment:{status:'not_received'}});
    const w=new World({bookings:[legacy]}),c=w.client('A');c.context.openDeleteModal('old');
    assert.match(c.get('cardGuestText').value,/59,81 €.*65,04 €.*124,85 €/s); assert.equal(c.transactions.length,0);
    chooseDates(c,'2027-07-30','2027-08-03');c.get('pricingMode').value='manual';c.get('pricingMode').dispatch('change');c.get('price').value='99,99';c.get('price').dispatch('input');
    assert.equal(c.get('liveTotal').textContent,'399,96 €');assert.match(c.get('draftPriceLabel').textContent,/Своя цена/);
    assert.doesNotMatch(c.get('draftGuestText').value,/Получено:|Осталось оплатить:/);
    c.get('draftIncludePayments').checked=true;c.get('draftIncludePayments').dispatch('change');
    c.setAdvance('deposit','received','','');assert.match(c.get('draftGuestText').value,/сумма неизвестна/);
    c.setAdvance('deposit','received','50','');assert.match(c.get('draftGuestText').value,/Дата получения не указана/);
    const save=c.submit();w.commit(c);await save;
    chooseDates(c,'2027-09-01','2027-09-02');c.get('pricingMode').value='free';c.get('pricingMode').dispatch('change');
    assert.equal(c.get('liveTotal').textContent,'0 €');assert.match(c.get('draftGuestText').value,/Бесплатное/);
    const free=c.submit();w.commit(c);await free;
    assert.equal(w.data.bookings[2].totalCents,0);assert.equal(w.data.bookings[1].totalCents,39996);
    assert.deepEqual(w.data.bookings[0],legacy);
});
test('R4-04/05 editor preserves draft, stores separate years and never reprices past agreements',async()=>{
    const w=new World(),c=w.client('A');chooseDates(c,'2027-12-31','2028-01-03');
    c.setAdvance('deposit','received','50','2027-12-01');
    assert.equal(c.get('liveTotal').textContent,'—');assert.match(c.get('quoteHint').textContent,/Январь 2028/);
    assert.equal(c.get('saveBookingBtn').disabled,true); c.get('missingTariffBtn').onclick();
    assert.equal(c.get('tariffYear').value,'2028');assert.equal(c.get('tariffMonth1').focused,true);
    assert.equal(c.get('tariffMonth2').value,''); c.get('tariffMonth1').value='80';
    let p=c.get('saveTariffsBtn').onclick();w.commit(c);await p;
    c.get('tariffBackBtn').onclick();assert.equal(c.get('checkIn').value,'2027-12-31');assert.equal(c.get('depositAmount').value,'50');
    assert.equal(c.get('liveTotal').textContent,'220 €');
    p=c.submit();w.commit(c);await p;const saved=clone(w.data.bookings[0]);
    c.context.closeDeleteModal();c.context.toggleMobileView('prices');
    c.get('tariffYear').value='2029';c.get('tariffYear').dispatch('change');c.get('tariffMonth1').value='91';
    p=c.get('saveTariffsBtn').onclick();w.commit(c);await p;
    c.get('tariffYear').value='2028';c.get('tariffYear').dispatch('change');c.get('tariffMonth1').value='90';
    p=c.get('saveTariffsBtn').onclick();w.commit(c);await p;
    assert.deepEqual(w.data.bookings[0],saved);assert.equal(D.quoteStay('2027-12-31','2028-01-03',w.data).totalCents,24000);
    assert.equal(D.quoteStay('2027-12-31','2028-01-01',w.data).totalCents,6000);
    const next=w.client('B');next.context.toggleMobileView('prices');next.get('tariffYear').value='2029';next.get('tariffYear').dispatch('change');
    assert.equal(next.get('tariffMonth1').value,'91.00');assert.equal(next.get('tariffMonth2').value,'');
    next.get('tariffMonth2').value='0';await next.get('saveTariffsBtn').onclick();assert.equal(next.transactions.length,0);
    assert.equal(next.get('tariffMonth2')['aria-invalid'],'true');assert.equal(next.get('tariffMonth2').focused,true);
    console.log('R4-04/05: 2028 80→90; new 240; saved 220; 2029 91; blank month preserved');
});
test('R4-05 simultaneous year edits conflict, different years merge, offline retains draft',async()=>{
    const w=new World(),a=w.client('A'),b=w.client('B');
    for(const c of [a,b]){c.context.toggleMobileView('prices');c.get('tariffYear').value='2028';c.get('tariffYear').dispatch('change');}
    a.get('tariffMonth1').value='80';b.get('tariffMonth1').value='90';
    const pa=a.get('saveTariffsBtn').onclick(),pb=b.get('saveTariffsBtn').onclick();
    w.commit(a);w.commit(b);await Promise.all([pa,pb]);assert.equal(D.getYearTariffs(w.data,2028)[0],8000);
    assert.equal(b.get('tariffMonth1').value,'90');assert.match(b.get('tariffStatus').textContent,/Не подтверждено/);
    b.connect(false);await b.get('saveTariffsBtn').onclick();assert.equal(b.get('tariffMonth1').value,'90');
    b.connect(true);b.get('cancelTariffsBtn').onclick();assert.equal(b.get('tariffMonth1').value,'80.00');
});
test('R4-08 date conflict displays both, explicit server/draft/cancel, offline and reopen',async()=>{
    for (const choice of ['server','draft','cancel']) {
        const old=booking('s','2027-02-01','2027-02-06',{advancePayment:{status:'received',amountCents:10000}});
        const w=new World({bookings:[old]}),a=w.client('A'),b=w.client('B');
        a.edit('s');b.edit('s');
        a.get('checkOut').value='2027-02-07';a.get('checkOut').dispatch('change');
        b.get('checkOut').value='2027-02-08';b.get('checkOut').dispatch('change');
        b.connect(false);await b.submit();assert.equal(b.transactions.length,0);
        const first=a.submit();w.commit(a);await first;b.connect(true);b.receive(w.data);
        const second=b.submit();if(w.pending.some(x=>x.client===b))w.commit(b);await second;
        assert.equal(w.data.bookings[0].checkOut,'2027-02-07');assert.equal(b.get('conflictModal').classList.contains('hidden'),false);
        assert.match(b.get('conflictServerText').textContent,/07\.02\.2027/);assert.match(b.get('conflictDraftText').textContent,/08\.02\.2027/);
        assert.equal(b.get('confirmConflictBtn').disabled,true);
        if(choice==='cancel') b.get('cancelConflictBtn').onclick();
        else await resolveChoice(w,b,choice);
        const expected=choice==='draft'?'2027-02-08':'2027-02-07';assert.equal(w.data.bookings[0].checkOut,expected);
        assert.equal(D.getBookingTotalCents(w.data.bookings[0]),30000);assert.equal(D.getPaymentSummary(w.data.bookings[0]).remainingCents,20000);
        const c=w.client('C');c.context.openDeleteModal('s');assert.match(c.get('cardGuestText').value,new RegExp(expected.split('-').reverse().join('\\.')));
    }
});
test('R4-09 concurrent advance choices and cancellation preserve exactly one amount',async()=>{
    for(const choice of ['server','draft','cancel']) {
        const old=booking('s','2027-02-01','2027-02-06',{advancePayment:{status:'not_received'}});
        const w=new World({bookings:[old]}),a=w.client('A'),b=w.client('B');
        a.context.openDeleteModal('s');b.context.openDeleteModal('s');
        a.setAdvance('modal','received','100','2027-01-20');b.setAdvance('modal','received','150','2027-01-21');
        const pa=a.saveAdvance(),pb=b.saveAdvance();w.commit(a);w.commit(b);await Promise.all([pa,pb]);
        assert.equal(w.data.bookings[0].advancePayment.amountCents,10000);
        assert.match(b.get('conflictServerText').textContent,/100 €/);assert.match(b.get('conflictDraftText').textContent,/150 €/);
        if(choice==='cancel') b.get('cancelConflictBtn').onclick();else await resolveChoice(w,b,choice);
        const pay=D.getPaymentSummary(w.data.bookings[0]);assert.equal(pay.receivedCents,choice==='draft'?15000:10000);
        assert.equal(pay.remainingCents,choice==='draft'?15000:20000);assert.equal(pay.entries.length,0);
    }
});

test('Owner 3.3: copying the previous year is editable local draft; cancel, offline, confirm and re-open',async()=>{
    const w=new World(),a=w.client('A'),b=w.client('B');
    a.context.toggleMobileView('prices');
    assert.equal(a.get('copyPreviousTariffsBtn').disabled,true);
    a.get('tariffYear').value='2028';a.get('tariffYear').dispatch('change');
    a.get('copyPreviousTariffsBtn').onclick();
    assert.equal(a.get('tariffMonth1').value,'60.00');
    assert.equal(a.get('tariffMonth8').value,'140.00');assert.equal(a.transactions.length,0);
    a.get('tariffMonth1').value='80';a.get('tariffMonth1').dispatch('input');
    a.connect(false);await a.get('saveTariffsBtn').onclick();a.connect(true);a.receive(w.data);
    assert.equal(a.get('tariffMonth1').value,'80');assert.equal(D.getYearTariffs(w.data,2028)[0],null);
    a.get('cancelTariffsBtn').onclick();assert.equal(a.get('tariffMonth1').value,'');
    a.get('copyPreviousTariffsBtn').onclick();a.get('tariffMonth1').value='90';a.get('tariffMonth2').value='';
    let save=a.get('saveTariffsBtn').onclick();w.commit(a);await save;
    assert.equal(D.getYearTariffs(w.data,2028)[0],9000);assert.equal(D.getYearTariffs(w.data,2028)[1],null);
    b.context.toggleMobileView('prices');b.get('tariffYear').value='2028';b.get('tariffYear').dispatch('change');
    assert.equal(b.get('tariffMonth1').value,'90.00');assert.equal(b.get('tariffMonth2').value,'');
    b.confirmResult=false;b.get('copyPreviousTariffsBtn').onclick();assert.equal(b.get('tariffMonth1').value,'90.00');
    b.confirmResult=true;b.get('tariffYear').value='2029';b.get('tariffYear').dispatch('change');b.get('copyPreviousTariffsBtn').onclick();
    assert.equal(b.get('tariffMonth1').value,'90.00');assert.equal(b.get('tariffMonth2').value,'');assert.equal(D.getYearTariffs(w.data,2029)[0],null);
    b.get('cancelTariffsBtn').onclick();b.get('tariffYear').value='2030';b.get('tariffYear').dispatch('change');b.get('copyPreviousTariffsBtn').onclick();
    assert.match(b.get('tariffStatus').textContent,/нет заданных ставок/);assert.equal(b.get('tariffMonth1').value,'');
});
test('Owner 3.4: guest payment checkbox changes only text, default off in form and card, resets on new card',async()=>{
    const w=new World(),c=w.client('A');chooseDates(c,'2027-07-30','2027-08-03');
    c.setAdvance('deposit','received','100','2027-06-01');
    const without=c.get('draftGuestText').value;
    assert.match(without,/500 €/);assert.doesNotMatch(without,/Получено:|залог:|Осталось оплатить:/i);
    c.get('draftIncludePayments').checked=true;c.get('draftIncludePayments').dispatch('change');
    assert.match(c.get('draftGuestText').value,/Получено: 100 €.*В том числе залог: 100 €.*Осталось оплатить: 400 €/s);
    c.get('draftIncludePayments').checked=false;c.get('draftIncludePayments').dispatch('change');
    assert.equal(c.get('draftGuestText').value,without);await c.get('copyDraftGuestBtn').onclick();assert.equal(c.clipboardTexts[0],without);
    assert.equal(c.transactions.length,0);const save=c.submit();w.commit(c);await save;
    const original=clone(w.data),id=w.data.bookings[0].id;
    assert.equal(c.get('cardGuestText').value,without);
    c.get('cardIncludePayments').checked=true;c.get('cardIncludePayments').dispatch('change');await c.get('copyCardGuestBtn').onclick();
    assert.match(c.clipboardTexts[1],/Осталось оплатить: 400 €/);c.get('cardIncludePayments').checked=false;c.get('cardIncludePayments').dispatch('change');
    assert.equal(c.get('cardGuestText').value,without);assert.deepEqual(w.data,original);
    c.get('cardIncludePayments').checked=true;c.context.closeDeleteModal();c.context.openDeleteModal(id);
    assert.equal(c.get('cardIncludePayments').checked,false);assert.equal(c.get('depositAmount').value,'');
});
test('Owner JSON: ordinary upload defaults to bookings only; explicit restore and repeated import recover rates; conflicting year aborts atomically',async()=>{
    const old=booking('legacy','2026-01-22','2026-02-22',{price:12.90,advancePayment:{status:'received',amountCents:40000}});
    const tables={'2028':{version:1,m01:9000},'2029':{version:1}};
    const source={bookings:[old],tariffsByYear:tables};
    const w=new World(),c=w.client('A');
    assert.equal(c.get('restoreTariffs').checked===true,false);
    let p=c.import(source);await flush();w.commit(c);await p;
    assert.deepEqual(w.data,{bookings:[old]});
    c.get('restoreTariffs').checked=true;p=c.import(source);await flush();w.commit(c);await p;
    assert.deepEqual(w.data,source);assert.equal(c.get('restoreTariffs').checked,false);
    const exported=await c.export();assert.deepEqual(exported.tariffsByYear,tables);
    c.get('restoreTariffs').checked=true;p=c.import(exported);await flush();w.commit(c);await p;assert.deepEqual(w.data,source);
    c.get('restoreTariffs').checked=true;
    p=c.import({bookings:[booking('new','2027-03-01','2027-03-03')],tariffsByYear:{'2028':{version:1,m01:8000}}});
    await flush();if(w.pending.some(x=>x.client===c)) w.commit(c);await p;assert.deepEqual(w.data,source);assert.match(c.get('actionError').textContent,/2028/);
    const empty=new World(),e=empty.client('B');e.get('restoreTariffs').checked=true;p=e.import(exported);await flush();empty.commit(e);await p;
    assert.deepEqual(empty.data,source);e.context.toggleMobileView('prices');e.get('tariffYear').value='2028';e.get('tariffYear').dispatch('change');
    assert.equal(e.get('tariffMonth1').value,'90.00');assert.equal(D.quoteStay('2027-12-31','2028-01-03',empty.data).totalCents,24000);
});
test('Owner sync: changed dates and one payment survive loss of connectivity and repeated delivery; draft and report match',async()=>{
    const I=require('../income.js');
    for(const paymentFirst of [true,false]){
        const w=new World({bookings:[booking('s','2027-02-01','2027-02-06',{advancePayment:{status:'not_received'}})]});
        const a=w.client('A'),b=w.client('B');a.edit('s');b.context.openDeleteModal('s');
        a.get('checkOut').value='2027-02-07';a.get('checkOut').dispatch('change');b.setPayment('100','2027-02-02','учебный платёж');
        a.connect(false);b.connect(false);await a.submit();await b.savePayment();assert.equal(w.pending.length,0);
        a.connect(true);b.connect(true);a.receive(w.data);b.receive(w.data);
        assert.equal(a.get('checkOut').value,'2027-02-07');assert.equal(b.get('paymentAmount').value,'100');
        const pa=a.submit(),pb=b.savePayment();b.connect(false);
        assert.equal(b.get('paymentAmount').value,'100');assert.equal(b.get('syncBanner').dataset.kind,'saving');
        b.connect(true);
        let paymentOp;
        if(paymentFirst){paymentOp=w.commit(b,{holdAck:true});w.commit(a);}
        else{w.commit(a);paymentOp=w.commit(b,{holdAck:true});}
        const confirmed=clone(w.data);
        assert.deepEqual(clone(paymentOp.update(clone(confirmed))),confirmed,'same delivery cannot add a second receipt');
        w.acknowledge();await Promise.all([pa,pb]);assert.equal(b.get('paymentAmount').value,'');
        const reopened=w.client('C');reopened.context.openDeleteModal('s');assert.match(reopened.get('deleteModalInfo').innerHTML,/2027-02-07/);
        const record=w.data.bookings[0],summary=D.getPaymentSummary(record),r=I.getReport(w.data,2027,2,'2027-02-20');
        assert.deepEqual([record.checkOut,summary.entries.length,summary.receivedCents,summary.remainingCents],['2027-02-07',1,10000,20000]);
        assert.deepEqual([r.stay.totalCents,r.receipts.totalCents,r.balances.totalCents],[30000,10000,20000]);
        assert.match(I.csv(r),/"Доплата";"s".*?"100,00"/);assert.equal(r.receipts.rows.length,1);
    }
});
