const axios = require('axios');
const fs = require('fs');

// ============================================================
// НАСТРОЙКИ — вставь свой API-ключ
// ============================================================
const API_KEY = 'b59dc5fdbe144898ad81a04055da33aa'; // <- twelvedata.com (бесплатно)
const SYMBOL = 'XAU/USD';
const INTERVAL = '1min';
const RISK_PERCENT = 2.0;
const BALANCE_START = 25000;
const MONTHS_BACK = 12;

// ============================================================
// ЗАГРУЗКА ДАННЫХ С TWELVE DATA (скользящее окно по 5000 свечей)
// ============================================================
async function fetchCandles(startDate, endDate) {
    try {
        const url = `https://api.twelvedata.com/time_series` +
            `?symbol=${SYMBOL}&interval=${INTERVAL}&outputsize=5000` +
            `&start_date=${startDate}&end_date=${endDate}` +
            `&order=asc&apikey=${API_KEY}`;
        const resp = await axios.get(url, { timeout: 15000 });
        if (resp.data.status === 'error') {
            console.log(`[API ERR] ${resp.data.message}`);
            return [];
        }
        return (resp.data.values || []).map(c => ({
            time: new Date(c.datetime),
            open:  parseFloat(c.open),
            high:  parseFloat(c.high),
            low:   parseFloat(c.low),
            close: parseFloat(c.close),
        }));
    } catch (e) {
        console.log(`[FETCH ERR] ${e.message}`);
        return [];
    }
}

async function loadAllCandles() {
    const allCandles = [];
    const now = new Date();
    let cursor = new Date(now);
    cursor.setMonth(cursor.getMonth() - MONTHS_BACK);

    console.log(`\n📥 Загрузка данных за ${MONTHS_BACK} месяцев...`);

    while (cursor < now) {
        const start = cursor.toISOString().slice(0, 19).replace('T', ' ');
        const end = new Date(Math.min(
            cursor.getTime() + 4 * 24 * 60 * 60 * 1000, // +4 дня
            now.getTime()
        )).toISOString().slice(0, 19).replace('T', ' ');

        const batch = await fetchCandles(start, end);
        if (batch.length > 0) {
            allCandles.push(...batch);
            process.stdout.write(`\r   Загружено свечей: ${allCandles.length}`);
        }

        cursor = new Date(cursor.getTime() + 4 * 24 * 60 * 60 * 1000);
        await new Promise(r => setTimeout(r, 8000)); // лимит 8 запросов/мин
    }

    // Убираем дубликаты
    const unique = [];
    const seen = new Set();
    for (const c of allCandles) {
        const key = c.time.getTime();
        if (!seen.has(key)) { seen.add(key); unique.push(c); }
    }
    unique.sort((a, b) => a.time - b.time);
    console.log(`\n✅ Итого уникальных свечей: ${unique.length}\n`);
    return unique;
}

// ============================================================
// ЛОГИКА БОТА (точная копия из bot.js V3.0)
// ============================================================
function getATR(candles, period = 14) {
    if (candles.length < period + 1) return 1.5;
    const trs = candles.slice(-period).map((c, i, arr) => {
        if (i === 0) return c.high - c.low;
        return Math.max(c.high - c.low, Math.abs(c.high - arr[i-1].close), Math.abs(c.low - arr[i-1].close));
    });
    return trs.reduce((a, b) => a + b, 0) / period;
}

function isVolatilityOK(candles) {
    const atrNow  = getATR(candles, 14);
    const atrLong = getATR(candles.slice(0, 80), 14);
    return atrNow >= atrLong * 0.4;
}

function isKillzoneOrOutside(h, m) {
    const total = h * 60 + m;
    if (total < 540 || total > 1140) return true;
    if (total >= 595 && total <= 615)  return true;
    if (total >= 925 && total <= 945)  return true;
    if (total >= 1110 && total <= 1140) return true;
    return false;
}

