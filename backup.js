/* Local backup coordinator. No credentials, upload, server writes or remote scheduling. */
(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && module.exports) module.exports = factory(require('./data.js'));
    else root.ScaleaBackup = factory(root.ScaleaData);
}(typeof globalThis !== 'undefined' ? globalThis : this, function (D) {
    'use strict';
    const MODE = { mode: 'readwrite' };
    const RETRY_MS = 60000;
    // Same documented limit for automatic/ordinary downloads and UI import.
    const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
    const LIMIT_LABEL = '10 МиБ (10 485 760 байт включительно)';
    const PENDING = '.pending.json', PROOF = '.verified';
    const PROOF_FORMAT = 'scaleastay-snapshot-proof-v1';
    const defaultRecord = () => ({ handle: null, lastSuccess: null, lastError: null, lastAttempt: null, destinationNeedsCopy: false, pendingCompletion: null, lastWarning: null });
    const dayKey = date => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
    const error = (message, code) => Object.assign(new Error(message), { code });
    const errorText = e => {
        if (e?.code?.startsWith?.('backup/')) return e.message;
        if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') return 'Нет разрешения на запись. Возобновите доступ к папке.';
        if (e?.name === 'NotFoundError') return 'Папка или новый файл недоступны.';
        if (e?.name === 'QuotaExceededError') return 'Недостаточно места для копии.';
        return 'Не удалось прочитать, записать или проверить копию. Проверьте папку и связь.';
    };
    function makeExport(raw, date, source, fresh = false, connected = false) {
        return { ...D.exportData(raw), _scaleaExport: {
            version: 2, exportedAt: date.toISOString(), source, connected,
            verifiedSource: fresh ? (source === 'demo' ? 'demo-store-read' : 'separate-connected-read') : 'visible-view',
            directRates2027: D.DIRECT_RATES_2027
        } };
    }
    function verifySnapshot(text, expected) {
        if (text !== expected) throw error('Записанный файл не совпадает с исходным снимком.', 'backup/mismatch');
        const parsed = JSON.parse(text);
        if (parsed?._scaleaExport?.connected !== true || !['demo-store-read', 'separate-connected-read'].includes(parsed?._scaleaExport?.verifiedSource)) {
            throw error('Файл не подтверждён как свежий снимок.', 'backup/mismatch');
        }
        // Validate entire root (including deletion markers), then validate the old
        // merge-import path separately; never perform an import into any account.
        D.normalizeData(parsed); D.prepareImport(parsed);
        return parsed;
    }
    const bytes = text => new Blob([text]).size;
    function assertSize(size) {
        if (!Number.isSafeInteger(size) || size < 0 || size > MAX_IMPORT_BYTES) {
            throw error('Файл слишком большой для штатного восстановления. Допустимо до ' + LIMIT_LABEL + '. Копия не подтверждена.', 'backup/size');
        }
    }
    async function sha256(payload) {
        const digest = await globalThis.crypto.subtle.digest('SHA-256', typeof payload === 'string' ? new TextEncoder().encode(payload) : payload);
        return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    }
    async function exists(directory, name) {
        try { await directory.getFileHandle(name); return true; }
        catch (e) { if (e?.name !== 'NotFoundError') throw e; return false; }
    }
    async function uniqueNames(directory, source, now, uuid) {
        for (let n = 0; n < 8; n++) {
            const base = 'scaleastay_' + source + '_' + now.toISOString().replace(/[:.]/g, '-') + '_' + uuid();
            const filename = base + PENDING, proofFilename = base + PROOF;
            if (!await exists(directory, filename) && !await exists(directory, proofFilename) && !await exists(directory, base + '.json')) return { filename, proofFilename };
        }
        throw error('Не удалось выбрать новое имя файла без перезаписи.', 'backup/collision');
    }
    // A portable two-file protocol: native directories do not universally
    // support move/rename. Never create a plain final JSON before verification.
    // '.pending.json' must be accompanied by a matching, read-back-verified proof.
    async function createEmpty(directory, name, created) {
        if (await exists(directory, name)) throw error('Имя уже занято. Существующий файл не изменён.', 'backup/collision');
        let handle;
        try { handle = await directory.getFileHandle(name, { create: true }); }
        catch (e) {
            // An API may fail after allocating an entry. Without a returned
            // handle its identity is not ours to remove; name remains marked.
            let uncertain = true;
            try { uncertain = await exists(directory, name); } catch {}
            if (uncertain) throw error(errorText(e) + ' Возможно, остался неподтверждённый файл: ' + name + '. Не используйте его без корректного подтверждения.', 'backup/cleanup');
            throw e;
        }
        const entry = { name, handle };
        created.push(entry);
        if ((await handle.getFile()).size !== 0) {
            created.pop(); // cannot prove this was created by us; never remove or write it
            throw error('Имя уже занято. Существующий файл не изменён.', 'backup/collision');
        }
        return handle;
    }
    async function writeAndRead(handle, text, assertCurrent) {
        let writer;
        try {
            assertCurrent();
            writer = await handle.createWritable({ keepExistingData: false });
            assertCurrent(); await writer.write(text); assertCurrent();
            await writer.close(); writer = null;
            const file = await handle.getFile(), read = await file.text();
            if (file.size !== bytes(text) || read !== text) throw error('Записанный файл не совпадает с исходным снимком.', 'backup/mismatch');
            assertCurrent();
            return file;
        } catch (e) {
            if (writer) { try { await writer.abort(); } catch { /* clean up only this attempt separately */ } }
            throw e;
        }
    }
    async function cleanupAttempt(directory, created) {
        const remaining = [];
        for (const entry of [...created].reverse()) {
            try {
                if (!await exists(directory, entry.name)) continue;
                const current = await directory.getFileHandle(entry.name);
                if (typeof entry.handle.isSameEntry !== 'function' || !(await entry.handle.isSameEntry(current)) ||
                    typeof directory.removeEntry !== 'function') { remaining.push(entry.name); continue; }
                await directory.removeEntry(entry.name);
                if (await exists(directory, entry.name)) remaining.push(entry.name);
            } catch { remaining.push(entry.name); }
        }
        return remaining;
    }
    async function prepareRecoveryFiles(files, assertCurrent = () => {}, expected = null) {
        const selected = Array.from(files || []);
        assertCurrent();
        if (selected.length === 1 && !String(selected[0].name || '').endsWith(PENDING) && !String(selected[0].name || '').endsWith(PROOF)) {
            const file = selected[0];
            assertSize(file.size);
            const text = await file.text(); assertCurrent(); assertSize(bytes(text));
            return D.prepareImport(JSON.parse(text));
        }
        const snapshot = selected.find(f => String(f.name || '').endsWith(PENDING));
        const proof = selected.find(f => String(f.name || '').endsWith(PROOF));
        if (selected.length !== 2 || !snapshot || !proof || proof.name !== snapshot.name.slice(0, -PENDING.length) + PROOF) {
            throw error('Для автоматической копии выберите вместе файл .pending.json и соответствующий .verified. Без подтверждения импорт отменён.', 'backup/unverified');
        }
        assertSize(snapshot.size); assertSize(proof.size);
        const proofText = await proof.text(); assertCurrent();
        const meta = JSON.parse(proofText);
        if (!meta || meta.format !== PROOF_FORMAT || meta.filename !== snapshot.name || meta.bytes !== snapshot.size ||
            typeof meta.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(meta.sha256)) {
            throw error('Подтверждение копии некорректно. Импорт отменён.', 'backup/unverified');
        }
        if (expected && (snapshot.name !== expected.filename || proof.name !== expected.proofFilename ||
            meta.bytes !== expected.bytes || meta.sha256 !== expected.sha256)) {
            throw error('Файлы не совпадают с зафиксированным снимком этой попытки.', 'backup/mismatch');
        }
        const text = await snapshot.text(); assertCurrent(); assertSize(bytes(text));
        if (typeof snapshot.arrayBuffer !== 'function') throw error('Браузер не может проверить байты автоматической копии.', 'backup/unverified');
        const binary = await snapshot.arrayBuffer(); assertCurrent();
        const digest = await sha256(binary); assertCurrent();
        if (binary.byteLength !== snapshot.size || bytes(text) !== snapshot.size || digest !== meta.sha256) throw error('Снимок не совпадает с контрольной суммой подтверждения. Импорт отменён.', 'backup/mismatch');
        const parsed = verifySnapshot(text, text);
        return D.prepareImport(parsed);
    }
    const unknownOutcome = () => error('Исход предыдущей фиксации неизвестен: не удалось прочитать и проверить оба файла. Копии не удалены; повторите локальную проверку после восстановления доступа.', 'backup/unknown');
    const isInvalidPair = e => e instanceof SyntaxError || e instanceof D.DataError ||
        ['backup/unverified', 'backup/mismatch', 'backup/size'].includes(e?.code);
    // NotFoundError on a child can also mean that the entire selected
    // directory has disappeared (e.g. a temporarily disconnected volume).
    // A cached permission alone does not establish that the folder exists.
    async function confirmedMissing(directory, missingName, companionName) {
        if (typeof directory.keys === 'function') {
            // Read-only enumeration must finish successfully. A name seen in
            // the directory contradicts the failed lookup; keep the intent.
            for await (const name of directory.keys()) {
                if (name === missingName) return false;
            }
        } else {
            // Older/test handles without enumeration: confirm absence again,
            // then positively open the other file in this very directory.
            // If neither can be opened, absence cannot be established.
            try {
                await directory.getFileHandle(missingName);
                return false;
            } catch (e) { if (e?.name !== 'NotFoundError') throw e; }
            const companion = await directory.getFileHandle(companionName);
            await companion.getFile();
        }
        return (await directory.queryPermission({ mode: 'read' })) === 'granted';
    }
    async function verifyStoredPair(directory, details) {
        // No network or authentication dependency: only previously authorized
        // local files and the exact expected journal metadata. Read access is
        // sufficient, even if permission to write has subsequently been lost.
        try {
            if (await directory.queryPermission({ mode: 'read' }) !== 'granted') throw unknownOutcome();
            const named = (file, name) => ({ name, size: file.size, text: () => file.text(), arrayBuffer: () => file.arrayBuffer() });
            const lookup = async (name, companion) => {
                try { return await directory.getFileHandle(name); }
                catch (e) {
                    if (e?.name !== 'NotFoundError') throw e;
                    if (await confirmedMissing(directory, name, companion)) {
                        throw error('В доступной исходной папке отсутствует один из файлов пары. Копия в этой папке не подтверждена.', 'backup/mismatch');
                    }
                    throw unknownOutcome();
                }
            };
            const payload = await lookup(details.filename, details.proofFilename);
            const receipt = await lookup(details.proofFilename, details.filename);
            // A disappearance / inaccessible File between handle lookup and
            // read is an IO uncertainty, not proof of invalid content.
            const restored = await payload.getFile(), checked = await receipt.getFile();
            const prepared = await prepareRecoveryFiles([named(restored, details.filename), named(checked, details.proofFilename)], () => {}, details);
            if (prepared.bookings.length !== details.bookingCount) throw error('Число броней снимка не совпадает с журналом.', 'backup/mismatch');
            return prepared;
        } catch (e) {
            if (isInvalidPair(e)) {
                if (e instanceof SyntaxError || e instanceof D.DataError) throw error('Оба файла доступны, но JSON или данные не прошли проверку. Копия не подтверждена.', 'backup/mismatch');
                throw e;
            }
            throw unknownOutcome();
        }
    }
    async function saveSnapshot(directory, source, raw, now, uuid, isCurrent, rememberIntent = async () => {}) {
        const assertCurrent = () => { if (!isCurrent()) throw error('Связь или сеанс изменились до фиксации; копирование не подтверждено.', 'backup/stale'); };
        assertCurrent();
        const text = JSON.stringify(makeExport(raw, now, source, true, true), null, 2);
        const size = bytes(text);
        assertSize(size);
        verifySnapshot(text, text);
        const digest = await sha256(text); assertCurrent();
        if (await directory.queryPermission(MODE) !== 'granted') throw error('Доступ к папке утрачен. Возобновите разрешение.', 'backup/permission');
        assertCurrent();
        const { filename, proofFilename } = await uniqueNames(directory, source, now, uuid);
        const details = { filename, proofFilename, sha256: digest, bytes: size, at: now.toISOString(), day: dayKey(now), bookingCount: raw.bookings.length, folder: directory.name };
        const created = [];
        let writer, publicationStarted = false, publicationError = null;
        try {
            assertCurrent();
            const handle = await createEmpty(directory, filename, created);
            const payload = await writeAndRead(handle, text, assertCurrent);
            // Check the exact bytes BEFORE publishing any valid receipt.
            if (await sha256(await payload.arrayBuffer()) !== digest) throw error('Записанный файл не совпадает с исходным снимком.', 'backup/mismatch');
            assertCurrent();
            const proofText = JSON.stringify({ format: PROOF_FORMAT, filename, bytes: size, sha256: digest }, null, 2);
            const proofHandle = await createEmpty(directory, proofFilename, created);
            assertCurrent();
            writer = await proofHandle.createWritable({ keepExistingData: false });
            assertCurrent();
            // Persist the originating account's expected pair BEFORE the
            // receipt bytes could become visible, so restart can reconcile.
            await rememberIntent(details);
            assertCurrent();
            // COMMIT REQUEST. Authorized snapshot is already verified. From
            // this synchronous point only the exact, fully verified portable
            // pair defines the outcome, not later network/auth events.
            publicationStarted = true;
            try {
                await writer.write(proofText);
                await writer.close();
                writer = null;
            } catch (e) {
                publicationError = e;
                if (writer) { try { await writer.abort(); } catch {} writer = null; }
            }
            try { await verifyStoredPair(directory, details); }
            catch (e) {
                if (e?.code === 'backup/unknown') {
                    // Never erase potentially valid data solely because we
                    // cannot read it. The scoped intent permits local retry.
                    throw Object.assign(unknownOutcome(), { details });
                }
                // It is definitely not a recoverable pair; retain the causal
                // file-write error when one occurred.
                throw publicationError || e;
            }
            const warnings = [];
            if (publicationError) warnings.push('Файлы подтверждены повторным чтением, несмотря на ошибку завершения записи.');
            let currentAfter = false;
            try { currentAfter = isCurrent(); } catch {}
            if (!currentAfter) warnings.push('Связь или сеанс изменились после начала фиксации; подтверждён ранее полученный снимок.');
            return warnings.length ? { ...details, warning: warnings.join(' ') } : details;
        } catch (e) {
            if (writer) { try { await writer.abort(); } catch {} }
            if (publicationStarted && e?.code === 'backup/unknown') throw e;
            const remaining = await cleanupAttempt(directory, created);
            if (remaining.length) throw error(errorText(e) + ' Не удалось очистить файлы этой попытки: ' + remaining.join(', ') + '. Не используйте их без корректного подтверждения.', 'backup/cleanup');
            throw e;
        }
    }
    function diagnostic(e, at) {
        return { at, code: e?.code || (e?.name === 'QuotaExceededError' ? 'backup/folder' : 'backup/failure'), message: errorText(e) };
    }
    async function sameDirectory(a, b) {
        if (!a || !b) return false;
        if (a === b) return true;
        try { return typeof a.isSameEntry === 'function' && await a.isSameEntry(b); } catch { return false; }
    }
    // One account (or demo), one shared Web Lock. The whole read/write/verify
    // sequence is covered, including today's marker, so two tabs cannot both
    // run today's automatic operation. Forced requests are coalesced if running.
    function createCoordinator({ store, lock, source, now, uuid, isReady, readFresh, onStatus }) {
        let record = defaultRecord(), permission = 'unknown', busy = false, disposed = false, localError = null, volatileFailure = null;
        const publish = () => { if (!disposed) onStatus({ record, permission, busy, localError, ready: isReady() }); };
        const targetHandle = () => record.pendingCompletion?.handle || record.handle;
        const updatePermission = async () => {
            const handle = targetHandle();
            try { permission = handle ? await handle.queryPermission(MODE) : 'unknown'; }
            catch { permission = 'unknown'; }
        };
        const update = async () => {
            record = { ...defaultRecord(), ...(await store.get() || {}) };
            // R1's stored offline message has no error code. Preserve that
            // migration's genuine reconnect behavior, not arbitrary bypass.
            if (record.lastError && !record.lastError.code &&
                record.lastError.message?.startsWith('Нет подтверждённого подключения')) {
                record.lastError = { ...record.lastError, code: 'backup/offline' };
            }
            // A failed status-store write must not cause repeated folder reads
            // in this still-running tab.
            if (volatileFailure && record.lastSuccess?.filename !== volatileFailure.previousSuccessFilename && Date.parse(record.lastSuccess?.at || '') >= Date.parse(volatileFailure.at)) volatileFailure = null;
            if (volatileFailure && (!record.lastError || Date.parse(volatileFailure.at) > Date.parse(record.lastError.at))) record.lastError = volatileFailure;
            await updatePermission();
        };
        const safe = async action => {
            if (disposed || busy) return false;
            busy = true; localError = null; publish();
            try { return await action(); }
            catch (e) { localError = errorText(e); return false; }
            finally { busy = false; publish(); }
        };
        async function failAttempt(base, e, keepPending = false) {
            const at = now().toISOString();
            const failed = { ...base, lastAttempt: base.lastAttempt || at,
                lastError: diagnostic(e, at), pendingCompletion: keepPending ? base.pendingCompletion : null };
            // Show the real local outcome even if persisting it fails. The
            // durable pre-publication journal, when present, is never erased
            // by a failed settings write.
            record = failed; volatileFailure = { ...failed.lastError, previousSuccessFilename: base.lastSuccess?.filename || null };
            await updatePermission();
            try { await store.put(failed); }
            catch { record = { ...failed, lastWarning: 'Не удалось записать состояние попытки в журнал; сохранён локальный результат проверки.' }; }
            return false;
        }
        async function complete(base, details, activeFolderMatches) {
            volatileFailure = null;
            const completed = { ...base, pendingCompletion: null,
                lastSuccess: details, lastError: null, lastWarning: details.warning || null,
                destinationNeedsCopy: Boolean(base.handle) && !activeFolderMatches };
            // The verified files, not the settings transaction, are the
            // durable commit. Failure to save lastSuccess is a warning;
            // the already persisted intent can be rechecked on restart.
            try { await store.put(completed); record = completed; }
            catch { record = { ...completed, lastWarning: [completed.lastWarning, 'Пара проверена, но не удалось обновить журнал. При следующем запуске повторно проверим файлы.'].filter(Boolean).join(' ') }; }
            await updatePermission();
            return true;
        }
        async function reconcile() {
            const pending = record.pendingCompletion;
            if (!pending) return false;
            const base = record;
            try {
                await verifyStoredPair(pending.handle, pending.details);
            } catch (e) {
                if (e?.code === 'backup/unknown') return failAttempt(base, e, true);
                // After restart we no longer hold identities of created files.
                // Leave explicitly named files alone; invalid pairs cannot
                // pass the same ordinary restore parser.
                return failAttempt(base, error(errorText(e) + ' Незавершённые файлы при повторной проверке не удалялись.', 'backup/mismatch'));
            }
            const same = await sameDirectory(base.handle, pending.handle);
            return complete(base, { ...pending.details, warning: 'Исход прежней попытки подтверждён повторным чтением обоих файлов.' }, same);
        }
        async function refresh() {
            return safe(() => lock(async () => {
                if (disposed) return false;
                await update();
                if (record.pendingCompletion) await reconcile();
                return true;
            }));
        }
        async function choose(handle) {
            if (!handle) return false;
            const ok = await safe(() => lock(async () => {
                if (disposed) return false;
                await update();
                const same = await sameDirectory(handle, record.handle);
                let pending = record.pendingCompletion;
                if (pending && await sameDirectory(handle, pending.handle)) pending = { ...pending, handle };
                const selected = { ...record, handle, pendingCompletion: pending,
                    destinationNeedsCopy: !same || record.destinationNeedsCopy || !record.lastSuccess,
                    lastAttempt: pending ? record.lastAttempt : null, lastError: pending ? record.lastError : null };
                await store.put(selected); record = selected;
                await updatePermission(); return true;
            }));
            if (ok) return tick({ force: true });
            return false;
        }
        async function resume() {
            if (disposed || busy || !targetHandle()) return false;
            const handle = targetHandle();
            const granted = await safe(async () => {
                let message;
                try {
                    if (await handle.requestPermission(MODE) === 'granted') return true;
                    message = 'Разрешение не выдано. Автоматическая запись приостановлена.';
                } catch (e) { message = errorText(e); }
                await lock(async () => {
                    if (disposed) return;
                    await update();
                    const at = now().toISOString();
                    const failed = { ...record, lastAttempt: at, lastError: record.pendingCompletion ?
                        diagnostic(unknownOutcome(), at) : { at, code: 'backup/permission', message } };
                    await store.put(failed); record = failed;
                });
                return false;
            });
            if (!granted || disposed) return false;
            return tick({ force: true });
        }
        async function disable() {
            return safe(() => lock(async () => {
                await update();
                const disabled = { ...record, handle: null, lastAttempt: record.pendingCompletion ? record.lastAttempt : null,
                    lastError: record.pendingCompletion ? record.lastError : null };
                await store.put(disabled); record = disabled; if (!disabled.pendingCompletion) volatileFailure = null; await updatePermission(); return true;
            }));
        }
        async function tick({ force = false, retryNow = false } = {}) {
            return safe(() => lock(async () => {
                if (disposed) return false;
                await update();
                if (!record.handle && !record.pendingCompletion) return false;
                const attempt = now();
                if (!record.pendingCompletion && !force && !record.destinationNeedsCopy && record.lastSuccess?.day === dayKey(attempt)) return false;
                // The delay starts at actual failure, not at the beginning of
                // a potentially long read. A connection event may bypass only
                // connectivity failures (not any directory/verification error).
                const failedAt = Date.parse(record.lastError?.at || record.lastAttempt || '');
                const elapsed = attempt.getTime() - failedAt;
                const connectionRecovered = retryNow && isReady() && ['backup/offline', 'backup/stale'].includes(record.lastError?.code);
                if (!force && !connectionRecovered && record.lastError && Number.isFinite(elapsed) && elapsed < RETRY_MS) return false;
                // Local recovery of a prior commit takes precedence, including
                // when the source is offline or automation has been disabled.
                // No second fresh read while the earlier commit is uncertain.
                if (record.pendingCompletion) return reconcile();
                const previous = { ...record, lastAttempt: attempt.toISOString() };
                if (!isReady()) return failAttempt(previous, error('Нет подтверждённого подключения или календарь ещё загружается. Ждём восстановления связи.', 'backup/offline'));
                let base = previous, intentPersisted = false;
                try {
                    if (permission !== 'granted') throw error('Нет разрешения на папку. Нажмите «Возобновить доступ».', 'backup/permission');
                    const fresh = await readFresh();
                    if (!fresh || typeof fresh.isCurrent !== 'function' || !fresh.isCurrent() || disposed) throw error('Не удалось подтвердить свежесть снимка.', 'backup/stale');
                    const raw = D.normalizeData(fresh.data);
                    const details = await saveSnapshot(previous.handle, source, raw, now(), uuid, () => !disposed && fresh.isCurrent(), async details => {
                        const pending = { ...previous, pendingCompletion: { handle: previous.handle, details },
                            lastError: diagnostic(unknownOutcome(), now().toISOString()) };
                        await store.put(pending);
                        intentPersisted = true; base = pending; record = pending;
                    });
                    // After the commit request we finish only local work in
                    // this original user's scoped journal. Disposed controllers
                    // never publish into the UI of another account.
                    return complete(base, details, true);
                } catch (e) {
                    if (e?.code === 'backup/unknown') return failAttempt(base, e, true);
                    if (!disposed || intentPersisted) return failAttempt(base, e);
                    return false;
                }
            }, force));
        }
        return { refresh, choose, resume, disable, tick, dispose() { disposed = true; }, get handle() { return record.handle; }, get busy() { return busy; } };
    }
    function createIDBStore(indexedDB, key) {
        let opened;
        function open() {
            if (!opened) opened = new Promise((resolve, reject) => {
                const request = indexedDB.open('scaleastay-backup-config-v1', 1);
                request.onupgradeneeded = () => request.result.createObjectStore('folders');
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
                request.onblocked = () => reject(error('Хранилище настроек заблокировано другим окном.', 'backup/idb'));
            }).catch(e => { opened = null; throw e; });
            return opened;
        }
        async function transact(mode, run) {
            const db = await open();
            return new Promise((resolve, reject) => {
                const transaction = db.transaction('folders', mode);
                const request = run(transaction.objectStore('folders'));
                transaction.oncomplete = () => resolve(request.result);
                transaction.onabort = () => reject(transaction.error || request.error);
                transaction.onerror = () => reject(transaction.error || request.error);
            });
        }
        return { get: () => transact('readonly', s => s.get(key)), put: value => transact('readwrite', s => s.put(value, key)) };
    }
    // Pinned RTDB web SDK has a cache for active listeners. No other listeners
    // are attached to the calendar root in this application. Remove that
    // registration before a one-shot get(); no app writes are allowed during
    // the read. Reject on connection/auth epoch changes. Do not use visible data.
    async function detachedRead({ detach, attach, get, isCurrent, timeout }) {
        if (!isCurrent()) throw error('Нет подтверждённой связи.', 'backup/offline');
        detach();
        try {
            const value = await timeout(get());
            if (!isCurrent()) throw error('Соединение изменилось во время чтения.', 'backup/stale');
            return value;
        } catch (e) {
            if (e?.code?.startsWith?.('backup/')) throw e;
            throw error('Не удалось получить отдельный снимок с сервера. Кэш не сохранён.', 'backup/read');
        } finally { attach(); }
    }
    return Object.freeze({ MAX_IMPORT_BYTES, LIMIT_LABEL, assertSize, makeExport, verifySnapshot, prepareRecoveryFiles, verifyStoredPair, saveSnapshot, createCoordinator, createIDBStore, detachedRead, dayKey, errorText });
}));
