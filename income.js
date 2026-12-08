/* Read-only financial report; exact cents from the existing data model. */
(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && module.exports) module.exports = factory(require('./data.js'));
    else root.ScaleaIncome = factory(root.ScaleaData);
}(typeof globalThis !== 'undefined' ? globalThis : this, function (D) {
    'use strict';
    function getReport(data, year, month, today = D.todayStr()) {
        if (!Number.isInteger(year) || year < 1 || year > 9999 ||
            !Number.isInteger(month) || month < 0 || month > 12) throw new RangeError('Неверный период.');
        const prefix = String(year).padStart(4, '0') + (month ? '-' + String(month).padStart(2, '0') : '');
        const inPeriod = date => Boolean(date && date.startsWith(prefix + '-'));
        const first = prefix + (month ? '-01' : '-01-01');
        const last = month === 0 ? prefix + '-12-31' :
            month === 12 ? prefix + '-31' : D.addDays(String(year).padStart(4, '0') + '-' + String(month + 1).padStart(2, '0') + '-01', -1);
        const stay = { pastNights: 0, futureNights: 0, pastCents: 0, futureCents: 0, totalCents: 0, rows: [] };
        const receipts = { totalCents: 0, advanceCents: 0, laterCents: 0, rows: [] };
        const undated = { totalCents: 0, rows: [] };
        const balances = { totalCents: 0, rows: [], knownCount: 0 };
        const questions = [];
        const sum = (a, b) => { const n = a + b; if (!Number.isSafeInteger(n)) throw new RangeError('Сумма превышает точность расчёта.'); return n; };
        for (const booking of data.bookings) {
            const { id, checkIn, checkOut } = booking;
            const row = { id, guest: booking.guest || 'Гость', checkIn, checkOut };
            const overlap = checkIn <= last && checkOut > first;
            const payment = D.getPaymentSummary(booking);
            const advance = D.getAdvancePayment(booking);
            if (overlap) {
                const part = { ...row, pastNights: 0, futureNights: 0, pastCents: 0, futureCents: 0, totalCents: 0 };
                for (let day = checkIn > first ? checkIn : first; day <= last && day < checkOut; day = D.addDays(day, 1)) {
                    const key = day < today ? 'past' : 'future';
                    part[key + 'Nights']++;
                    part[key + 'Cents'] = sum(part[key + 'Cents'], D.getNightCents(booking, day));
                }
                part.totalCents = sum(part.pastCents, part.futureCents);
                for (const key of ['pastNights', 'futureNights', 'pastCents', 'futureCents', 'totalCents']) stay[key] = sum(stay[key], part[key]);
                stay.rows.push(part);
                if (payment.known) {
                    balances.knownCount++;
                    if (payment.remainingCents > 0) {
                        balances.totalCents = sum(balances.totalCents, payment.remainingCents);
                        balances.rows.push({ ...row, amountCents: payment.remainingCents });
                    }
                } else {
                    questions.push({ ...row, reason: advance.status === 'received' ? 'Залог получен, сумма неизвестна' : 'Залог / оплаты не уточнены',
                        receivedOn: advance.receivedOn, dateInPeriod: inPeriod(advance.receivedOn) });
                }
            } else if (advance.status === 'received' && advance.amountCents === null && inPeriod(advance.receivedOn)) {
                questions.push({ ...row, reason: 'Залог получен в выбранном периоде, сумма неизвестна', receivedOn: advance.receivedOn, dateInPeriod: true });
            }
            const recordReceipt = (entry, kind) => {
                const receivedOn = entry.receivedOn || null;
                const item = { ...row, receivedOn, kind, amountCents: entry.amountCents };
                if (inPeriod(receivedOn)) {
                    receipts.rows.push(item);
                    receipts.totalCents = sum(receipts.totalCents, item.amountCents);
                    const key = kind === 'advance' ? 'advanceCents' : 'laterCents';
                    receipts[key] = sum(receipts[key], item.amountCents);
                } else if (!receivedOn && overlap) {
                    undated.rows.push(item);
                    undated.totalCents = sum(undated.totalCents, item.amountCents);
                }
            };
            if (advance.status === 'received' && advance.amountCents !== null) recordReceipt(advance, 'advance');
            for (const entry of payment.entries) recordReceipt(entry, 'later');
        }
        const stayOrder = (a, b) => a.checkIn.localeCompare(b.checkIn) || a.id.localeCompare(b.id);
        stay.rows.sort(stayOrder); undated.rows.sort(stayOrder); balances.rows.sort(stayOrder); questions.sort(stayOrder);
        receipts.rows.sort((a, b) => a.receivedOn.localeCompare(b.receivedOn) || stayOrder(a, b));
        return { year, month, prefix, first, last, today, stay, receipts, undated, balances, questions };
    }
    function csv(report) {
        const rows = [['Период', 'Раздел', 'Бронь', 'Гость', 'Заезд', 'Выезд', 'Дата получения', 'Сумма EUR', 'Прожито ночей', 'Предстоящих ночей', 'Примечание']];
        const amount = n => n == null ? '' : String(Math.floor(n / 100)) + ',' + String(n % 100).padStart(2, '0');
        const add = (section, r = {}, money = null, note = '') => rows.push([
            report.prefix, section, r.id || '', r.guest || '', r.checkIn || '', r.checkOut || '', r.receivedOn || '',
            amount(money), r.pastNights ?? '', r.futureNights ?? '', note
        ]);
        add('Согласовано всего', report.stay, report.stay.totalCents, 'Только ночи периода');
        add('Прожитые ночи', {}, report.stay.pastCents, 'До ' + report.today);
        add('Предстоящие ночи', {}, report.stay.futureCents, 'С ' + report.today);
        for (const row of report.stay.rows) add('Согласованная стоимость', row, row.totalCents, 'Только ночи периода');
        add('Получено по дате · всего', {}, report.receipts.totalCents, 'Все брони, независимо от проживания');
        for (const row of report.receipts.rows) add(row.kind === 'advance' ? 'Залог' : 'Доплата', row, row.amountCents);
        add('Без даты · всего', {}, report.undated.totalCents, 'Брони с ночами периода; нельзя складывать по месяцам');
        for (const row of report.undated.rows) add(row.kind === 'advance' ? 'Залог без даты' : 'Доплата без даты', row, row.amountCents, 'Дата неизвестна');
        add('Известные остатки · всего', {}, report.balances.totalCents, 'Вся бронь с ночами периода; не сумма за месяц');
        for (const row of report.balances.rows) add('Известный остаток', row, row.amountCents, 'Вся бронь');
        for (const row of report.questions) add('Уточнить', row, null, row.reason);
        // All cells quoted. Neutralize spreadsheet formula prefixes in any text.
        const cell = v => {
            let s = String(v);
            if (/^[\s\u0000-\u001f]*[=+\-@]/.test(s) || /^[\t\r\n]/.test(s)) s = "'" + s;
            return '"' + s.replace(/"/g, '""') + '"';
        };
        return '\ufeff' + rows.map(row => row.map(cell).join(';')).join('\r\n') + '\r\n';
    }
    return Object.freeze({ getReport, csv });
}));