function getTradingSignal(candles, balance, time) {
    const h = time.getUTCHours() + 2; // EET (зима)
    const m = time.getUTCMinutes();
    if (isKillzoneOrOutside(h, m)) return null;
    if (!isVolatilityOK(candles)) return null;

    const atr  = getATR(candles);
    const last = candles[candles.length - 1];
    const prev = candles[candles.length - 2];
    const lookback = candles.slice(-103, -3);
    const hi = Math.max(...lookback.map(c => c.high));
    const lo = Math.min(...lookback.map(c => c.low));

    const earlyAvg = candles.slice(0, 30).reduce((s, c) => s + c.close, 0) / 30;
    const lateAvg  = candles.slice(-30).reduce((s, c) => s + c.close, 0) / 30;
    const trend = lateAvg - earlyAvg;

    // SELL
    if (prev.high > hi && (last.open - last.close) >= atr * 0.6 && last.close < hi) {
        if (trend > atr * 2) return null;
        const bodySize = last.open - last.close;
        const mode = (bodySize / atr) > 1.5 ? 'MARKET' : 'LIMIT';
        const ent = mode === 'MARKET' ? last.close : last.close + bodySize / 2;
        const sl  = prev.high + 0.5;
        const dist = Math.abs(sl - ent);
        if (dist < 1.0) return null;
        let lot = Math.min(Math.max((balance * RISK_PERCENT / 100) / (dist * 100), 0.01), 5.0);
        if (mode === 'MARKET') lot *= 0.75;
        return { dir: 'SELL', ent, sl, lot, dist, atr, tp1: ent - dist*1.5, tp2: ent - dist*4.0 };
    }

    // BUY
    if (prev.low < lo && (last.close - last.open) >= atr * 0.6 && last.close > lo) {
        if (trend < -(atr * 2)) return null;
        const bodySize = last.close - last.open;
        const mode = (bodySize / atr) > 1.5 ? 'MARKET' : 'LIMIT';
        const ent = mode === 'MARKET' ? last.close : last.close - bodySize / 2;
        const sl  = prev.low - 0.5;
        const dist = Math.abs(ent - sl);
        if (dist < 1.0) return null;
        let lot = Math.min(Math.max((balance * RISK_PERCENT / 100) / (dist * 100), 0.01), 5.0);
        if (mode === 'MARKET') lot *= 0.75;
        return { dir: 'BUY', ent, sl, lot, dist, atr, tp1: ent + dist*1.5, tp2: ent + dist*4.0 };
    }

    return null;
}

// ============================================================
// СИМУЛЯЦИЯ СДЕЛОК НА ИСТОРИЧЕСКИХ ДАННЫХ
// ============================================================
function runBacktest(candles) {
    let balance = BALANCE_START;
    let startingDayBalance = BALANCE_START;
    let lastDay = '';
    const trades = [];
    let cooldownUntil = 0;

    for (let i = 105; i < candles.length - 50; i++) {
        const now = candles[i].time;
        const today = now.toISOString().slice(0, 10);

        // Сброс дневного баланса
        if (today !== lastDay) {
            startingDayBalance = balance;
            lastDay = today;
        }

        // Лимит 4% в день
        if (startingDayBalance - balance >= startingDayBalance * 0.04) continue;

        // Кулдаун 90 сек
        if (now.getTime() < cooldownUntil) continue;

        const window = candles.slice(i - 105, i);
        const sig = getTradingSignal(window, balance, now);
        if (!sig) continue;

        // Симулируем исход сделки по следующим 50 свечам
        let tp1Hit = false, tp2Hit = false, slHit = false;
        let pnl = 0;

        for (let j = i + 1; j < Math.min(i + 51, candles.length); j++) {
            const future = candles[j];

            if (sig.dir === 'SELL') {
                if (!tp1Hit && future.low <= sig.tp1) {
                    pnl += sig.lot * 0.5 * sig.dist * 1.5 * 100;
                    tp1Hit = true;
                }
                if (tp1Hit && !tp2Hit && future.low <= sig.tp2) {
                    pnl += sig.lot * 0.5 * sig.dist * 4.0 * 100;
                    tp2Hit = true; break;
                }
                if (!slHit && future.high >= sig.sl) {
                    const remaining = tp1Hit ? 0.5 : 1.0;
                    pnl -= sig.lot * remaining * sig.dist * 100;
                    slHit = true; break;
                }
            } else {
                if (!tp1Hit && future.high >= sig.tp1) {
                    pnl += sig.lot * 0.5 * sig.dist * 1.5 * 100;
                    tp1Hit = true;
                }
                if (tp1Hit && !tp2Hit && future.high >= sig.tp2) {
                    pnl += sig.lot * 0.5 * sig.dist * 4.0 * 100;
                    tp2Hit = true; break;
                }
                if (!slHit && future.low <= sig.sl) {
                    const remaining = tp1Hit ? 0.5 : 1.0;
                    pnl -= sig.lot * remaining * sig.dist * 100;
                    slHit = true; break;
                }
            }
        }

        if (!tp1Hit && !tp2Hit && !slHit) continue; // незакрытая сделка — пропуск

        balance += pnl;
        cooldownUntil = now.getTime() + 90000;

        trades.push({
            date: today,
            dir: sig.dir,
            ent: sig.ent.toFixed(2),
            pnl: pnl.toFixed(2),
            balance: balance.toFixed(2),
            result: pnl > 0 ? 'WIN' : 'LOSS',
        });
    }
    return trades;
}

