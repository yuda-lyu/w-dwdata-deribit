import path from 'path'
import zlib from 'zlib'
import isday from 'wsemi/src/isday.mjs'
import iseint from 'wsemi/src/iseint.mjs'
import isenum from 'wsemi/src/isenum.mjs'
import addDay from 'wsemi/src/addDay.mjs'
import date2dayTZ from 'wsemi/src/date2dayTZ.mjs'
import getTimeBetween from 'wsemi/src/getTimeBetween.mjs'
import fsWriteBufferAtomic from 'wsemi/src/fsWriteBufferAtomic.mjs'
import chkFsResult from 'wsemi/src/chkFsResult.mjs'
import runtime from './runtime.mjs'
import { fail, needStr, needPath, needRange, optReader, toNum } from './opts.mjs'
import { invalidResponse } from './request.mjs'
import { hasFile, hasSaved, chkTarget, readFile } from './files.mjs'
import toAbsPath from './toAbsPath.mjs'


const DAY = 86400000
const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 }
const COLS = ['ts', 'id', 'name', 'dir', 'amount', 'price', 'iv', 'index', 'mark']
const API_TRADES = '/api/v2/public/get_last_trades_by_currency_and_time'

//每日檔讀寫失敗之固定訊息(不帶路徑)
const MSG_WRITE = 'failed to write the trade file'
const MSG_READ = 'failed to read the trade file'


/**
 * 解析選擇權之合約名(例'ETH-9JUN23-1850-P'；履約價之小數點可為'd'，例'XRP_USDC-27DEC24-0d5-C')。到期日非真實存在之日(如31FEB24、0JAN24)者為null。
 *
 * @function parseInstrument
 * @param {String} name - 合約名
 * @returns {Object|null} 回傳物件 { base, expiry(到期日08:00 UTC之毫秒), strike, type('C'或'P') }，不合者為null
 */
let parseInstrument = (name) => {
    if (typeof name !== 'string') {
        return null
    }
    let m = /^([A-Z0-9_]+)-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:[.d]\d+)?)-([CP])$/.exec(name)
    if (!m || MONTHS[m[3]] === undefined) {
        return null
    }
    //不存在之日(31FEB24、0JAN24等)交Date.UTC會溢位成另一日, 故先以wsemi之isday判定
    let year = 2000 + Number(m[4])
    let day = `${year}-${String(MONTHS[m[3]] + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`
    if (!isday(day)) {
        return null
    }
    return { base: m[1], expiry: Date.UTC(year, MONTHS[m[3]], Number(m[2]), 8), strike: Number(m[5].replace('d', '.')), type: m[6] }
}


/**
 * 一筆成交之正規化(只留其後彙整所需之欄，數值照原樣)：{ ts, id, name, dir, amount, price, iv, index, mark }。
 * 缺成交時刻、編號或合約名者，或編號、合約名含逗號與換行(無法存為CSV)者回null；其餘欄缺者為null(彙整時再依需要略過)；主動方(direction)非buy、sell者dir為null。
 *
 * @function normalizeTrade
 * @param {Object} t - API之成交物件(timestamp、trade_id、instrument_name、direction、amount、price、iv、index_price、mark_price)
 * @returns {Object|null} 正規化後之成交，無效者為null
 */
let normalizeTrade = (t) => {
    if (!t || typeof t !== 'object' || !Number.isFinite(t.timestamp) || t.trade_id === undefined || t.trade_id === null || typeof t.instrument_name !== 'string') {
        return null
    }
    let id = String(t.trade_id)
    if (/[,\r\n]/.test(id) || /[,\r\n]/.test(t.instrument_name)) {
        return null
    }
    let num = (v) => (Number.isFinite(v) ? v : null)
    return {
        ts: t.timestamp,
        id,
        name: t.instrument_name,
        dir: t.direction === 'buy' || t.direction === 'sell' ? t.direction : null,
        amount: num(t.amount),
        price: num(t.price),
        iv: num(t.iv),
        index: num(t.index_price),
        mark: num(t.mark_price),
    }
}


