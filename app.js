/* ScaleaStay: shared direct-booking calendar. No optimistic writes to booking state. */
(() => {
    'use strict';
    const D = window.ScaleaData;
    const I = window.ScaleaIncome, B = window.ScaleaBackup;
    const preview = document.body.dataset.preview === 'true';
    const $ = id => document.getElementById(id);
    const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
    const initialDate = new Date();
    const state = { data: { bookings: [] }, currentDate: preview ? new Date(2027, 5, 1) : initialDate.getFullYear() < 2027 ? new Date(2027, 0, 1) : initialDate, selectedBooking: null, advanceBase: null, editingBooking: null, currentView: 'calendar' };
    let loaded = false, online = false, saving = false, refreshing = false, readError = false, writeError = false;
    let adapter = null, auth = null, authUid = null, generation = 0, activeQuote = null, advanceDirty = false, paymentAttempt = null;
    let backupCoordinator = null, backupReading = false, backupTimer = null, backupServerGetInFlight = null, connectionEpoch = 0, pickerOpen = false, pendingBackupWake = false;
    let awaitingSubscription = false, importSequence = 0;
    let incomeRenderedDay = null;
    let draftValid=false, draftOverlap=false, missingTariff=null, tariffDraft=null, tariffReturn='more', conflictDraft=null, conflictFocus=null, newBookingAttempt=null;
    let incomeSelection = { year: (preview ? state.currentDate : initialDate).getFullYear(), month: (preview ? state.currentDate : initialDate).getMonth() + 1 };
    const checkInInput = $('checkIn'), checkOutInput = $('checkOut'), priceInput = $('price');
    const bookingDraftFields = ['guestName', 'guestPhone', 'guestNotes', 'checkIn', 'checkOut', 'price', 'pricingMode', 'agreedTotal', 'guestCount', 'arrivalTime', 'departureTime', 'cleaningStatus', 'inquirySource', 'depositStatus', 'depositAmount', 'depositDate'];
    const bookingDraftFingerprint = () => JSON.stringify({ fields: bookingDraftFields.map(id => String($(id).value ?? '')), quote: activeQuote });
    let bookingDraftBaseline = bookingDraftFingerprint();
    const errors = {
        INVALID_DATE: 'Проверьте дату: нужен настоящий день календаря.',
        INVALID_DATES: 'Дата выезда должна быть позже даты заезда.',
        INVALID_PRICE: 'Укажите положительную цену за ночь, не более двух знаков после запятой.',
        INVALID_ADVANCE_PAYMENT: 'Проверьте залог: сумму и дату получения. Если залог уже получен, уточните его сумму перед сохранением бесплатного проживания.',
        ADVANCE_EXCEEDS_TOTAL: 'Залог не может превышать согласованную стоимость проживания.',
        BOOKING_NOT_FOUND: 'Этой брони уже нет в календаре. Возможно, её удалили с другого телефона.',
        INVALID_BOOKING_DETAILS: 'Проверьте число гостей (от 1 до 4), время и сведения для подготовки квартиры.',
        INVALID_TOTAL: 'Укажите стоимость проживания от 0 €, до двух знаков после запятой.',
        INVALID_PAYMENT: 'Проверьте сумму и дату поступления. Сумма должна быть положительной, до двух знаков после запятой.',
        PAYMENT_BASE_UNKNOWN: 'Сначала уточните залог: получен ли он и в какой сумме. Тогда можно рассчитать доплату.',
        PAYMENT_EXCEEDS_TOTAL: 'Полученные оплаты не могут превышать согласованную стоимость проживания.',
        PAYMENT_CONFLICT: 'Этот платёж уже записан с другими сведениями. Откройте карточку заново.',
        PAYMENT_REMOVED: 'Этот платёж уже удалён. Повторное сохранение отменено.',
        INVALID_BOOKING: 'В записи брони есть некорректные данные. Импорт отменён.',
        INVALID_DATA: 'Данные календаря имеют неподдерживаемый формат. Изменения заблокированы.',
        INVALID_IMPORT: 'Файл не похож на резервную копию калькулятора. Данные не изменены.',
        DUPLICATE_ID: 'В календаре или файле есть повторяющиеся номера броней. Изменения отменены.',
        ID_CONFLICT: 'Бронь с таким номером уже существует с другими данными. Импорт отменён.',
        OVERLAP: 'Эти даты уже заняты. Календарь мог обновиться с другого телефона. Выберите другие даты.',
        RECORD_CHANGED: 'Эта бронь изменилась на другом устройстве. Сверьте актуальную версию.',
        DELETED_BOOKING: 'Эта бронь уже удалена. Изменения отменены, чтобы не восстановить её случайно.',
        UNSUPPORTED_YEAR: 'Не задан тариф для одной из ночей.',
        INVALID_TARIFF: 'Проверьте год и ставки: положительная цена, до двух знаков после запятой.',
        TARIFF_CHANGED: 'Тарифы изменились на другом устройстве. Проверьте актуальный расчёт и повторите.',
        TARIFF_IMPORT_CONFLICT: 'В копии и календаре различаются тарифы уже заданного года. Весь импорт отменён. Можно выбрать импорт только броней.'
    };
    function messageFor(error) {
        const code = error?.code;
        if ((code==='UNSUPPORTED_YEAR'||code==='INVALID_TARIFF'||code==='TARIFF_IMPORT_CONFLICT') && error?.message) return error.message;
        if (errors[code]) return errors[code];
        if (/permission|denied/i.test(String(code || error?.message || ''))) return 'Сервер не разрешил сохранить изменения. Введённые данные оставлены в форме.';
        return 'Не удалось подтвердить сохранение. Проверьте соединение и повторите действие. Введённые данные сохранены в форме.';
    }
    function showError(error) {
        const message = typeof error === 'string' ? error : messageFor(error);
        $('actionError').textContent = message;
        $('actionError').classList.remove('hidden');
        $('deleteModalError').textContent = message;
        $('deleteModalError').classList.remove('hidden');
        $('dataModalError').textContent = message;
        $('dataModalError').classList.remove('hidden');
    }
    function clearError() { ['actionError', 'deleteModalError', 'dataModalError'].forEach(id => $(id).classList.add('hidden')); }
    function authStillCurrent() { return preview || !auth || !('currentUser' in auth) || (auth.currentUser?.uid || null) === authUid; }
    function canWrite() { return authStillCurrent() && loaded && online && !saving && !refreshing && !readError && !backupReading && !awaitingSubscription; }
    function renderSync() {
        let kind, text;
        if (refreshing) {
            kind = 'loading'; text = 'Обновляем калькулятор…';
        } else if (backupReading) {
            kind = 'loading'; text = 'Читаем отдельный снимок для резервной копии; изменения временно недоступны.';
        } else if (saving) {
            kind = 'saving';
            text = online ? 'Сохраняем на сервере… Не закрывайте калькулятор до подтверждения.' : 'Связь прервалась во время сохранения. Ждём подключения — не закрывайте калькулятор.';
        } else if (readError) {
            kind = 'error'; text = 'Не удалось загрузить календарь. Изменения заблокированы. Повторите загрузку страницы после восстановления доступа.';
        } else if (!online) {
            kind = 'offline'; text = loaded ? 'Нет связи. Показана последняя загруженная копия. Изменения будут доступны после подключения.' : 'Ждём соединения для загрузки календаря…';
        } else if (awaitingSubscription || !loaded) {
            kind = 'loading'; text = awaitingSubscription ? 'Ждём первое значение текущей подписки. Изменения пока недоступны. При долгом ожидании обновите страницу после восстановления связи.' : 'Загружаем календарь… Изменения пока недоступны.';
        } else if (writeError) {
            kind = 'error'; text = 'Последнее изменение не сохранено. Данные оставлены в форме — проверьте сообщение и повторите действие.';
        } else {
            kind = 'ready'; text = preview ? 'Демонстрационный календарь синхронизирован между окнами.' : 'Календарь загружен · связь с сервером есть';
        }
        $('syncBanner').dataset.kind = kind;
        $('syncBanner').textContent = text;
        ['dataModalStatus', 'deleteModalStatus'].forEach(id => {
            $(id).textContent = text;
            $(id).dataset.kind = kind;
            $(id).classList.toggle('hidden', kind === 'ready');
        });
        $('cloudStatus').className = 'w-2 h-2 rounded-full ml-2 ' + (kind === 'ready' ? 'bg-emerald-400' : kind === 'error' ? 'bg-rose-500' : 'bg-amber-400');
        $('cloudStatus').title = text;
        document.querySelectorAll('[data-write]').forEach(element => { element.disabled = !canWrite(); });
        document.querySelectorAll('[data-export]').forEach(element => { element.disabled = !loaded || saving || refreshing; });
        const refreshButton = $('refreshCalculatorBtn');
        if (refreshButton) {
            refreshButton.disabled = saving || refreshing || backupReading;
            refreshButton.textContent = refreshing ? 'Обновляем…' : 'Обновить';
        }
        const current = state.selectedBooking && state.data.bookings.find(record => record.id === state.selectedBooking.id);
        const payments = current && D.getPaymentSummary(current);
        $('paymentEditor').disabled = !canWrite() || !payments || !payments.known || payments.fullyPaid;
        $('editBookingBtn').disabled = !canWrite();
        if (state.currentView === 'income') renderIncome();
        updateDraftActions(); renderConflictControls();
        if (tariffDraft) renderTariffControls();
    }
    function receiveData(raw, currentSubscription = false) {
        const externallyReady = !loaded || readError;
        const firstLoad = externallyReady || awaitingSubscription;
        try {
            state.data = D.normalizeData(raw);
            loaded = true; readError = false;
            if (currentSubscription) awaitingSubscription = false;
            if (firstLoad && !writeError) clearError();
            render();
            syncSelectedBooking();
            if (state.currentView==='add' || state.editingBooking) calculateTotal();
            if (tariffDraft && !tariffDirty() && !saving) loadTariffDraft(tariffDraft.year);
        } catch (error) {
            loaded = false; readError = true;
            showError(error);
        }
        renderSync();
        // The first value of our own renewed subscription is not a network
        // recovery event. It must never bypass a folder failure cooldown.
        kickBackup(externallyReady && loaded && online);
    }
    function receiveConnection(value) {
        const recovered = value && !online;
        if (online !== value) connectionEpoch++;
        online = value; renderSync(); kickBackup(recovered);
    }
    function receiveError(error) { connectionEpoch++; readError = true; loaded = false; showError('Не удалось прочитать календарь. Проверьте доступ и соединение; запись заблокирована.'); renderSync(); kickBackup(); }
    function syncSelectedBooking() {
        if (!state.selectedBooking || saving || !loaded) return;
        const current = state.data.bookings.find(record => record.id === state.selectedBooking.id);
        if (!current) { closeDeleteModal(); showError(errors.BOOKING_NOT_FOUND); return; }
        const changed = JSON.stringify(current.advancePayment || null) !== JSON.stringify(state.advanceBase);
        state.selectedBooking = JSON.parse(JSON.stringify(current));
        renderBookingDetails(current);
        if (!advanceDirty) { fillAdvanceEditor(current); }
        $('deleteModalChanged').classList.toggle('hidden', !advanceDirty || !changed);
    }

    async function runOperation(operation) {
        if (!canWrite()) {
            showError('Дождитесь загрузки календаря и соединения с сервером. Изменения пока недоступны.');
            return false;
        }
        const currentGeneration = generation;
        clearError(); writeError = false; saving = true; renderSync();
        try {
            await adapter.mutate(operation);
            if (currentGeneration !== generation) return false;
            clearError();
            return true;
        } catch (error) {
            if (currentGeneration === generation) {
                writeError = true; showError(error);
                if (error?.conflict) showConflict(operation.type==='resolveConflict'?operation.original:operation,error.conflict);
            }
            return false;
        } finally {
            if (currentGeneration === generation) { saving = false; syncSelectedBooking(); renderSync(); }
        }
    }

    function firebaseAdapter(userGeneration) {
        const ref = firebase.database().ref('scalea_app_data');
        const connectedRef = firebase.database().ref('.info/connected');
        const active = callback => value => { if (generation === userGeneration) callback(value); };
        const onConnection = active(snapshot => receiveConnection(snapshot.val() === true));
        const onConnectionError = active(receiveError);
        let subscriptionEpoch = 0, listener = null, disposed = false;
        const validSession = () => !disposed && generation === userGeneration && authStillCurrent();
        function detach() {
            subscriptionEpoch++;
            if (listener) ref.off('value', listener);
            listener = null;
            if (validSession()) { awaitingSubscription = true; renderSync(); }
        }
        function attach() {
            if (!validSession() || listener) return;
            awaitingSubscription = true; renderSync();
            const id = ++subscriptionEpoch;
            const validListener = () => validSession() && subscriptionEpoch === id;
            // New callback identity for every listener, including the first of
            // a new session. Ignore delayed events from retired subscriptions.
            listener = snapshot => { if (validListener()) receiveData(snapshot.val(), true); };
            const onError = error => { if (validListener()) receiveError(error); };
            ref.on('value', listener, onError);
        }
        function attachWhenSafe() {
            if (!validSession()) return;
            // A timed-out get can finish later and feed a listener through the
            // SDK's synthetic cache event. Do not attach any new listener until
            // that underlying get has actually drained (also across sessions).
            const pending = backupServerGetInFlight;
            if (pending) pending.then(attachWhenSafe, attachWhenSafe);
            else attach();
        }
        attachWhenSafe();
        connectedRef.on('value', onConnection, onConnectionError);
        return {
            async mutate(operation) {
                let validationError = null;
                const result = await ref.transaction(current => {
                    validationError = null;
                    if (!validSession()) {
                        validationError = new Error('Сеанс изменился; сохранение отменено.');
                        return undefined;
                    }
                    try { return D.reduceOperation(current, operation); }
                    catch (error) { validationError = error; return undefined; }
                }, undefined, false);
                if (!result.committed) throw validationError || new Error('Transaction aborted');
                // The live listener owns state. A transaction result may already be
                // older than a subsequent value event from another phone.
            },
            async readFresh() {
                // Exact SDK version is deliberately gated: RTDB get() can use
                // in-memory active-listener cache. Drop our only data listener
                // before the read and block app writes until reattached. A
                // different SDK requires revalidation of its cache behavior.
                if (firebase.SDK_VERSION !== '10.8.1' || typeof ref.get !== 'function' || !B) {
                    throw Object.assign(new Error('Версия Firebase не подтверждена для отдельного чтения. Автокопирование остановлено.'), { code: 'backup/sdk' });
                }
                if (backupServerGetInFlight || backupReading || !readyForBackup()) throw Object.assign(new Error('Свежий снимок пока недоступен.'), { code: 'backup/busy' });
                const epoch = connectionEpoch;
                const isCurrent = () => validSession() && connectionEpoch === epoch && canContinueBackup();
                backupReading = true; renderSync();
                let timer;
                try {
                    const data = await B.detachedRead({
                        detach, attach: attachWhenSafe,
                        get() {
                            const pending = Promise.resolve()
                                .then(() => { if (!isCurrent()) throw new Error('Session changed'); return ref.get(); })
                                .then(snapshot => snapshot.val());
                            const tracked = pending.finally(() => { if (backupServerGetInFlight === tracked) backupServerGetInFlight = null; });
                            backupServerGetInFlight = tracked;
                            return tracked;
                        },
                        timeout(promise) {
                            return Promise.race([promise, new Promise((_, reject) => {
                                timer = setTimeout(() => reject(Object.assign(new Error('Сервер не подтвердил чтение вовремя. Кэш не сохранён.'), { code: 'backup/timeout' })), 20000);
                            })]);
                        },
                        isCurrent
                    });
                    // The original subscription still owns the UI. Do not use
                    // this separately fetched snapshot to replace its state.
                    return { data, isCurrent };
                } finally {
                    if (timer !== undefined) clearTimeout(timer);
                    if (generation === userGeneration) { backupReading = false; renderSync(); }
                }
            },
            dispose() { disposed = true; detach(); connectedRef.off('value', onConnection); }
        };
    }

    function resetForm() {
        $('bookingForm').reset();
        state.editingBooking = null;
        $('formTitle').textContent = 'Новая бронь'; $('saveBookingBtn').textContent = 'Добавить бронь';
        $('cancelEditBtn').classList.add('hidden'); $('editTotalBlock').classList.add('hidden');
        $('newPriceBlock').classList.remove('hidden'); $('newDepositBlock').classList.remove('hidden');
        $('guestCount').value = ''; $('arrivalTime').value = ''; $('departureTime').value = '';
        $('cleaningStatus').value = 'unknown'; $('inquirySource').value = 'unknown'; $('agreedTotal').value = '';
        checkInInput.max = ''; checkOutInput.min = '';
        activeQuote = null; newBookingAttempt=null; draftValid=false; draftOverlap=false; missingTariff=null;
        $('pricingMode').value='tariff'; priceInput.value=''; priceInput.readOnly=true; $('liveTotal').textContent='—';
        $('draftBreakdown').textContent=''; $('draftPriceLabel').textContent=''; $('draftGuestText').value=''; $('draftQuoteError').textContent='';
        $('draftIncludePayments').checked=false; $('draftCopyStatus').textContent=''; $('missingTariffBtn').classList.add('hidden'); updateDraftActions();
        $('depositStatus').value = 'unknown';
        refreshAdvanceForm('deposit', null);
        $('quoteHint').textContent = 'Квартира целиком · до 4 гостей. Уборка и электричество включены.';
        bookingDraftBaseline = bookingDraftFingerprint();
    }
    function quoteMatches() {
        return activeQuote && activeQuote.start === checkInInput.value && activeQuote.end === checkOutInput.value && Number(priceInput.value) === activeQuote.value.averagePrice;
    }
    function pricingMode() { return $('pricingMode').value || 'tariff'; }
    function buildDraft(id='draft',createdAt='draft') {
        if (state.editingBooking) {
            const quote=quoteMatches()?activeQuote.value:null;
            return D.buildBookingEdit({...readBookingDetails(),total:$('agreedTotal').value,quote,recalculate:!!quote},editingBase(),state.data);
        }
        const mode=pricingMode();
        let quote=null;
        if (mode==='tariff') {
            quote=D.quoteStay(checkInInput.value,checkOutInput.value,state.data);
            activeQuote={start:checkInInput.value,end:checkOutInput.value,value:quote};
            priceInput.value=quote.averagePrice;
        } else activeQuote=null;
        const booking=D.buildBooking({id,...readBookingDetails(),price:priceInput.value,pricingMode:mode,quote,createdAt},state.data);
        booking.advancePayment=readAdvanceForm('deposit',booking);
        return booking;
    }
    function priceLabel(booking) {
        if (D.getBookingTotalCents(booking)===0) return 'Бесплатное проживание';
        return ({tariff:'По тарифам · сохранённые ставки',manual:'Своя цена за ночь',agreed:'Согласованная стоимость'})[booking.pricingMode] || 'Ранее согласованные индивидуальные ставки';
    }
    function breakdownHtml(booking) {
        const parts=D.breakdown(booking);
        return parts.groups.map(group=>`<div class="r4-night-row"><span>${escapeHtml(D.monthLabel(group.month))}: ${group.nightCount} × ${D.formatMoney(group.rateCents)}</span><strong>${D.formatMoney(group.subtotalCents)}</strong></div>`).join('');
    }
    function updateDraftActions() {
        $('saveBookingBtn').disabled=!canWrite()||!draftValid||draftOverlap||!$('guestName').value.trim();
        $('copyDraftGuestBtn').disabled=!draftValid;
    }
    function calculateTotal() {
        draftValid=false; draftOverlap=false; missingTariff=null;
        $('draftQuoteError').textContent=''; $('draftCopyStatus').textContent='';
        $('missingTariffBtn').classList.add('hidden');
        $('price').setAttribute('aria-invalid','false'); $('agreedTotal').setAttribute('aria-invalid','false');
        try {
            if (!checkInInput.value||!checkOutInput.value) throw new D.DataError('INVALID_DATES','Укажите даты заезда и выезда.');
            const booking=buildDraft();
            D.breakdown(booking); const text=D.guestText(booking,$('draftIncludePayments').checked===true);
            $('liveTotal').textContent=D.formatMoney(D.getBookingTotalCents(booking));
            $('draftBreakdown').innerHTML=breakdownHtml(booking);
            $('draftPriceLabel').textContent=priceLabel(booking);
            $('draftGuestText').value=text;
            draftValid=true;
            draftOverlap=state.data.bookings.some(other=>other.id!==state.editingBooking?.id&&booking.checkIn<other.checkOut&&booking.checkOut>other.checkIn);
            if(draftOverlap) $('draftQuoteError').textContent=errors.OVERLAP;
            if (!state.editingBooking) {
                refreshAdvanceForm('deposit',booking);
                $('quoteHint').textContent=pricingMode()==='tariff'?'Расчёт по тарифу начала каждой ночи. Цена за ночь показана в среднем; итог точный.':pricingMode()==='manual'?'Своя цена за ночь сохранится в этой брони.':'Бесплатное проживание — даты будут заняты.';
            }
        } catch (error) {
            $('liveTotal').textContent='—'; $('draftBreakdown').innerHTML=''; $('draftPriceLabel').textContent=''; $('draftGuestText').value='';
            $('draftQuoteError').textContent=error.code==='INVALID_DATES'?'Укажите заезд и выезд позже заезда.':messageFor(error);
            if (error.code==='UNSUPPORTED_YEAR') {
                if (!state.editingBooking && pricingMode()==='tariff') { priceInput.value=''; activeQuote=null; }
                missingTariff=error.year>=2027?{year:error.year,month:error.month}:null;
                $('quoteHint').textContent=error.message; $('missingTariffBtn').classList.toggle('hidden',!missingTariff);
            }
            if (error.code==='INVALID_PRICE'||error.code==='INVALID_TOTAL') $(state.editingBooking?'agreedTotal':'price').setAttribute('aria-invalid','true');
            refreshAdvanceForm('deposit',null);
        }
        updateDraftActions();
    }
    async function copyGuest(textId,statusId) {
        const field=$(textId), status=$(statusId), text=field.value;
        if (!text) return;
        try { await navigator.clipboard.writeText(text); status.textContent='✓ Скопировано'; }
        catch { field.focus(); field.select?.(); status.textContent='Не удалось скопировать автоматически. Выделенный текст скопируйте вручную.'; }
    }
    $('copyDraftGuestBtn').onclick=()=>copyGuest('draftGuestText','draftCopyStatus');
    $('copyCardGuestBtn').onclick=()=>copyGuest('cardGuestText','cardCopyStatus');
    $('draftIncludePayments').addEventListener('change',calculateTotal);
    $('cardIncludePayments').addEventListener('change',()=>{
        if(state.selectedBooking) $('cardGuestText').value=D.guestText(state.selectedBooking,$('cardIncludePayments').checked===true);
        $('cardCopyStatus').textContent='';
    });
    $('guestName').addEventListener('input', updateDraftActions);
    function readBookingDetails() {
        return {
            guest: $('guestName').value.trim() || 'Гость', phone: $('guestPhone').value.trim(), notes: $('guestNotes').value.trim(),
            checkIn: checkInInput.value, checkOut: checkOutInput.value, guestCount: $('guestCount').value,
            arrivalTime: $('arrivalTime').value, departureTime: $('departureTime').value,
            cleaningStatus: $('cleaningStatus').value || 'unknown', inquirySource: $('inquirySource').value || 'unknown'
        };
    }
    function editingBase() {
        const original = JSON.parse(JSON.stringify(state.editingBooking));
        const current = state.data.bookings.find(booking => booking.id === original.id);
        if (!current) throw new D.DataError('BOOKING_NOT_FOUND', errors.BOOKING_NOT_FOUND);
        // Validate entered totals against the latest receipts, while the saved
        // expectedBooking still guards the original nonfinancial details.
        ['advancePayment', 'paymentEntries', 'deletedPaymentIds'].forEach(key => {
            delete original[key];
            if (Object.prototype.hasOwnProperty.call(current, key)) original[key] = JSON.parse(JSON.stringify(current[key]));
        });
        return original;
    }
    function advanceIds(prefix) {
        return prefix === 'deposit' ? { status: 'depositStatus', amount: 'depositAmount', date: 'depositDate', fields: 'depositFields', summary: 'depositSummary' }
            : { status: 'modalDepositStatus', amount: 'modalDepositAmount', date: 'modalDepositDate', fields: 'modalDepositFields', summary: 'modalDepositSummary' };
    }
    function readAdvanceForm(prefix, booking) {
        const ids = advanceIds(prefix), status = $(ids.status).value || 'unknown';
        return D.buildAdvancePayment({ status, amount: status === 'received' ? $(ids.amount).value : '', receivedOn: status === 'received' ? $(ids.date).value : '' }, booking);
    }
    function refreshAdvanceForm(prefix, booking) {
        const ids = advanceIds(prefix), status = $(ids.status).value || 'unknown';
        $(ids.fields).classList.toggle('hidden', status !== 'received');
        let summary = status === 'unknown' ? 'Оплата не отмечена. Остаток пока неизвестен.' : 'Сначала укажите даты и стоимость проживания.';
        if (booking) {
            try {
                const payment = D.getPaymentSummary({ ...booking, advancePayment: readAdvanceForm(prefix, booking) });
                summary = payment.remainingCents === null ? (status === 'received' ? 'Залог получен. Укажите его сумму для расчёта остатка.' : 'Оплата не отмечена. Остаток пока неизвестен.')
                    : 'Остаток к оплате: ' + D.formatMoney(payment.remainingCents);
            } catch (error) { summary = messageFor(error); }
        }
        $(ids.summary).textContent = summary;
    }
    const isComplimentaryStay = booking => booking.totalCents === 0 || (Array.isArray(booking.nightlyRates) && D.getBookingTotalCents(booking) === 0);
    function advanceLabel(booking) {
        if (isComplimentaryStay(booking)) return 'Залог не требуется';
        const payment = D.getAdvancePayment(booking);
        if (payment.status === 'unknown') return 'Залог: не отмечено';
        if (payment.status === 'not_received') return D.getPaymentSummary(booking).fullyPaid ? '' : 'Залог не получен';
        return '✓ Залог получен' + (payment.amountCents === null ? '' : ' · ' + D.formatMoney(payment.amountCents));
    }
    function advanceClasses(booking) {
        const status = isComplimentaryStay(booking) ? 'unknown' : D.getAdvancePayment(booking).status;
        return 'font-bold rounded-xl p-3 mb-3 ' + (status === 'received' ? 'text-emerald-800 bg-emerald-50' : status === 'not_received' ? 'text-amber-900 bg-amber-50' : 'text-slate-600 bg-slate-50');
    }
    function updateDatesFromTariffs() { activeQuote=null; calculateTotal(); }
    function handleDateLogic(field) {
        try {
            if (field === 'in' && checkInInput.value) {
                checkOutInput.min = D.addDays(checkInInput.value, 1);
                if (!checkOutInput.value || checkOutInput.value <= checkInInput.value) checkOutInput.value = checkOutInput.min;
                const [year, month] = checkInInput.value.split('-').map(Number);
                state.currentDate = new Date(year, month - 1, 1);
            }
            checkInInput.max = checkOutInput.value ? D.addDays(checkOutInput.value, -1) : '';
            render();
            if (state.editingBooking) { activeQuote = null; calculateTotal(); }
            else updateDatesFromTariffs();
        } catch (error) { showError(error); }
    }
    checkInInput.addEventListener('change', () => handleDateLogic('in'));
    checkOutInput.addEventListener('change', () => handleDateLogic('out'));
    $('pricingMode').addEventListener('change', () => {
        activeQuote=null; priceInput.readOnly=pricingMode()!=='manual';
        priceInput.value=pricingMode()==='free'?'0':'';
        calculateTotal();
    });
    priceInput.addEventListener('input', () => { $('pricingMode').value='manual'; priceInput.readOnly=false; activeQuote=null; calculateTotal(); });
    $('missingTariffBtn').onclick=()=>{if(missingTariff) openTariffEditor(missingTariff.year,'add',missingTariff.month);};
    $('agreedTotal').addEventListener('input', () => { activeQuote = null; calculateTotal(); });
    $('recalculateBooking').onclick = () => {
        try {
            const quote = D.quoteStay(checkInInput.value, checkOutInput.value,state.data);
            const previous=$('agreedTotal').value;
            activeQuote = { start: checkInInput.value, end: checkOutInput.value, value: quote };
            priceInput.value = quote.averagePrice; $('agreedTotal').value = (quote.totalCents / 100).toFixed(2);
            $('quoteHint').textContent='Было: '+previous+' €; по тарифам: '+D.formatMoney(quote.totalCents)+'. Подтвердите сохранением.';
            calculateTotal(); clearError();
        } catch (error) {
            if(error.code==='UNSUPPORTED_YEAR'&&error.year>=2027){missingTariff={year:error.year,month:error.month};$('missingTariffBtn').classList.remove('hidden');$('quoteHint').textContent=error.message;}
            showError(error);
        }
    };
    ['depositStatus', 'depositAmount', 'depositDate'].forEach(id => $(id).addEventListener(id === 'depositStatus' ? 'change' : 'input', calculateTotal));
    ['modalDepositStatus', 'modalDepositAmount', 'modalDepositDate'].forEach(id => $(id).addEventListener(id === 'modalDepositStatus' ? 'change' : 'input', () => { advanceDirty = true; refreshAdvanceForm('modal', state.selectedBooking); }));
    $('bookingForm').onsubmit = async event => {
        event.preventDefault();
        if (!canWrite()) { showError('Сейчас нет возможности сохранить бронь. Дождитесь соединения и загрузки.'); return; }
        let booking, operation;
        try {
            if (!$('guestName').value.trim()) { $('guestName').focus(); showError('Укажите имя гостя.'); return; }
            if (state.editingBooking) {
                booking=buildDraft();
                operation={type:'updateBooking',id:booking.id,expectedBooking:state.editingBooking,booking};
                if (quoteMatches()) operation.expectedTariffQuote=activeQuote.value;
            } else {
                booking=buildDraft();
                const signature=JSON.stringify(booking);
                if (!newBookingAttempt || newBookingAttempt.signature!==signature) newBookingAttempt={signature,id:crypto.randomUUID(),createdAt:new Date().toISOString()};
                booking.id=newBookingAttempt.id; booking.createdAt=newBookingAttempt.createdAt;
                operation={type:'add',booking};
                if(pricingMode()==='tariff'&&activeQuote) operation.expectedTariffQuote=activeQuote.value;
            }
        } catch (error) { showError(error); calculateTotal(); return; }
        if (await runOperation(operation)) {
            const id=booking.id;
            resetForm(); toggleMobileView('bookings'); openDeleteModal(id);
        }
    };
    window.cancelBookingEdit = () => { if (!saving) { resetForm(); clearError(); toggleMobileView('bookings'); } };
    window.editSelectedBooking = () => {
        if (!canWrite() || !state.selectedBooking) return;
        const booking = JSON.parse(JSON.stringify(state.selectedBooking));
        closeDeleteModal(); resetForm(); state.editingBooking = booking;
        $('formTitle').textContent = 'Редактирование брони'; $('saveBookingBtn').textContent = 'Сохранить изменения';
        $('cancelEditBtn').classList.remove('hidden'); $('editTotalBlock').classList.remove('hidden');
        $('newPriceBlock').classList.add('hidden'); $('newDepositBlock').classList.add('hidden');
        $('guestName').value = booking.guest || ''; $('guestPhone').value = booking.phone || ''; $('guestNotes').value = booking.notes || '';
        checkInInput.value = booking.checkIn; checkOutInput.value = booking.checkOut; priceInput.value = booking.price;
        $('agreedTotal').value = (D.getBookingTotalCents(booking) / 100).toFixed(2);
        $('guestCount').value = booking.guestCount || ''; $('arrivalTime').value = booking.arrivalTime || ''; $('departureTime').value = booking.departureTime || '';
        $('cleaningStatus').value = booking.cleaningStatus || 'unknown'; $('inquirySource').value = booking.inquirySource || 'unknown';
        $('quoteHint').textContent = 'Согласованная стоимость сохранится при изменении дат. Пересчёт по тарифам — только по отдельной кнопке.';
        clearError(); calculateTotal(); toggleMobileView('add');
        bookingDraftBaseline = bookingDraftFingerprint();
    };

    function canContinueBackup() {
        return authStillCurrent() && loaded && online && !saving && !refreshing && !readError && window.navigator?.onLine !== false && Boolean(adapter);
    }
    function readyForBackup() { return canContinueBackup() && !awaitingSubscription && !backupReading && !backupServerGetInFlight; }
    function kickBackup(retryNow = false) {
        if (!backupCoordinator || pickerOpen) return;
        if (backupCoordinator.busy) { if (retryNow) pendingBackupWake = true; return; }
        void backupCoordinator.tick({ retryNow });
    }
    function backupDate(value) {
        return value ? new Date(value).toLocaleString('ru-RU') : 'ещё нет';
    }
    function setupBackup(userKey) {
        if (backupCoordinator) backupCoordinator.dispose();
        backupCoordinator = null; pickerOpen = false; pendingBackupWake = false;
        if (backupTimer !== null) { clearInterval(backupTimer); backupTimer = null; }
        const supported = Boolean(B && window.isSecureContext && typeof window.showDirectoryPicker === 'function' &&
            window.indexedDB && window.navigator?.locks && typeof crypto.randomUUID === 'function' && crypto.subtle && typeof TextEncoder === 'function');
        const choose = $('backupChoose'), permit = $('backupPermit'), now = $('backupNow'), stop = $('backupStop');
        choose.disabled = true; permit.disabled = true; now.disabled = true; now.textContent = 'Скопировать сейчас'; stop.disabled = true;
        $('backupLast').textContent = ''; $('backupError').classList.add('hidden');
        $('backupStatus').dataset.kind = supported ? 'loading' : 'offline';
        const initial = supported ? (userKey ? 'Проверяем настройки папки…' : 'Войдите для настройки резервирования.') :
            'Этот браузер не поддерживает запись в выбранную папку, необходимую для автокопирования. Скачивайте JSON вручную или используйте поддерживаемый настольный браузер.';
        $('backupStatus').textContent = initial; $('backupIncomeStatus').textContent = initial;
        if (!supported || !userKey) return;
        const scope = (preview ? 'demo:' : 'calendar:') + userKey;
        const coordinator = B.createCoordinator({
            store: B.createIDBStore(window.indexedDB, scope),
            lock: callback => window.navigator.locks.request('scaleastay-backup:' + scope, callback),
            source: preview ? 'demo' : 'calendar',
            now: () => new Date(), uuid: () => crypto.randomUUID(), isReady: readyForBackup,
            async readFresh() {
                const currentAdapter = adapter, epoch = connectionEpoch, session = generation;
                if (!currentAdapter?.readFresh || !readyForBackup()) throw Object.assign(new Error('Снимок пока недоступен.'), { code: 'backup/offline' });
                const fresh = await currentAdapter.readFresh();
                const guard = () => adapter === currentAdapter && generation === session && connectionEpoch === epoch && canContinueBackup() &&
                    (typeof fresh.isCurrent !== 'function' || fresh.isCurrent());
                return { data: fresh.data, isCurrent: guard };
            },
            onStatus({ record, permission, busy, localError, ready }) {
                const configured = Boolean(record.handle);
                const pending = record.pendingCompletion;
                const warning = record.lastWarning;
                const failure = localError || record.lastError?.message;
                const last = record.lastSuccess;
                const status = busy ? 'Проверяем / создаём копию…' : pending ? 'Исход предыдущей копии неизвестен · проверьте оба файла в папке «' + (pending.details.folder || 'ранее выбранная') + '».' : !configured ? 'Автокопирование не настроено.' :
                    permission !== 'granted' ? 'Доступ к папке не предоставлен. Возобновите разрешение.' :
                    !ready ? 'Папка выбрана · ждём подтверждённого подключения.' : 'Автокопирование включено · ' + (record.handle.name || 'выбранная папка');
                $('backupStatus').textContent = status;
                $('backupStatus').dataset.kind = busy ? 'loading' : pending ? 'offline' : failure ? 'error' : configured && permission === 'granted' && ready ? 'ready' : 'offline';
                const details = last ? 'Последняя проверенная копия: ' + backupDate(last.at) + ' · ' + last.filename + (last.proofFilename ? ' + ' + last.proofFilename : '') + (last.folder ? ' · папка «' + last.folder + '»' : '') + ' · ' + last.bookingCount + ' броней' : 'Последняя проверенная копия: ещё нет.';
                $('backupLast').textContent = details + (warning ? ' Внимание: ' + warning : '');
                $('backupError').dataset.kind = pending ? 'offline' : 'error';
                $('backupError').textContent = failure ? (record.lastError ? backupDate(record.lastError.at) + ' · ' : backupDate(new Date().toISOString()) + ' · ') + failure : '';
                $('backupError').classList.toggle('hidden', !failure);
                $('backupIncomeStatus').textContent = status + ' ' + (last ? 'Последняя: ' + backupDate(last.at) + '.' : 'Копий ещё нет.') + (failure ? (pending ? ' Требуется проверка: ' : ' Ошибка: ') + failure : '') + (warning ? ' Внимание: ' + warning : '');
                choose.disabled = busy; permit.disabled = busy || (!configured && !pending) || permission === 'granted';
                now.textContent = pending ? 'Проверить исход копии' : 'Скопировать сейчас';
                now.disabled = busy || (!pending && (!configured || permission !== 'granted' || !ready));
                stop.disabled = busy || !configured;
                if (!busy && pendingBackupWake) { pendingBackupWake = false; Promise.resolve().then(() => kickBackup(true)); }
            }
        });
        backupCoordinator = coordinator;
        choose.onclick = async () => {
            if (pickerOpen) return;
            pickerOpen = true; choose.disabled = true;
            try {
                const handle = await window.showDirectoryPicker({ mode: 'readwrite', id: preview ? 'scalea-demo' : 'scalea-calendar' });
                if (backupCoordinator === coordinator) await coordinator.choose(handle);
            } catch (e) {
                if (backupCoordinator !== coordinator || e?.name === 'AbortError') return;
                const message = B.errorText(e);
                $('backupError').textContent = backupDate(new Date().toISOString()) + ' · ' + message; $('backupError').classList.remove('hidden');
            } finally { if (backupCoordinator === coordinator) { pickerOpen = false; choose.disabled = false; } }
        };
        permit.onclick = async () => { if (pickerOpen) return; pickerOpen = true; permit.disabled = true; try { await coordinator.resume(); } finally { if (backupCoordinator === coordinator) pickerOpen = false; } };
        now.onclick = () => coordinator.tick({ force: true });
        stop.onclick = () => coordinator.disable();
        void coordinator.refresh().then(() => { if (backupCoordinator === coordinator && readyForBackup()) kickBackup(true); });
        backupTimer = setInterval(() => kickBackup(), 60000);
    }
    function refreshIncomeDay() {
        const today = D.todayStr();
        if (state.currentView === 'income' && today !== incomeRenderedDay) renderIncome(today);
    }
    // Runs even when automatic backups are disabled or unsupported. Only the
    // date is checked each second; the report is recalculated on a new local day.
    if (typeof window.setInterval === 'function') window.setInterval(refreshIncomeDay, 1000);
    window.addEventListener('focus', () => { refreshIncomeDay(); kickBackup(true); });
    window.addEventListener('pageshow', () => { refreshIncomeDay(); kickBackup(true); });
    window.addEventListener('online', () => { connectionEpoch++; kickBackup(true); });
    window.addEventListener('offline', () => { connectionEpoch++; kickBackup(); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { refreshIncomeDay(); kickBackup(true); } });
    window.downloadBackup = () => {
        if (!loaded || saving) { showError('Сначала дождитесь загрузки и завершения сохранения.'); return; }
        const exported = B.makeExport(state.data, new Date(), preview ? 'demo' : 'calendar', false, online);
        const blob = new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' });
        try { B.assertSize(blob.size); } catch (error) { showError(B.errorText(error)); return; }
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url; link.download = `scaleastay_${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    window.uploadBackup = async input => {
        const files = Array.from(input.files || []);
        if (!files.length) return;
        const session = generation, sourceAdapter = adapter, ticket = ++importSequence;
        const restoreTariffs = $('restoreTariffs').checked === true;
        const isCurrent = () => authStillCurrent() && generation === session && adapter === sourceAdapter && importSequence === ticket;
        const assertCurrent = () => {
            if (!isCurrent()) throw Object.assign(new Error('Сеанс импорта изменился.'), { code: 'backup/import-session' });
        };
        clearError(); renderSync();
        try {
            if (!canWrite()) { showError('Дождитесь загрузки календаря и подтверждённого подключения.'); return; }
            const prepared = await B.prepareRecoveryFiles(files, assertCurrent);
            assertCurrent();
            if (!canWrite()) { showError('Календарь больше не готов к записи. Выберите файл ещё раз после подключения.'); return; }
            const years = restoreTariffs ? Object.keys(prepared.tariffsByYear || {}).sort() : [];
            const tariffMessage = restoreTariffs ? (years.length ?
                ' Восстановить также сохранённые таблицы: ' + years.join(', ') + '. Отсутствующие таблицы добавятся, уже заданные отличающиеся тарифы не будут заменены.' :
                ' В этом файле нет сохранённых годовых таблиц; текущие тарифы сохранятся.') : ' Существующие тарифы сохранятся.';
            if (!confirm(`Добавить брони из копии (${prepared.bookings.length})?${tariffMessage} При конфликте весь импорт будет отменён.`)) return;
            assertCurrent();
            if (!canWrite()) { showError('Календарь больше не готов к записи. Импорт отменён.'); return; }
            const operation = { type: 'import', bookings: prepared.bookings };
            if (years.length) operation.tariffsByYear = prepared.tariffsByYear;
            if (await runOperation(operation) && isCurrent()) {
                $('syncBanner').textContent = years.length ? 'Брони и выбранные годовые таблицы восстановлены. Существующие записи сохранены.' :
                    'Брони из копии проверены и сохранены. Существующие записи и тарифы сохранены.';
                toggleMobileView('calendar');
            }
        } catch (error) {
            if (!isCurrent()) return; // never report or apply an older session's file in a new account
            showError(error instanceof SyntaxError ? 'Файл содержит некорректный JSON. Данные не изменены.' :
                error?.code?.startsWith?.('backup/') ? B.errorText(error) : error);
        } finally { if (importSequence === ticket) { input.value = ''; $('restoreTariffs').checked=false; } }
    };

    function reportIncome(today) {
        return I.getReport(state.data, incomeSelection.year, incomeSelection.month, today);
    }
    function renderIncome(today = D.todayStr()) {
        incomeRenderedDay = today;
        if (!I) return;
        const valid = Number.isInteger(incomeSelection.year) && incomeSelection.year >= 1 && incomeSelection.year <= 9999 &&
            Number.isInteger(incomeSelection.month) && incomeSelection.month >= 0 && incomeSelection.month <= 12;
        const usable = loaded && !readError && valid;
        $('incomeReport').classList.toggle('hidden', !usable);
        $('incomeCsv').disabled = !usable || !online || awaitingSubscription;
        const notice = $('incomeStatus');
        notice.classList.toggle('hidden', usable && online && !saving && !backupReading && !awaitingSubscription);
        notice.dataset.kind = !valid || readError ? 'error' : !online ? 'offline' : 'loading';
        notice.textContent = !valid ? 'Укажите год от 1 до 9999.' : readError ? 'Не удалось получить данные. Отчёт скрыт до восстановления доступа.' :
            !loaded ? 'Ждём загрузки календаря.' : !online ? 'Нет связи. Показана последняя загруженная копия; CSV отключён до подключения.' :
            saving ? 'Показаны подтверждённые ранее сведения; новое изменение ещё не сохранено.' : backupReading ? 'Выполняется отдельное чтение для резервной копии.' : awaitingSubscription ? 'Ждём обновление подписки; показаны прежние сведения.' : '';
        if (!usable) {
            for (const id of ['incomeStayRows', 'incomeCashRows', 'incomeUndatedRows', 'incomeBalanceRows', 'incomeQuestionRows']) $(id).innerHTML = '';
            return;
        }
        let report;
        try { report = reportIncome(today); } catch {
            $('incomeReport').classList.add('hidden'); $('incomeCsv').disabled = true;
            notice.textContent = 'Не удалось рассчитать отчёт: проверьте данные и период.';
            notice.dataset.kind = 'error'; notice.classList.remove('hidden'); return;
        }
        const money = D.formatMoney, nights = n => n + ' ночей';
        const update = (id, value) => { $(id).textContent = value; };
        update('incomeStayTotal', money(report.stay.totalCents));
        update('incomeStayNights', nights(report.stay.pastNights + report.stay.futureNights));
        update('incomePast', money(report.stay.pastCents)); update('incomePastNights', nights(report.stay.pastNights));
        update('incomeFuture', money(report.stay.futureCents)); update('incomeFutureNights', nights(report.stay.futureNights));
        update('incomeCash', money(report.receipts.totalCents));
        update('incomeCashSplit', 'Залоги: ' + money(report.receipts.advanceCents) + ' · Доплаты: ' + money(report.receipts.laterCents));
        update('incomeUndated', money(report.undated.totalCents));
        update('incomeBalance', money(report.balances.totalCents)); update('incomeKnown', 'Броней с известной оплатой: ' + report.balances.knownCount);
        update('incomeUnknown', String(report.questions.length));
        const row = (item, detail, amount) => '<div class="income-row"><div><button type="button" class="ss-button" data-income-booking="' + escapeHtml(item.id) +
            '"><strong>' + escapeHtml(item.guest) + '</strong><small>' + escapeHtml(dateLabel(item.checkIn) + ' — ' + dateLabel(item.checkOut)) +
            '</small><small>' + escapeHtml(detail) + '</small></button></div>' + (amount === null ? '' : '<b>' + escapeHtml(money(amount)) + '</b>') + '</div>';
        const show = (id, entries, describe, amount, empty = 'Нет записей за выбранный период.') => {
            $(id).innerHTML = entries.length ? entries.map(item => row(item, describe(item), amount(item))).join('') : '<p class="ss-help">' + empty + '</p>';
        };
        const kind = entry => entry.kind === 'advance' ? 'Залог' : 'Доплата';
        show('incomeStayRows', report.stay.rows, r => 'Прожито: ' + r.pastNights + ' · Предстоит: ' + r.futureNights, r => r.totalCents);
        show('incomeCashRows', report.receipts.rows, r => kind(r) + ' · ' + dateLabel(r.receivedOn), r => r.amountCents);
        show('incomeUndatedRows', report.undated.rows, r => kind(r) + ' · Дата неизвестна', r => r.amountCents);
        show('incomeBalanceRows', report.balances.rows, () => 'Остаток за всю бронь', r => r.amountCents, 'Нет положительных известных остатков.');
        show('incomeQuestionRows', report.questions, r => r.reason + (r.receivedOn ? ' · ' + dateLabel(r.receivedOn) : ''), () => null, 'Нет записей на уточнение.');
        return report;
    }
    $('incomeYear').value = String(incomeSelection.year);
    $('incomeMonth').value = String(incomeSelection.month);
    $('incomeYear').addEventListener('input', () => { incomeSelection.year = Number($('incomeYear').value); renderIncome(); });
    $('incomeMonth').addEventListener('change', () => { incomeSelection.month = Number($('incomeMonth').value); renderIncome(); });
    $('incomeToday').onclick = () => {
        const now = new Date(); incomeSelection = { year: now.getFullYear(), month: now.getMonth() + 1 };
        $('incomeYear').value = String(incomeSelection.year); $('incomeMonth').value = String(incomeSelection.month); renderIncome();
    };
    $('incomeReport').addEventListener('click', event => {
        const target = event.target.closest('[data-income-booking]');
        if (target && loaded && !readError) openDeleteModal(target.dataset.incomeBooking);
    });
    $('incomeCsv').onclick = () => {
        if (!I || !loaded || !online || readError || awaitingSubscription) return;
        try {
            const report = renderIncome(D.todayStr());
            if (!report) return;
            const url = URL.createObjectURL(new Blob([I.csv(report)], { type: 'text/csv;charset=utf-8' }));
            const link = document.createElement('a'); link.href = url; link.download = 'scaleastay-income-' + report.prefix + '.csv';
            document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch { showError('Не удалось сформировать CSV. Проверьте период и данные.'); }
    };
    function tariffValues() { return Array.from({length:12},(_,i)=>$('tariffMonth'+(i+1)).value); }
    function tariffStrings(cents) { return cents.map(value=>value===null?'':(value/100).toFixed(2)); }
    function tariffDirty() { return tariffDraft && JSON.stringify(tariffValues())!==JSON.stringify(tariffStrings(tariffDraft.base)); }
    function renderTariffControls() {
        if (!tariffDraft) return;
        $('saveTariffsBtn').disabled=!canWrite();
        $('copyPreviousTariffsBtn').disabled=saving||tariffDraft.year<=2027;
        $('tariffYear').disabled=saving;
        for(let i=1;i<=12;i++) $('tariffMonth'+i).disabled=saving;
    }
    function loadTariffDraft(year) {
        const base=D.getYearTariffs(state.data,year);
        tariffDraft={year,base};
        $('tariffYear').value=String(year);
        tariffStrings(base).forEach((value,i)=>{const field=$('tariffMonth'+(i+1));field.value=value;field.setAttribute('aria-invalid','false');});
        $('tariffStatus').textContent='Только новые расчёты. Сохранённые брони не изменятся.';
        renderTariffControls();
    }
    function openTariffEditor(year,returnView='more',month=0) {
        if (tariffDirty() && !confirm('Есть несохранённые тарифы. Отменить изменения?')) return;
        toggleMobileView('prices');
        tariffReturn=returnView; loadTariffDraft(year);
        if(month) $('tariffMonth'+month).focus();
    }
    $('tariffYear').addEventListener('change',()=>{
        if (!tariffDraft) return;
        const year=Number($('tariffYear').value);
        if (!Number.isInteger(year)||year<2027||year>9999) { $('tariffStatus').textContent='Укажите год от 2027 до 9999.';$('tariffYear').value=String(tariffDraft.year);return; }
        if(tariffDirty()&&!confirm('Отменить несохранённые тарифы и перейти к другому году?')) { $('tariffYear').value=String(tariffDraft.year);return; }
        loadTariffDraft(year);
    });
    for(let i=1;i<=12;i++) $('tariffMonth'+i).addEventListener('input',()=>{
        $('tariffMonth'+i).setAttribute('aria-invalid','false');
        $('tariffStatus').textContent='Есть несохранённые изменения.';
    });
    $('copyPreviousTariffsBtn').onclick=()=>{
        if(!tariffDraft||saving||tariffDraft.year<=2027) return;
        const previous=D.getYearTariffs(state.data,tariffDraft.year-1);
        if(previous.every(value=>value===null)) {
            $('tariffStatus').textContent='В предыдущем году нет заданных ставок. Черновик не изменён.';return;
        }
        if(tariffValues().some(value=>value.trim())&&!confirm('Заменить поля черновика значениями предыдущего года? Сохранённые тарифы не изменятся до явного сохранения.')) return;
        tariffStrings(previous).forEach((value,i)=>{const field=$('tariffMonth'+(i+1));field.value=value;field.setAttribute('aria-invalid','false');});
        $('tariffStatus').textContent='Тарифы '+(tariffDraft.year-1)+' года скопированы только в черновик. Проверьте цены и нажмите «Сохранить тарифы», если согласны.';
    };
    $('cancelTariffsBtn').onclick=()=>{if(tariffDraft&&!saving) loadTariffDraft(tariffDraft.year);};
    const returnFromTariffs=()=>{if(!saving) toggleMobileView(tariffReturn);};
    $('tariffBackBtn').onclick=returnFromTariffs; $('tariffBackTop').onclick=returnFromTariffs;
    $('saveTariffsBtn').onclick=async()=>{
        if(!tariffDraft||!canWrite()) return;
        const {year,base}=tariffDraft;
        let record;
        try { record=D.tariffRecord(tariffValues()); }
        catch(error) {
            $('tariffStatus').textContent=messageFor(error);
            if(error.month) {const field=$('tariffMonth'+error.month);field.setAttribute('aria-invalid','true');field.focus();}
            return;
        }
        if (base.some((value,i)=>value!==null && !$('tariffMonth'+(i+1)).value.trim()) &&
            !confirm('Удалить указанные пустые тарифы выбранного года? Новые расчёты этих месяцев будут недоступны.')) return;
        $('tariffStatus').textContent='Сохраняем тарифы…';
        if(await runOperation({type:'setTariffs',year,expected:base,record})) {
            loadTariffDraft(year); $('tariffStatus').textContent='Тарифы сохранены.'; calculateTotal();
        } else $('tariffStatus').textContent='Не подтверждено. Черновик сохранён. При конфликте нажмите «Отменить изменения», чтобы загрузить подтверждённые ставки, затем повторите.';
    };

    function conflictDescription(booking,fields) {
        const lines=[];
        if(fields.includes('stay')) lines.push(`Заезд: ${dateLabel(booking.checkIn)} · выезд: ${dateLabel(booking.checkOut)} · ${D.getNights(booking.checkIn,booking.checkOut)} (ночей)`);
        if(fields.includes('advancePayment')) {
            try {
                const a=D.getAdvancePayment(booking);
                lines.push(a.status==='received' ? 'Залог получен: '+(a.amountCents===null?'сумма неизвестна':D.formatMoney(a.amountCents))+(a.receivedOn?' · '+dateLabel(a.receivedOn):' · дата не указана') : a.status==='not_received'?'Залог не получен':'Залог не отмечен');
            } catch { lines.push('Залог: непригодная сумма'); }
        }
        const labels={guest:'Имя',phone:'Телефон',notes:'Заметки',guestCount:'Гости',arrivalTime:'Время заезда',departureTime:'Время выезда',cleaningStatus:'Уборка',inquirySource:'Источник'};
        fields.filter(key=>!['stay','advancePayment'].includes(key)).forEach(key=>lines.push((labels[key]||key)+': '+(booking[key]??'не указано')));
        try { const pay=D.getPaymentSummary(booking);lines.push('Согласовано: '+D.formatMoney(D.getBookingTotalCents(booking))+' · Получено: '+(pay.known?D.formatMoney(pay.receivedCents):'неизвестно')+' · Остаток: '+(pay.known?D.formatMoney(pay.remainingCents):'неизвестно')); } catch {lines.push('Проверьте совместимость суммы и оплат.');}
        return lines.join('\n');
    }
    function showConflict(operation,info) {
        if(!conflictDraft) conflictFocus=document.activeElement;
        $('appContainer').inert=true; $('deleteModal').inert=true;
        conflictDraft={operation,info};
        $('conflictServer').checked=false;$('conflictDraft').checked=false;
        $('conflictServerText').textContent=conflictDescription(info.server,info.fields);
        $('conflictDraftText').textContent=conflictDescription(info.draft,info.fields);
        $('conflictServerError').textContent=info.serverError||'';$('conflictDraftError').textContent=info.draftError||'';
        $('conflictModal').classList.remove('hidden'); $('conflictTitle').focus(); renderConflictControls();
    }
    function renderConflictControls() {
        if(!conflictDraft) return;
        const {operation,info}=conflictDraft;
        const exists=state.data.bookings.some(b=>b.id===operation.id);
        $('conflictServer').disabled=!!info.serverError;$('conflictDraft').disabled=!!info.draftError;
        const choice=$('conflictServer').checked?'server':$('conflictDraft').checked?'draft':null;
        $('confirmConflictBtn').disabled=!exists||!canWrite()||!choice||!!info[choice+'Error'];
        $('cancelConflictBtn').disabled=saving;
        $('conflictStatus').textContent=!exists?'Бронь уже удалена. Изменения не будут сохранены.':saving?'Сохраняем…':!online?'Нет связи. Выбор не подтверждён.':'Выберите и подтвердите один вариант.';
    }
    function closeConflict() {
        conflictDraft=null;$('conflictModal').classList.add('hidden');$('appContainer').inert=false;$('deleteModal').inert=false;conflictFocus?.focus?.();conflictFocus=null;
    }
    ['conflictServer','conflictDraft'].forEach(id=>$(id).addEventListener('change',renderConflictControls));
    $('cancelConflictBtn').onclick=()=>{if(!saving) closeConflict();};
    $('confirmConflictBtn').onclick=async()=>{
        if(!conflictDraft||!canWrite()) return;
        const {operation,info}=conflictDraft;
        const choice=$('conflictServer').checked?'server':$('conflictDraft').checked?'draft':null;
        if(!choice||info[choice+'Error']) return;
        if(await runOperation(D.conflictResolution(operation,info,choice))) {
            closeConflict();advanceDirty=false; resetForm(); toggleMobileView('bookings');openDeleteModal(operation.id);
        }
    };
    $('conflictModal').addEventListener('keydown',event=>{
        if(event.key==='Escape'&&!saving){event.preventDefault();closeConflict();}
        if(event.key==='Tab') {
            const controls=[...$('conflictModal').querySelectorAll('input,button')].filter(el=>!el.disabled);
            if(!controls.length)return;
            if(event.shiftKey&&(document.activeElement===controls[0]||!controls.includes(document.activeElement))){event.preventDefault();controls.at(-1).focus();}
            else if(!event.shiftKey&&document.activeElement===controls.at(-1)){event.preventDefault();controls[0].focus();}
        }
    });

    window.toggleMobileView = view => {
        if(state.currentView==='prices'&&view!=='prices') {
            if(saving||(tariffDirty()&&!confirm('Отменить несохранённые тарифы?'))) return;
            tariffDraft=null;
        }
        ['navCal', 'navBookings', 'navAdd', 'navIncome', 'navMore'].forEach(id => { $(id).classList.remove('is-active'); $(id).removeAttribute?.('aria-current'); });
        ['sidebarPanel', 'calendarView', 'bookingsView', 'incomeView', 'moreView'].forEach(id => $(id).classList.add('hidden'));
        ['mobilePricesModal', 'mobileDataModal'].forEach(id => { $(id).classList.add('hidden'); $(id).classList.remove('flex'); });
        const views = { calendar: ['calendarView', 'navCal'], bookings: ['bookingsView', 'navBookings'], add: ['sidebarPanel', 'navAdd'], income: ['incomeView', 'navIncome'], more: ['moreView', 'navMore'] };
        if (views[view]) {
            const [panel, nav] = views[view]; $(panel).classList.remove('hidden'); $(nav).classList.add('is-active'); $(nav).setAttribute?.('aria-current', 'page'); state.currentView = view;
        }
        else if (view === 'prices') { state.currentView='prices'; $('mobilePricesModal').classList.remove('hidden'); $('mobilePricesModal').classList.add('flex'); $('navMore').classList.add('is-active'); if(!tariffDraft){tariffReturn='more';loadTariffDraft(Math.max(2027,state.currentDate.getFullYear()));} }
        else if (view === 'data') { $('mobileDataModal').classList.remove('hidden'); $('mobileDataModal').classList.add('flex'); $('navMore').classList.add('is-active'); }
        if (view === 'bookings') renderBookingsList();
        if (view === 'income') renderIncome();
        if (view === 'add') calculateTotal();
    };
    window.startNewBooking = () => { if (!saving) { resetForm(); clearError(); toggleMobileView('add'); } };
    function createDiv(cls) { const div = document.createElement('div'); div.className = cls; return div; }
    const sourceLabels = { unknown: 'Не указан', website: 'Сайт', social: 'Соцсети', referral: 'Рекомендация', repeat: 'Повторный гость' };
    const cleaningLabels = { unknown: 'Не отмечено', needed: 'Нужна', scheduled: 'Назначена', ready: 'Готово' };
    const dateLabel = value => value ? value.split('-').reverse().join('.') : 'Не указано';
    function paymentLabel(booking) {
        if (isComplimentaryStay(booking)) return 'Без оплаты';
        const summary = D.getPaymentSummary(booking);
        return !summary.known ? 'Оплата не отмечена' : summary.fullyPaid ? 'Оплачено полностью' : 'Доплата ' + D.formatMoney(summary.remainingCents);
    }
    function renderBookingsList() {
        const query = $('bookingSearch').value.trim().toLocaleLowerCase('ru');
        const digits = query.replace(/\D/g, '');
        const filter = $('bookingFilter').value || 'all', source = $('bookingSourceFilter').value || 'all', sort = $('bookingSort').value || 'arrival';
        const rows = state.data.bookings.filter(booking => {
            const summary = D.getPaymentSummary(booking), advance = D.getAdvancePayment(booking);
            const searchable = `${booking.guest || ''} ${booking.phone || ''}`.toLocaleLowerCase('ru');
            if (query && !searchable.includes(query) && !(digits.length >= 3 && String(booking.phone || '').replace(/\D/g, '').includes(digits))) return false;
            if (source !== 'all' && (booking.inquirySource || 'unknown') !== source) return false;
            return filter === 'all' || (filter === 'upcoming' && booking.checkOut >= D.todayStr()) ||
                (filter === 'deposit' && !isComplimentaryStay(booking) && !summary.fullyPaid && advance.status === 'not_received') || (filter === 'balance' && summary.known && summary.remainingCents > 0) ||
                (filter === 'paid' && !isComplimentaryStay(booking) && summary.fullyPaid) || (filter === 'unknown' && !summary.known);
        });
        rows.sort((a, b) => {
            let result = 0;
            if (sort === 'balance') {
                const left = D.getPaymentSummary(a).remainingCents, right = D.getPaymentSummary(b).remainingCents;
                result = (right === null ? -1 : right) - (left === null ? -1 : left);
            } else if (sort === 'total') result = D.getBookingTotalCents(b) - D.getBookingTotalCents(a);
            else if (sort === 'guest') result = String(a.guest || '').localeCompare(String(b.guest || ''), 'ru');
            return result || a.checkIn.localeCompare(b.checkIn) || a.id.localeCompare(b.id);
        });
        $('bookingListCount').textContent = `Найдено ${rows.length} из ${state.data.bookings.length}`;
        const unknown = rows.filter(booking => !D.getPaymentSummary(booking).known).length;
        const balance = rows.reduce((sum, booking) => sum + (D.getPaymentSummary(booking).remainingCents || 0), 0);
        $('listSummary').textContent = rows.length ? `Осталось получить по отмеченным оплатам: ${D.formatMoney(balance)}${unknown ? ` · Оплата не уточнена: ${unknown}` : ''}` : '';
        $('bookingList').innerHTML = rows.length ? rows.map(booking => {
            const summary = D.getPaymentSummary(booking), advance = D.getAdvancePayment(booking);
            const advanceText = advanceLabel(booking);
            return `<button type="button" class="ss-card booking-list-card" data-booking-id="${escapeHtml(booking.id)}">
                <span class="ss-row"><strong>${escapeHtml(booking.guest || 'Гость')}</strong><span class="ss-amount">${D.formatMoney(D.getBookingTotalCents(booking))}</span></span>
                <span class="ss-muted">${dateLabel(booking.checkIn)} → ${dateLabel(booking.checkOut)} · ${D.getNights(booking.checkIn, booking.checkOut)} ночей</span>
                <span class="ss-row"><span class="ss-pill ${summary.fullyPaid ? 'ss-good' : summary.known ? 'ss-warn' : ''}">${paymentLabel(booking)}</span><span class="ss-muted">${escapeHtml(sourceLabels[booking.inquirySource] || sourceLabels.unknown)}</span></span>
                ${advanceText || booking.guestCount ? `<span class="ss-row">${advanceText ? `<span class="${isComplimentaryStay(booking) ? 'ss-muted' : advance.status === 'received' ? 'ss-good' : advance.status === 'not_received' ? 'ss-warn' : 'ss-muted'}">${advanceText}</span>` : ''}${booking.guestCount ? `<span class="ss-muted">Гостей: ${booking.guestCount}</span>` : ''}</span>` : ''}
                <span class="ss-muted">${summary.known ? `Получено ${D.formatMoney(summary.receivedCents)}` : summary.recordedCents ? `Отмечено поступлений ${D.formatMoney(summary.recordedCents)} · остаток неизвестен` : 'Сведения об оплате ещё не внесены'}</span>
            </button>`;
        }).join('') : '<div class="ss-empty">Брони не найдены. Измените поиск или фильтры.</div>';
    }
    window.renderBookingsList = renderBookingsList;
    ['bookingSearch', 'bookingFilter', 'bookingSort', 'bookingSourceFilter'].forEach(id => $(id).addEventListener(id === 'bookingSearch' ? 'input' : 'change', renderBookingsList));
    ['bookingList', 'upcomingBlock'].forEach(id => $(id).addEventListener('click', event => {
        const target = event.target.closest('[data-booking-id]');
        if (target) openDeleteModal(target.dataset.bookingId);
    }));
    function renderUpcoming() {
        const today = D.todayStr();
        const arrivals = state.data.bookings.filter(booking => booking.checkIn >= today).sort((a, b) => a.checkIn.localeCompare(b.checkIn));
        const departures = state.data.bookings.filter(booking => booking.checkOut >= today).sort((a, b) => a.checkOut.localeCompare(b.checkOut));
        const cleaning = departures.find(booking => booking.cleaningStatus !== 'ready');
        const items = [
            { label: 'Ближайший заезд', booking: arrivals[0], field: 'checkIn', time: 'arrivalTime' },
            { label: 'Ближайший выезд', booking: departures[0], field: 'checkOut', time: 'departureTime' },
            { label: 'Подготовка квартиры', booking: cleaning, field: 'checkOut', cleaning: true }
        ];
        $('upcomingBlock').innerHTML = items.map(item => item.booking ? `<button type="button" class="ss-card upcoming-card" data-booking-id="${escapeHtml(item.booking.id)}"><span class="ss-muted">${item.label}</span><strong>${dateLabel(item.booking[item.field])}${item.time && item.booking[item.time] ? ` · ${item.booking[item.time]}` : ''}</strong><span>${escapeHtml(item.booking.guest || 'Гость')}</span>${item.cleaning ? `<span class="ss-pill">Уборка: ${cleaningLabels[item.booking.cleaningStatus] || cleaningLabels.unknown}</span>` : ''}</button>` : `<div class="ss-card upcoming-card"><span class="ss-muted">${item.label}</span><span>Пока нет записей</span></div>`).join('');
    }
    function render() {
        const year = state.currentDate.getFullYear(), month = state.currentDate.getMonth();
        $('displayMonth').textContent = D.monthNames[month]; $('displayYear').textContent = year;
        const grid = $('calendarGrid'); grid.innerHTML = '';
        const first = new Date(year, month, 1).getDay(), days = new Date(year, month + 1, 0).getDate();
        for (let i = 0; i < (first === 0 ? 6 : first - 1); i++) grid.appendChild(createDiv('day-cell bg-slate-50/20'));
        for (let day = 1; day <= days; day++) {
            const date = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
            const cell = createDiv(`day-cell p-1 relative cursor-pointer hover:bg-slate-50 transition ${date === D.todayStr() ? 'day-today' : 'bg-transparent'}`);
            cell.innerHTML = `<div class="day-num text-slate-400">${day}</div>`;
            cell.onclick = () => { if (!canWrite()) { showError('Добавление станет доступно после загрузки и подключения.'); return; } if (state.editingBooking) resetForm(); checkInInput.value = date; handleDateLogic('in'); toggleMobileView('add'); };
            state.data.bookings.forEach(booking => {
                if (date < booking.checkIn || date > booking.checkOut) return;
                const bar = createDiv('booking-bar');
                bar.onclick = event => { event.stopPropagation(); openDeleteModal(booking.id); };
                const payment = D.getAdvancePayment(booking);
                bar.title = `${booking.guest || 'Гость'} · ${advanceLabel(booking) || paymentLabel(booking)}`;
                const marker = isComplimentaryStay(booking) ? '' : payment.status === 'received' ? '✓' : payment.status === 'not_received' && !D.getPaymentSummary(booking).fullyPaid ? '⏳' : '';
                const lastNight = D.addDays(booking.checkOut, -1), label = `${marker ? `<span class="shrink-0 pl-1" aria-label="${advanceLabel(booking)}">${marker}</span>` : ''}<span class="truncate px-1">${escapeHtml(booking.guest || 'Гость')}${booking.notes ? ' 📝' : ''} (${D.formatMoney(D.getBookingTotalCents(booking))})</span>`;
                if (date === booking.checkOut) { bar.classList.add('booking-checkout'); bar.textContent = '← Выезд'; }
                else if (date === booking.checkIn) { bar.classList.add('booking-start'); if (lastNight === date) bar.style.borderRadius = '6px'; bar.innerHTML = label; }
                else if (date === lastNight) { bar.classList.add('booking-end'); bar.innerHTML = '&nbsp;'; }
                else { bar.classList.add('booking-mid'); bar.innerHTML = '&nbsp;'; }
                if (day === 1 && date > booking.checkIn && date < booking.checkOut) {
                    bar.innerHTML = label;
                    bar.classList.add('booking-visible-continuation');
                }
                cell.appendChild(bar);
            });
            grid.appendChild(cell);
        }
        updateStats(); renderPricesList('desktopPricesList'); renderBookingsList(); renderUpcoming();
    }
    function updateStats() {
        const year = state.currentDate.getFullYear(), month = state.currentDate.getMonth();
        let income = 0, yearIncome = 0, occupied = 0;
        state.data.bookings.forEach(booking => {
            const nights = D.getNights(booking.checkIn, booking.checkOut);
            for (let i = 0; i < nights; i++) {
                const date = D.addDays(booking.checkIn, i), [y, m] = date.split('-').map(Number);
                if (y === year) { const cents = D.getNightCents(booking, date); yearIncome += cents; if (m === month + 1) { occupied++; income += cents; } }
            }
        });
        $('statIncome').textContent = D.formatMoney(Math.round(income));
        $('statYearIncome').textContent = D.formatMoney(Math.round(yearIncome));
        $('statOccupancy').textContent = `${Math.round(occupied / new Date(year, month + 1, 0).getDate() * 100)}%`;
        $('statDays').textContent = `${occupied} ночей`;
        const cohort = state.data.bookings.filter(booking => booking.checkIn.slice(0, 7) === `${year}-${String(month + 1).padStart(2, '0')}`);
        let received = 0, remaining = 0, unknown = 0;
        cohort.forEach(booking => {
            const summary = D.getPaymentSummary(booking);
            received += summary.recordedCents;
            if (summary.known) remaining += summary.remainingCents; else unknown++;
        });
        $('statReceived').textContent = D.formatMoney(received);
        $('statRemaining').textContent = D.formatMoney(remaining);
        $('statUnknown').textContent = `${unknown} броней`;
        $('statsScope').textContent = 'Оплаты по броням с заездом в выбранном месяце. Неизвестные остатки в сумму не включены.';
    }
    function renderPricesList(id) {
        const container=$(id); if(!container)return;
        const year=Math.max(2027,state.currentDate.getFullYear()), rates=D.getYearTariffs(state.data,year);
        container.innerHTML='<p class="ss-muted">'+year+' · €/ночь</p>'+D.monthNames.map((month,index)=>`<div class="ss-row"><span>${month}</span><strong>${rates[index]===null?'Не задано':D.formatMoney(rates[index])}</strong></div>`).join('');
    }
    function renderBookingDetails(booking) {
        const nights = D.getNights(booking.checkIn, booking.checkOut);
        const preparationOpen = $('bookingPrepDetails')?.open === true;
        const phone = String(booking.phone || ''), cleanPhone = phone.replace(/\D/g, '');
        const advanceText = advanceLabel(booking);
        $('cardGuestText').value=D.guestText(booking,$('cardIncludePayments').checked===true);
        $('deleteModalInfo').innerHTML = `<div class="font-black text-xl mb-2">${escapeHtml(booking.guest || 'Гость')}</div>
            <div class="text-xs text-slate-500 mb-2">${escapeHtml(booking.checkIn)} → ${escapeHtml(booking.checkOut)}</div>
            <div class="font-bold text-blue-700 mb-4">${nights} ночей · ${D.formatMoney(D.getBookingTotalCents(booking))}</div>
            <div class="r4-breakdown"><strong>Согласованная стоимость</strong><p class="ss-muted">${priceLabel(booking)}</p>${breakdownHtml(booking)}</div>
            ${advanceText ? `<div id="modalCurrentAdvance" class="${advanceClasses(booking)}">${advanceText}</div>` : ''}
            ${cleanPhone ? `<a href="https://wa.me/${cleanPhone}" target="_blank" rel="noopener noreferrer" class="block text-sm text-emerald-700 bg-emerald-50 p-3 rounded-lg mb-2">WhatsApp · ${escapeHtml(phone)}</a>` : ''}
            <details id="bookingPrepDetails" class="optional-details"><summary><span>Гости, подготовка и заметки</span></summary><div class="optional-fields">
            <div class="ss-row ss-muted"><span>Гостей: ${booking.guestCount || 'не указано'}</span><span>${sourceLabels[booking.inquirySource] || sourceLabels.unknown}</span></div>
            <div class="ss-muted mt-2">Заезд: ${escapeHtml(booking.arrivalTime || 'время не указано')} · Выезд: ${escapeHtml(booking.departureTime || 'время не указано')}</div>
            <div class="ss-muted mt-2 mb-3">Уборка: ${cleaningLabels[booking.cleaningStatus] || cleaningLabels.unknown}</div>
            ${booking.notes ? `<div class="text-xs bg-yellow-50 p-3 rounded-lg mb-3 text-left whitespace-pre-line">${escapeHtml(booking.notes)}</div>` : ''}
            <button id="copyBookingButton" class="w-full text-xs p-3 bg-slate-50 rounded-lg">Скопировать для клининга</button></div></details>`;
        if (preparationOpen) $('bookingPrepDetails').open = true;
        $('copyBookingButton').onclick = async event => {
            try {
                await navigator.clipboard.writeText(`Бронь: ${booking.guest || 'Гость'}\nЗаезд: ${booking.checkIn} ${booking.arrivalTime || ''}\nВыезд: ${booking.checkOut} ${booking.departureTime || ''}\nНочей: ${nights}\nГостей: ${booking.guestCount || 'не указано'}\nУборка: ${cleaningLabels[booking.cleaningStatus] || cleaningLabels.unknown}\nЗаметки: ${booking.notes || 'нет'}`);
                event.target.textContent = '✓ Скопировано';
            } catch { showError('Не удалось скопировать. Проверьте разрешение браузера на буфер обмена.'); }
        };
        renderPaymentDetails(booking);
    }
    function fillAdvanceEditor(booking) {
        const payment = D.getAdvancePayment(booking);
        state.advanceBase = JSON.parse(JSON.stringify(booking.advancePayment || null));
        $('modalDepositStatus').value = payment.status;
        $('modalDepositAmount').value = payment.status === 'received' && payment.amountCents !== null ? (payment.amountCents / 100).toFixed(2) : '';
        $('modalDepositDate').value = payment.receivedOn || '';
        refreshAdvanceForm('modal', booking);
    }
    function renderPaymentDetails(booking) {
        const summary = D.getPaymentSummary(booking), advance = D.getAdvancePayment(booking);
        $('paymentSummary').innerHTML = `<div class="ss-row"><span>Стоимость проживания</span><strong class="ss-amount">${D.formatMoney(D.getBookingTotalCents(booking))}</strong></div>
            <div class="ss-row"><span>Получено всего</span><strong>${summary.known ? D.formatMoney(summary.receivedCents) : 'Не уточнено'}</strong></div>
            <div class="ss-row"><span>Осталось доплатить</span><strong>${summary.known ? D.formatMoney(summary.remainingCents) : 'Неизвестно'}</strong></div>
            <div class="ss-pill ${summary.fullyPaid ? 'ss-good' : summary.known ? 'ss-warn' : ''}">${paymentLabel(booking)}</div>`;
        const depositRow = advance.status === 'received' ? `<div class="ss-row payment-entry"><span>Залог${advance.receivedOn ? `<span class="ss-muted"> · ${dateLabel(advance.receivedOn)}</span>` : ''}</span><strong>${advance.amountCents === null ? 'Сумма не указана' : D.formatMoney(advance.amountCents)}</strong></div>` : '';
        $('paymentList').innerHTML = depositRow + summary.entries.map(payment => `<div class="payment-entry"><div class="ss-row"><span>${payment.receivedOn ? dateLabel(payment.receivedOn) : 'Дата не указана'}</span><strong>${D.formatMoney(payment.amountCents)}</strong></div>${payment.note ? `<div class="ss-muted">${escapeHtml(payment.note)}</div>` : ''}<button type="button" data-write data-remove-payment="${escapeHtml(payment.id)}" class="ss-button payment-remove">Удалить запись платежа</button></div>`).join('') || '<p class="ss-muted">Поступления ещё не отмечены.</p>';
        $('paymentBaseHint').textContent = isComplimentaryStay(booking) ? 'Бесплатное проживание: оплата и залог не требуются.' : !summary.known ? 'Уточните статус и сумму залога, чтобы добавить остальные оплаты и рассчитать остаток.' : summary.fullyPaid ? 'Проживание оплачено полностью.' : 'Внесите полученную доплату. Залог уже учтён в общей сумме.';
        $('paymentForm').classList.toggle('hidden', !summary.known || summary.fullyPaid);
    }
    window.openDeleteModal = id => {
        const booking = state.data.bookings.find(record => record.id === id);
        if (!booking) return;
        $('deleteModalError').classList.add('hidden'); $('deleteModalChanged').classList.add('hidden');
        advanceDirty = false; paymentAttempt = null; $('cardIncludePayments').checked=false; $('cardCopyStatus').textContent='';
        state.selectedBooking = JSON.parse(JSON.stringify(booking));
        $('paymentAmount').value = ''; $('paymentDate').value = ''; $('paymentNote').value = '';
        renderBookingDetails(booking); fillAdvanceEditor(booking);
        $('deleteModal').classList.remove('hidden'); renderSync();
    };
    $('advancePaymentForm').onsubmit = async event => {
        event.preventDefault();
        if (!state.selectedBooking) return;
        const booking = state.selectedBooking;
        let advancePayment;
        try { advancePayment = readAdvanceForm('modal', booking); }
        catch (error) { showError(error); return; }
        if (await runOperation({ type: 'advancePayment', id: booking.id, expectedAdvancePayment: state.advanceBase, advancePayment })) {
            advanceDirty = false; syncSelectedBooking(); renderSync();
        }
    };
    $('paymentForm').onsubmit = async event => {
        event.preventDefault();
        if (!state.selectedBooking) return;
        const booking = state.selectedBooking;
        const input = { amount: $('paymentAmount').value, receivedOn: $('paymentDate').value, note: $('paymentNote').value.trim() };
        const signature = JSON.stringify(input);
        if (!paymentAttempt || paymentAttempt.signature !== signature || paymentAttempt.bookingId !== booking.id) paymentAttempt = { signature, bookingId: booking.id, id: crypto.randomUUID() };
        let payment;
        try { payment = D.buildPayment({ id: paymentAttempt.id, ...input }, booking); }
        catch (error) { showError(error); return; }
        if (await runOperation({ type: 'addPayment', id: booking.id, payment })) {
            $('paymentAmount').value = ''; $('paymentDate').value = ''; $('paymentNote').value = ''; paymentAttempt = null;
            syncSelectedBooking(); renderSync();
        }
    };
    window.removeBookingPayment = async paymentId => {
        const booking = state.selectedBooking, payment = booking?.paymentEntries?.[paymentId];
        if (!payment || !canWrite()) return;
        if (!confirm(`Удалить запись платежа ${D.formatMoney(payment.amountCents)}? Это исправление учёта; остальные оплаты сохранятся.`)) return;
        await runOperation({ type: 'removePayment', id: booking.id, paymentId, expectedPayment: payment });
    };
    $('paymentList').addEventListener('click', event => { const target = event.target.closest('[data-remove-payment]'); if (target) removeBookingPayment(target.dataset.removePayment); });
    window.closeDeleteModal = () => { if (!saving) { $('deleteModal').classList.add('hidden'); state.selectedBooking = null; } };
    $('confirmDeleteBtn').onclick = async () => {
        if (!state.selectedBooking) return;
        const expectedBooking = state.selectedBooking;
        if (await runOperation({ type: 'delete', id: expectedBooking.id, expectedBooking })) closeDeleteModal();
    };
    function changeMonth(delta) { state.currentDate.setDate(1); state.currentDate.setMonth(state.currentDate.getMonth() + delta); render(); }
    $('prevMonth').onclick = () => changeMonth(-1); $('nextMonth').onclick = () => changeMonth(1);
    window.goToToday = () => { state.currentDate = new Date(); render(); };
    document.addEventListener('keydown', event => { if (!conflictDraft && !['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName)) { if (event.key === 'ArrowLeft') changeMonth(-1); if (event.key === 'ArrowRight') changeMonth(1); } });
    let touchStart = null;
    $('calendarView').addEventListener('touchstart', event => { touchStart = [event.touches[0].clientX, event.touches[0].clientY]; }, { passive: true });
    $('calendarView').addEventListener('touchend', event => {
        if (!touchStart) return;
        const dx = touchStart[0] - event.changedTouches[0].clientX, dy = touchStart[1] - event.changedTouches[0].clientY;
        if (Math.abs(dx) > Math.abs(dy) * 1.5 && Math.abs(dx) > 40) changeMonth(dx > 0 ? 1 : -1);
        touchStart = null;
    }, { passive: true });
    window.refreshCalculator = () => {
        if (saving || backupReading) { showError('Дождитесь окончания сохранения или чтения копии, затем обновите калькулятор.'); return; }
        if (refreshing) return;
        if (!online) { showError('Нет связи. Подключитесь к интернету и повторите обновление.'); return; }
        const hasDraft = bookingDraftFingerprint() !== bookingDraftBaseline || advanceDirty || tariffDirty() || conflictDraft ||
            ['paymentAmount', 'paymentDate', 'paymentNote'].some(id => $(id).value !== '');
        if (hasDraft && !confirm('Есть несохранённые изменения. Обновить калькулятор и отменить их?')) return;
        try {
            const url = new URL(window.location.href);
            url.searchParams.set('_refresh', String(Date.now()));
            refreshing = true; clearError(); renderSync();
            window.location.replace(url.href);
        } catch {
            refreshing = false; renderSync();
            showError('Не удалось обновить калькулятор. Повторите попытку.');
        }
    };
    window.addEventListener('beforeunload', event => { if (saving) { event.preventDefault(); event.returnValue = ''; } });
    window.logout = () => {
        if (saving || backupReading) { showError('Дождитесь окончания сохранения или чтения копии перед выходом.'); return; }
        if (preview) { showError('Это демонстрационный режим. Вход в рабочую базу здесь отключён.'); return; }
        if (confirm('Выйти из системы?')) auth.signOut().catch(showError);
    };

    render(); renderSync();
    if (preview) {
        $('loginScreen').classList.add('hidden'); $('appContainer').classList.remove('hidden'); $('previewBanner').classList.remove('hidden');
        adapter = window.createScaleaPreviewStore(D, { data: receiveData, connected: receiveConnection, error: receiveError });
        $('previewSecond').onclick = () => window.open('preview.html', '_blank', 'noopener');
        setupBackup('synthetic-preview');
        $('previewConnection').onclick = () => { const connected = adapter.toggleConnection(); $('previewConnection').textContent = connected ? 'Проверить без связи' : 'Восстановить связь'; };
        $('previewAccess').onclick = () => { const permitted = adapter.toggleAccess(); $('previewAccess').textContent = permitted ? 'Проверить ошибку доступа' : 'Восстановить доступ'; };
    } else {
        try {
            firebase.initializeApp(firebaseConfig);
            auth = firebase.auth();
            let authBusy = false;
            const recoveryStatus = $('loginRecoveryStatus'), recoveryButton = $('resetPasswordBtn'), submitButton = $('loginSubmitBtn');
            function setAuthBusy(busy, recovering = false) {
                authBusy = busy;
                [submitButton, recoveryButton, $('emailInput'), $('passwordInput')].forEach(element => { if (element) element.disabled = busy; });
                if (recoveryButton) recoveryButton.textContent = busy && recovering ? 'Отправляем…' : 'Забыли пароль?';
                if (submitButton) submitButton.textContent = busy && !recovering ? 'Входим…' : 'Войти';
            }
            function showRecoveryNotice() {
                if (!recoveryStatus) return;
                recoveryStatus.textContent = 'Если для этой почты есть учётная запись, вы получите письмо с инструкцией. Проверьте входящие и папку «Спам». Затем вернитесь сюда и войдите с новым паролем.';
                recoveryStatus.classList.remove('hidden');
            }
            setAuthBusy(false);
            auth.onAuthStateChanged(user => {
                generation++; authUid = user?.uid || null; connectionEpoch++; backupReading = false; awaitingSubscription = false; importSequence++;
                $('fileInputDesktop').value = ''; $('fileInputMobile').value = '';
                if (adapter) adapter.dispose();
                adapter = null; loaded = false; online = false; saving = false; readError = false; writeError = false;
                state.data = { bookings: [] }; state.selectedBooking = null; tariffDraft=null; $('restoreTariffs').checked=false; $('cardIncludePayments').checked=false; closeConflict(); resetForm(); clearError();
                $('cardGuestText').value=''; $('cardCopyStatus').textContent=''; $('conflictServerText').textContent='';$('conflictDraftText').textContent='';
                $('tariffYear').value='';for(let i=1;i<=12;i++) $('tariffMonth'+i).value=''; $('tariffStatus').textContent='';
                if(state.currentView==='prices') toggleMobileView('calendar');
                $('deleteModal').classList.add('hidden'); render(); renderSync();
                recoveryStatus?.classList.add('hidden');
                $('loginScreen').classList.toggle('hidden', Boolean(user)); $('appContainer').classList.toggle('hidden', !user);
                if (user) adapter = firebaseAdapter(generation);
                setupBackup(user?.uid || null);
            });
            $('loginForm').onsubmit = async event => {
                event.preventDefault();
                if (authBusy) return;
                setAuthBusy(true);
                recoveryStatus?.classList.add('hidden');
                try { await auth.signInWithEmailAndPassword($('emailInput').value.trim(), $('passwordInput').value); $('loginError').classList.add('hidden'); $('passwordInput').value = ''; }
                catch { $('loginError').textContent = 'Не удалось войти. Проверьте данные и соединение.'; $('loginError').classList.remove('hidden'); }
                finally { setAuthBusy(false); }
            };
            if (recoveryButton) recoveryButton.onclick = async () => {
                if (authBusy) return;
                $('loginError').classList.add('hidden');
                recoveryStatus?.classList.add('hidden');
                const email = $('emailInput').value.trim();
                if (!email || !$('emailInput').checkValidity()) {
                    $('loginError').textContent = 'Введите вашу электронную почту в поле выше, чтобы восстановить доступ.';
                    $('loginError').classList.remove('hidden'); $('emailInput').focus(); return;
                }
                setAuthBusy(true, true);
                try {
                    await auth.sendPasswordResetEmail(email);
                    showRecoveryNotice();
                } catch (error) {
                    if (['auth/user-not-found', 'auth/user-disabled'].includes(error?.code)) showRecoveryNotice();
                    else {
                        $('loginError').textContent = error?.code === 'auth/invalid-email' ? 'Проверьте адрес электронной почты в поле выше.'
                            : error?.code === 'auth/too-many-requests' ? 'Слишком много попыток. Подождите немного и повторите восстановление.'
                            : error?.code === 'auth/network-request-failed' ? 'Не удалось отправить запрос. Проверьте интернет и попробуйте снова.'
                            : 'Не удалось запросить восстановление доступа. Попробуйте ещё раз позже.';
                        $('loginError').classList.remove('hidden');
                    }
                } finally { setAuthBusy(false); }
            };
            $('emailInput').addEventListener('input', () => {
                if (!authBusy) { recoveryStatus?.classList.add('hidden'); $('loginError').classList.add('hidden'); }
            });
        } catch {
            ['loginSubmitBtn', 'resetPasswordBtn'].forEach(id => { if ($(id)) $(id).disabled = true; });
            $('loginError').textContent = 'Не удалось загрузить сервис входа. Проверьте интернет и обновите страницу.';
            $('loginError').classList.remove('hidden');
        }
    }
})();