// ============================================================
// ИТОГОВАЯ СТАТИСТИКА
// ============================================================
function printStats(trades) {
    if (trades.length === 0) {
        console.log('❌ Сделок не найдено. Проверь API-ключ и данные.');
        return;
    }

    const wins   = trades.filter(t => t.result === 'WIN').length;
    const losses = trades.filter(t => t.result === 'LOSS').length;
    const winrate = ((wins / trades.length) * 100).toFixed(1);
    const totalPnL = trades.reduce((s, t) => s + parseFloat(t.pnl), 0);
    const finalBalance = BALANCE_START + totalPnL;

    // Максимальная просадка
    let peak = BALANCE_START, maxDD = 0, runningBalance = BALANCE_START;
    for (const t of trades) {
        runningBalance += parseFloat(t.pnl);
        if (runningBalance > peak) peak = runningBalance;
        const dd = ((peak - runningBalance) / peak) * 100;
        if (dd > maxDD) maxDD = dd;
    }

    // Сделок в месяц
    const months = MONTHS_BACK;
    const tradesPerMonth = (trades.length / months).toFixed(1);

    console.log('\n' + '='.repeat(50));
    console.log('📊  РЕЗУЛЬТАТЫ БЭКТЕСТА KATER V3.0');
    console.log('='.repeat(50));
    console.log(`Период:              ${MONTHS_BACK} месяцев`);
    console.log(`Стартовый баланс:    $${BALANCE_START.toLocaleString()}`);
    console.log(`Финальный баланс:    $${finalBalance.toFixed(2)}`);
    console.log(`Всего сделок:        ${trades.length}`);
    console.log(`Сделок в месяц:      ~${tradesPerMonth}`);
    console.log(`Winrate:             ${winrate}%  (${wins}W / ${losses}L)`);
    console.log(`Общий P&L:           ${totalPnL >= 0 ? '+' : ''}$${totalPnL.toFixed(2)}`);
    console.log(`Доходность:          ${((totalPnL / BALANCE_START) * 100).toFixed(1)}%`);
    console.log(`Макс. просадка:      ${maxDD.toFixed(1)}%`);
    console.log('='.repeat(50));

    // Месячная разбивка
    console.log('\n📅  По месяцам:');
    const byMonth = {};
    for (const t of trades) {
        const month = t.date.slice(0, 7);
        if (!byMonth[month]) byMonth[month] = { pnl: 0, count: 0, wins: 0 };
        byMonth[month].pnl   += parseFloat(t.pnl);
        byMonth[month].count += 1;
        if (t.result === 'WIN') byMonth[month].wins += 1;
    }
    for (const [month, data] of Object.entries(byMonth)) {
        const wr = ((data.wins / data.count) * 100).toFixed(0);
        console.log(`  ${month}:  ${data.pnl >= 0 ? '+' : ''}$${data.pnl.toFixed(0).padStart(7)}  |  ${data.count} сделок  |  WR ${wr}%`);
    }
    console.log('');

    // Сохранение в файл
    const output = {
        summary: { winrate, totalPnL: totalPnL.toFixed(2), finalBalance: finalBalance.toFixed(2), maxDrawdown: maxDD.toFixed(1), totalTrades: trades.length },
        byMonth,
        trades,
    };
    fs.writeFileSync('backtest_result.json', JSON.stringify(output, null, 2));
    console.log('💾  Полный лог сохранён в backtest_result.json\n');
}

// ============================================================
// ЗАПУСК
// ============================================================
(async () => {
    console.log('🚀 KATER BACKTEST ЗАПУЩЕН');
    console.log(`   Символ: ${SYMBOL} | Таймфрейм: M1 | Период: ${MONTHS_BACK} мес.\n`);

    const candles = await loadAllCandles();
    if (candles.length < 200) {
        console.log('❌ Недостаточно данных. Проверь API-ключ.');
        return;
    }

    console.log('⚙️  Запуск симуляции...');
    const trades = runBacktest(candles);
    printStats(trades);
})();