//csvOfTrades, 正規化後之成交 → CSV文字(首列為欄名; 無值之欄為空字串)
let csvOfTrades = (rows) => {
    let lines = [COLS.join(',')]
    for (let r of rows) {
        lines.push(COLS.map((k) => (r[k] === null || r[k] === undefined ? '' : String(r[k]))).join(','))
    }
    return lines.join('\n') + '\n'
}


//tradesOfCsv, CSV文字 → 正規化後之成交(欄名不符、欄數不符、時刻欄為空、數值欄非十進位之有限數字即拋, 訊息不帶內容); 時刻以外之數值欄為空字串者為null
let tradesOfCsv = (text) => {
    let lines = String(text).split('\n').filter((s) => s.length > 0)
    if (lines[0] !== COLS.join(',')) {
        throw new Error('invalid trade file: unexpected header')
    }
    //req, 數值欄: 不直接用Number(' '為0、'0x10'為16、'abc'為NaN, 損毀之檔會靜默算出錯值), 一律以isenum判定
    let req = (v) => {
        if (!isenum(v)) {
            throw new Error('invalid trade file: unexpected row')
        }
        return Number(v)
    }
    let num = (v) => (v === '' ? null : req(v))
    return lines.slice(1).map((s) => {
        let p = s.split(',')
        if (p.length !== COLS.length) {
            throw new Error('invalid trade file: unexpected row')
        }
        return { ts: req(p[0]), id: p[1], name: p[2], dir: p[3] === '' ? null : p[3], amount: num(p[4]), price: num(p[5]), iv: num(p[6]), index: num(p[7]), mark: num(p[8]) }
    })
}


//dayOfTs, 毫秒時間戳所屬之UTC日('YYYY-MM-DD'); 時間戳須在年份0000~9999內(必須參數之時間戳以iseint之'timestamp'限定), 範圍外與無效者為空字串
let dayOfTs = (ts) => date2dayTZ(ts, 'UTC')


//tsOfDay, 已通過wsemi之isday之UTC日('YYYY-MM-DD')之起點毫秒
let tsOfDay = (day) => Date.parse(`${day}T00:00:00Z`)


//fpOfDay, 某UTC日之每日檔路徑 <fdTrades>/<YYYY>/<YYYY-MM-DD>.csv.gz
let fpOfDay = (fdTrades, day) => path.join(fdTrades, day.slice(0, 4), `${day}.csv.gz`)


//outOfRange, 時刻早於來源之供應範圍之錯誤(欄同請求端之失敗物件; 非某次請求失敗, 故httpStatus、code為null而attempts為0); 訊息為固定文字, 不帶輸入值
let outOfRange = () => {
    let e = new Error('tStart is before the range served by the source: get the available start by getTradesStart')
    e.kind = 'outOfRange'
    e.httpStatus = null
    e.code = null
    e.attempts = 0
    return e
}


//isBeforeServed, 時刻ts是否早於來源之供應範圍(單一判定, downloadTrades與saveTrades共用): start為來源現存最早成交之時刻(getTradesStart), null為來源無任何成交
//以UTC日為單位: 供應範圍之界在UTC日界(2026-12-22實連實測), 界線當日之首筆成交則因商品冷熱而晚於00:00, 故只有start所屬之日之起點晚於ts者才算早於供應範圍
let isBeforeServed = (ts, start) => start === null || ts < tsOfDay(dayOfTs(start))


/**
 * 查詢來源現存之最早一筆成交之時刻(送1次請求)。歷史主機只供應最近之一段期間，更早之時刻查詢時回空(不是錯誤)，故「回空」只在該時刻之後才代表沒有成交。
 *
 * @async
 * @function getTradesStart
 * @param {Object} client - makeClient之回傳
 * @param {String} host - 歷史主機
 * @param {String} currency - 幣別，例如'ETH'、'BTC'
 * @param {String} kind - 種類，例如'option'
 * @returns {Promise} resolve回傳最早一筆成交之毫秒時間戳，來源無任何成交者為null；回應格式不符者reject(kind為'invalidResponse')
 */
let getTradesStart = async (client, host, currency, kind) => {
    needStr('currency', currency)
    needStr('kind', kind)
    let r = await client.getResult(`${host}${API_TRADES}`, { currency, kind, start_timestamp: 0, end_timestamp: runtime.timers.now(), count: 1, sorting: 'asc' })
    let trades = r.result.trades
    if (!Array.isArray(trades)) {
        throw invalidResponse(r)
    }
    if (trades.length === 0) {
        return null
    }
    let ts = trades[0] ? trades[0].timestamp : null
    //時刻須為毫秒時間戳(數字, 年份0000~9999): 由它決定哪些日算早於供應範圍, 不寬收字串與非整數
    if (typeof ts !== 'number' || !iseint(ts, { use: 'timestamp' })) {
        throw invalidResponse(r)
    }
    return ts
}


//readCount, 單頁筆數(執行參數): downloadTrades與saveTrades共用, 後者於入口檢測一次而以有效之值交各日之下載, 故警告至多一則
let readCount = (opt, log) => {
    let rd = optReader('w-dwdata-deribit downloadTrades', opt, ['count'], log)
    return rd.int('count', 10000, { use: 'safe', min: 1, max: 10000 }, 'an integer between 1 and 10000')
}


//tsOf, 回應內一筆成交之時刻, 只供決定續頁起點: 有限數字或十進位之數字字串轉為數值, 其餘為null(結果只收有限數字者, 見normalizeTrade)
let tsOf = (t) => (t && isenum(t.timestamp) ? toNum(t.timestamp) : null)


/**
 * 下載[tStart, tEnd)(毫秒)內某幣別、某種類之全部成交：依時刻遞增分頁，下一頁自本頁各成交時刻(數字與十進位之數字字串皆計入)之最大者起(含)並以成交編號(轉為字串比較，保留先出現者)去重；成交時刻非有限數字(含數字字串)者略過，某頁有成交而沒有一筆之時刻為有限數字者以回應格式不符reject(kind為'invalidResponse')。
 * 某頁已達單頁上限而沒有新成交，且續頁起點沒有前進者：該頁含時刻不可用之成交(非數字亦非數字字串)時以回應格式不符reject(kind為'invalidResponse')，否則為同一毫秒之筆數不小於opt.count，無從以時刻續頁而reject(kind為'pagingLimit')。
 * 來源只供應最近之一段期間，更早之時刻回空而非錯誤：第1頁之首筆成交不在tStart所屬之UTC日(含整頁為空)者，續頁之前以getTradesStart查1次，tStart早於供應範圍(最早成交所在UTC日之起點晚於tStart，或來源無任何成交)即reject(kind為'outOfRange'、httpStatus與code為null、attempts為0)，不回不完整之資料。首筆即在tStart當日者不多送請求。
 *
 * @async
 * @function downloadTrades
 * @param {Object} client - makeClient之回傳
 * @param {String} host - 例如'https://history.deribit.com'(歷史主機含當日，但只供應最近之一段期間，見getTradesStart；即時主機只有近期)
 * @param {String} currency - 幣別，例如'ETH'、'BTC'
 * @param {String} kind - 種類，例如'option'
 * @param {Integer} tStart - 起(含)毫秒時間戳
 * @param {Integer} tEnd - 迄(不含)毫秒時間戳，須大於起
 * @param {Object} [opt={}] - 設定參數
 * @param {Integer} [opt.count=10000] - 單頁筆數(正整數，上限10000即交易所之上限)，給了而無效或讀取拋錯改用預設(opt非一般物件時各鍵視為未給)
 * @param {Boolean} [opt.debug] - 選項改用預設時是否輸出警告，未給則沿用建立下載器時所給
 * @param {Function} [opt.funLog] - 警告之輸出函數，未給則沿用建立下載器時所給
 * @param {Function} [getStart=null] - 內部用：回傳來源現存最早成交之時刻之Promise函數(saveTrades以它共用其查詢結果)，未給則各自以getTradesStart查
 * @returns {Promise} resolve回傳 { trades(API之原物件，依回應之次序，不重複), pages }
 */
let downloadTrades = async (client, host, currency, kind, tStart, tEnd, opt = {}, getStart = null) => {
    needStr('currency', currency)
    needStr('kind', kind)
    let [a, b] = needRange('tStart', tStart, 'tEnd', tEnd)
    let count = readCount(opt, client.log)
    let endInc = b - 1
    let nextDay = tsOfDay(dayOfTs(a)) + DAY //tStart所屬UTC日之次日起點
    let startOfSource = getStart || (() => getTradesStart(client, host, currency, kind))
    let seen = new Set()
    let out = []
    let cur = a
    let pages = 0
    while (true) {
        let r = await client.getResult(`${host}${API_TRADES}`, { currency, kind, start_timestamp: cur, end_timestamp: endInc, count, sorting: 'asc' })
        let res = r.result
        pages++
        if (!Array.isArray(res.trades)) {
            throw invalidResponse(r)
        }
        if (res.trades.length > 0 && !res.trades.some((t) => t && Number.isFinite(t.timestamp))) { //有回成交而沒有一筆之時刻可用: 來源之格式不符, 不得當成無成交
            throw invalidResponse(r)
        }
        let fresh = 0
        let last = cur
        for (let t of res.trades) {
            let ts = tsOf(t)
            if (ts === null || ts < a || ts > endInc) {
                continue
            }
            last = Math.max(last, ts)
            if (typeof t.timestamp === 'string') { //時刻為數字字串者只供續頁, 不列入結果
                continue
            }
            let id = String(t.trade_id) //與正規化後之編號同一寫法, 使同一筆之數字與字串編號視為同一
            if (!seen.has(id)) {
                seen.add(id)
                out.push(t)
                fresh++
            }
        }
        //第1頁之首筆有效成交不在tStart所屬之UTC日(含整頁無有效成交): 來源早於供應範圍時回空而非錯誤, 須查最早之成交才知tStart是否在供應範圍內; 先判再續頁, 免抓完各頁才拒
        if (pages === 1 && !(out.length > 0 && out[0].timestamp < nextDay)) {
            if (isBeforeServed(a, await startOfSource())) {
                throw outOfRange()
            }
        }
        if (!res.has_more || res.trades.length === 0) {
            break
        }
        if (fresh === 0 && last === cur) {
            if (res.trades.length >= count) {
                if (res.trades.some((t) => tsOf(t) === null)) { //含時刻不可用者: 不能證明為同一時刻之成交過多
                    throw invalidResponse(r)
                }
                let e = new Error('too many trades at one timestamp for paging: increase opt.count')
                e.kind = 'pagingLimit'
                e.httpStatus = null
                e.code = null
                e.attempts = 0
                throw e
            }
            cur = last + 1
        }
        else {
            cur = last
        }
        if (cur > endInc) {
            break
        }
    }
    return { trades: out, pages }
}


//writeDayFile, 寫某日之每日檔: 原子寫入(同資料夾之暫存檔再改名, 占用類錯誤重試, 失敗時清除暫存檔), 寫不成即拋固定訊息之錯誤(無kind, 故saveTrades整個拒絕而不列入failed)
let writeDayFile = (fp, rows) => {
    chkFsResult(fsWriteBufferAtomic(fp, zlib.gzipSync(Buffer.from(csvOfTrades(rows), 'utf8'))), MSG_WRITE)
}


/**
 * 逐日(UTC日)下載並存檔；已有檔之日不重抓(不送請求，亦不比對內容)；只處理已結束且過了寬限之日(日終 + opt.timeGrace不晚於現在)。
 * 每日檔之路徑只含日期，故每一組currency、kind須各用一個資料夾：共用時另一組已存之日會被當成已有檔而略過，讀取時亦分不出兩者。
 * 請求失敗之日不寫檔(下次執行再抓，不標註為無數據)。
 * 回空之日：來源現存最早之成交早於該日起點者，「空」是有效之回答，寫出只有欄名之檔；該日早於來源之供應範圍(來源回空而非錯誤)或該日即最早成交所在之日而回空(兩者矛盾)者不寫檔，列入failed(kind為'outOfRange'、httpStatus為null、attempts為0)，其後同樣早於供應範圍之日不再送請求。只在遇到回空之日時多送查詢(每次執行至多成功查1次；查詢失敗者該日照其失敗種類列入，下一個回空之日再查)。
 * 停止本次執行之後續請求：交易所維護(503)或流量限制用盡重試；連續opt.netFailTimes日皆為連線層失敗(連線錯誤、逾時)；未送之日列入failed(kind為'notRequested')。
 * 某日之同一毫秒筆數不小於opt.count而無從分頁者(kind為'pagingLimit')列入failed，不停止本次執行。
 * 每日檔先寫同資料夾之暫存檔再改名，改名遇檔案被其他程式開著者重試至多3次(同步等待合計約0.3秒)；寫不成(磁碟已滿、無權限等)即reject固定訊息'failed to write the trade file'(不帶路徑，錯誤碼設於code)而不列入failed，暫存檔清除(清除時仍被占用者除外)，其後之日期不處理、下次執行再補。
 * 範圍內各日之檔案位置先於任何請求檢查：位置為資料夾(code為'EISDIR')、連結(指向檔案者視為已有檔，其餘為'EINVAL')、上層為檔案('ENOTDIR')、上層為懸空之連結('ENOENT')、讀不到狀態(該系統錯誤碼)，或於Windows含保留裝置名或以點、空白結尾之段(無code)者，以同一訊息reject，不下載。
 * 必須參數無效時reject(先於任何連網與寫檔)，訊息為'invalid <名稱>: must be <種類>'，不帶輸入值；opt非一般物件(陣列、函數、類別實例、Map、已撤銷之Proxy等)時reject 'invalid opt: must be a readable object'(因含決定下載範圍之opt.dayEnd)。
 *
 * @async
 * @function saveTrades
 * @param {Object} client - makeClient之回傳
 * @param {String} host - 歷史主機
 * @param {String} currency - 幣別，例如'ETH'
 * @param {String} kind - 種類，例如'option'
 * @param {String} fdTrades - 每日檔之資料夾，每一組currency、kind各用一個，例如'./data/ETH/option'；不得為純空白或含純空白之段；相對路徑以呼叫當下之工作目錄為準，其後工作目錄改變不影響查檔與寫入之位置
 * @param {String} dayStart - 起日(UTC，'YYYY-MM-DD')
 * @param {Object} [opt={}] - 設定參數
 * @param {String} [opt.dayEnd] - 迄日(含；UTC，'YYYY-MM-DD')，未給為最近一個已完整之日，給了而無效或讀取拋錯即拋(決定下載範圍，不改用預設)
 * @param {Integer} [opt.timeGrace=600000] - 日終後之寬限毫秒數(非負整數，上限2147483647)，給了而無效改用預設
 * @param {Integer} [opt.netFailTimes=3] - 連續此數之日皆為連線層失敗時停止本次執行之後續請求(0~4294967295之整數)，0代表不停止，給了而無效改用預設；任一日成功或以其他種類失敗即重新計數
 * @param {Integer} [opt.count=10000] - 單頁筆數，見downloadTrades；於下載前檢測一次，警告至多一則(全部之日皆略過時亦同)
 * @param {Boolean} [opt.debug] - 選項改用預設時是否輸出警告，未給則沿用建立下載器時所給
 * @param {Function} [opt.funLog] - 警告之輸出函數，未給則沿用建立下載器時所給
 * @returns {Promise} resolve回傳 { days(範圍內之日數), saved: [{ day, n, dropped, pages }], skipped(已有檔之日數), failed: [{ day, kind, httpStatus, attempts }], halted(null或停止之原因'maintenance'、'rateLimited'、'network') }
 */
let saveTrades = async (client, host, currency, kind, fdTrades, dayStart, opt = {}) => {
    needStr('currency', currency)
    needStr('kind', kind)
    needPath('fdTrades', fdTrades)
    if (!isday(dayStart)) {
        fail('dayStart', 'a day string in YYYY-MM-DD')
    }
    let rd = optReader('w-dwdata-deribit saveTrades', opt, ['dayEnd', 'timeGrace', 'netFailTimes', 'count'], client.log)
    let dayEnd = rd.strict('dayEnd', null, isday, 'a day string in YYYY-MM-DD')
    let timeGrace = rd.int('timeGrace', 600000, { use: 'timer' }, 'an integer between 0 and 2147483647')
    let netFailTimes = rd.int('netFailTimes', 3, { use: 'count' }, 'an integer between 0 and 4294967295')
    let count = readCount(rd.pick(['count', 'debug', 'funLog']), client.log)
    let trace = client.trace

    //fd, 每日檔之資料夾於呼叫當下定案: 下載期間工作目錄改變者仍查、寫於原處
    let fd = toAbsPath(fdTrades)

    //lastDone, 最近一個已完整之日(其日終 + 寬限不晚於現在): 現在減寬限所在UTC日之前一日
    let lastDone = addDay(dayOfTs(runtime.timers.now() - timeGrace), -1)

    //dayLast, 範圍之迄日(含): 未給dayEnd或晚於已完整之日者取後者; 日字串為固定寬度之標準寫法, 字串比較即先後
    let dayLast = dayEnd === null || dayEnd > lastDone ? lastDone : dayEnd
    let r = { days: 0, saved: [], skipped: 0, failed: [], halted: null }
    let netFails = 0
    let start //來源現存最早成交之時刻(getTradesStart): 查成功1次即沿用; undefined為未查, null為來源無任何成交
    let getStart = async () => {
        if (start === undefined) {
            start = await getTradesStart(client, host, currency, kind)
        }
        return start
    }
    let days = getTimeBetween(dayStart, dayLast, 'days') //起訖相同回單一日, 起晚於迄回空陣列
    for (let day of days) { //先於任何請求檢查全部之檔案位置, 免下載後才寫不成
        let fp = fpOfDay(fd, day)
        if (!hasSaved(fp, MSG_WRITE)) {
            chkTarget(fp, MSG_WRITE)
        }
    }
    for (let day of days) {
        let t = tsOfDay(day)
        r.days++
        let fp = fpOfDay(fd, day)
        if (hasSaved(fp, MSG_WRITE)) { //輪到該日時再判一次: 其他呼叫可能已於期間存檔
            r.skipped++
            if (trace) {
                trace('day', { day, state: 'skipped', n: null, kind: null })
            }
            continue
        }
        if (r.halted) {
            r.failed.push({ day, kind: 'notRequested', httpStatus: null, attempts: 0 })
            if (trace) {
                trace('day', { day, state: 'notRequested', n: null, kind: 'notRequested' })
            }
            continue
        }
        if (start !== undefined && isBeforeServed(t, start)) { //已知早於供應範圍之日: 不送請求
            r.failed.push({ day, kind: 'outOfRange', httpStatus: null, attempts: 0 })
            if (trace) {
                trace('day', { day, state: 'failed', n: null, kind: 'outOfRange' })
            }
            continue
        }
        try {
            let d = await downloadTrades(client, host, currency, kind, t, t + DAY, { count }, getStart)
            //回空之日: downloadTrades已查得最早成交且確認該日不早於供應範圍(start於此必已查得); 而最早成交即在該日者與回空矛盾(兩次查詢之間該日已移出供應範圍), 不得寫成確實無成交
            if (d.trades.length === 0 && start >= t) {
                throw outOfRange()
            }
            let rows = d.trades.map(normalizeTrade)
            let ok = rows.filter(Boolean)
            writeDayFile(fp, ok)
            r.saved.push({ day, n: ok.length, dropped: rows.length - ok.length, pages: d.pages })
            netFails = 0
            if (trace) {
                trace('day', { day, state: 'saved', n: ok.length, kind: null })
            }
        }
        catch (e) {
            if (!e || typeof e.kind !== 'string') {
                throw e
            }
            r.failed.push({ day, kind: e.kind, httpStatus: e.httpStatus === undefined ? null : e.httpStatus, attempts: e.attempts === undefined ? 0 : e.attempts })
            if (trace) {
                trace('day', { day, state: 'failed', n: null, kind: e.kind })
            }
            if (e.kind === 'maintenance' || e.kind === 'rateLimited') {
                r.halted = e.kind
            }
            else if (e.kind === 'network' || e.kind === 'timeout') {
                netFails++
                if (netFailTimes > 0 && netFails >= netFailTimes) {
                    r.halted = 'network'
                }
            }
            else {
                netFails = 0
            }
            if (r.halted && trace) {
                trace('halt', { day, reason: r.halted })
            }
        }
    }
    return r
}


/**
 * 讀[tStart, tEnd)(毫秒)內之成交(自每日檔；可跨日，供使用端以自己之日界取用)。
 * 範圍內尚無檔之UTC日(含早於來源供應範圍而未寫檔者)列入missingDays(0筆之日有檔，不算缺)；每日檔損毀(欄名不符、欄數不符、時刻欄為空、數值欄非十進位之有限數字、無法解壓)者拋錯。
 * 只有檔案不存在才算缺：位置為資料夾、上層為檔案、讀不到(如無權限)者拋固定訊息'failed to read the trade file'(不帶路徑，錯誤碼設於code，如'EISDIR'、'ENOTDIR'、'EACCES')。
 *
 * @function readTrades
 * @param {String} fdTrades - 每日檔之資料夾，不得為純空白或含純空白之段
 * @param {Integer} tStart - 起(含)毫秒時間戳
 * @param {Integer} tEnd - 迄(不含)毫秒時間戳，須大於起
 * @returns {Object} 回傳物件 { trades(正規化後，依檔內之次序), missingDays(尚無檔之UTC日字串陣列) }
 */
let readTrades = (fdTrades, tStart, tEnd) => {
    needPath('fdTrades', fdTrades)
    let [a, b] = needRange('tStart', tStart, 'tEnd', tEnd)
    let trades = []
    let missingDays = []
    for (let day of getTimeBetween(dayOfTs(a), dayOfTs(b - 1), 'days')) { //[a, b)所及之UTC日(b > a, 故b − 1不早於a)
        let fp = fpOfDay(fdTrades, day)
        if (!hasFile(fp, MSG_READ)) {
            missingDays.push(day)
            continue
        }
        for (let r of tradesOfCsv(zlib.gunzipSync(readFile(fp, MSG_READ)).toString('utf8'))) {
            if (r.ts >= a && r.ts < b) {
                trades.push(r)
            }
        }
    }
    return { trades, missingDays }
}


export { COLS, parseInstrument, normalizeTrade, csvOfTrades, tradesOfCsv, dayOfTs, tsOfDay, fpOfDay, downloadTrades, getTradesStart, saveTrades, readTrades }
