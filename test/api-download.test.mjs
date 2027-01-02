//w-dwdata-deribit: 以本機假伺服器(只聽127.0.0.1之系統配發埠)驗下載之分頁與去重、半開區間、逐日存檔與續傳、失敗與停止、跨日讀取、波動指數之續頁、必須參數與選項之檢測
//時間以假時鐘(test/tools/fakeClock.mjs)控制, 重試與節流之等待不實際發生; 暫存檔在 test/_tmp/api-download/(測完即刪)
import assert from 'assert'
import fs from 'fs'
import path from 'path'
import util from 'util'
import zlib from 'zlib'
import { fileURLToPath } from 'url'
import { Worker } from 'worker_threads'
import { execFile } from 'child_process'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import WDwdataDeribit from '../src/WDwdataDeribit.mjs'
import { normalizeTrade, fpOfDay } from '../src/trades.mjs'
import { aggregateTrades } from '../src/aggregate.mjs'
import { installFakeClock } from './tools/fakeClock.mjs'
import { startServer, sendJson, withNoProxy } from './tools/fakeServer.mjs'


let FD = path.join(path.dirname(fileURLToPath(import.meta.url)), '_tmp', 'api-download')
let DAY = 86400000
let H = 3600000
let D1 = Date.UTC(2024, 2, 1)

//手造之成交(各值相異): 三個UTC日(03-01 ~ 03-03); 03-01內有5筆同毫秒者; 恰在日界(03-02 00:00:00.000)者1筆; 02-29無成交
let NAMES = ['ETH-8MAR24-3000-P', 'ETH-8MAR24-3600-C', 'ETH-29MAR24-3400-C', 'ETH-29MAR24-2800-P', 'ETH-2MAR24-3350-C']
let TRADES = []
{
    let push = (ts) => {
        let i = TRADES.length
        TRADES.push({ trade_seq: i + 1, trade_id: `ETH-${1000 + i}`, timestamp: ts, tick_direction: i % 4, price: 0.004 + 0.0007 * (i % 11), mark_price: 0.0041 + 0.0007 * (i % 11), iv: 48 + (i % 13) * 1.5, instrument_name: NAMES[i % NAMES.length], index_price: 3300 + i * 0.37, direction: (i * 7) % 3 === 0 ? 'sell' : 'buy', amount: 1 + (i % 7) * 0.5 })
    }
    for (let k = 0; k < 23; k++) {
        push(D1 + 600000 + k * 3311000)
    }
    for (let k = 0; k < 5; k++) {
        push(D1 + 14 * H + 777)
    }
    push(D1 + DAY)
    for (let k = 0; k < 17; k++) {
        push(D1 + DAY + 900000 + k * 4777000)
    }
    for (let k = 0; k < 9; k++) {
        push(D1 + 2 * DAY + 1200000 + k * 5333000)
    }
    TRADES.sort((p, q) => p.timestamp - q.timestamp || p.trade_seq - q.trade_seq)
}

//來源現存之最早一筆成交(02-20): 預設供應, 使03-01以前回空之日為「確實沒有成交」; S.early為false時來源之供應範圍自03-01起(首筆03-01 00:10)
let EARLY = { ...TRADES[0], trade_seq: 0, trade_id: 'ETH-900', timestamp: D1 - 10 * DAY + 5 * H }

//波動指數: 每小時一點, 自03-01起200點
let DVOL = Array.from({ length: 200 }, (_, k) => [D1 + k * H, 60 + Math.sin(k * 0.3) * 4, 66 + (k % 5), 55 - (k % 3), 61 + Math.cos(k * 0.2) * 3])


describe('api-download', function() {

    let srv = null
    let host = ''
    let restoreProxy = null
    let fc = null
    let S = null
    let resetS = () => {
        S = { early: true, startPlan: null, dayPlan: null, emptyDays: new Set(), fill: false, failPlan: [], badDays: new Set(), netDays: new Set(), limitDays: new Set(), errDays: new Set(), shapeDays: new Set(), junk: false, maxPts: 50, extra: false, overlap: false, stuck: false, contExact: false, volPlan: null }
    }
    let dayOf = (ms) => new Date(ms).toISOString().slice(0, 10)
    let tradeQs = () => srv.requests.filter((r) => r.url.includes('get_last_trades')).map((r) => new URL(r.url, 'http://127.0.0.1').searchParams)
    let isStartQ = (q) => q.get('start_timestamp') === '0' && q.get('count') === '1' //查最早成交之請求(getTradesStart)
    let startQs = () => tradeQs().filter(isStartQ)
    let dayQs = () => tradeQs().filter((q) => !isStartQ(q))

    before(async function() {
        restoreProxy = withNoProxy()
        fs.rmSync(FD, { recursive: true, force: true })
        fs.mkdirSync(FD, { recursive: true })
        resetS()
        srv = await startServer((req, res, u) => {
            let send = (status, obj) => sendJson(res, status, obj)
            if (S.failPlan.length) {
                return send(S.failPlan.shift(), { jsonrpc: '2.0', error: { code: -1, message: 'x' } })
            }
            let q = u.searchParams
            let a = Number(q.get('start_timestamp'))
            let b = Number(q.get('end_timestamp'))
            if (u.pathname === '/api/v2/public/get_last_trades_by_currency_and_time') {
                if (q.get('kind') === 'bad') {
                    return send(400, { jsonrpc: '2.0', error: { code: -32602, message: 'Invalid params' } })
                }
                if (S.startPlan && isStartQ(q) && S.startPlan(req, res, send) !== 'normal') {
                    return null
                }
                if (S.dayPlan && !isStartQ(q) && S.dayPlan(req, res, send, a) !== 'normal') {
                    return null
                }
                if (!isStartQ(q) && S.emptyDays.has(dayOf(a))) {
                    return send(200, { jsonrpc: '2.0', result: { trades: [], has_more: false } })
                }
                if (!isStartQ(q) && S.fill) { //任一日皆恰有一筆於該日起點之成交(不涉供應範圍之案用); 起點非日起點之續頁回空, 故分頁之缺陷不致無窮續頁
                    return send(200, { jsonrpc: '2.0', result: { trades: a % DAY === 0 ? [{ ...TRADES[0], trade_id: `F-${a}`, timestamp: a }] : [], has_more: false } })
                }
                let d = dayOf(a)
                if (S.badDays.has(d)) {
                    return send(503, { jsonrpc: '2.0', error: { code: 13028, message: 'temporarily_unavailable' } })
                }
                if (S.limitDays.has(d)) {
                    return send(429, { jsonrpc: '2.0', error: { code: 10028, message: 'too_many_requests' } })
                }
                if (S.errDays.has(d)) {
                    return send(500, { jsonrpc: '2.0', error: { code: -32603, message: 'internal' } })
                }
                if (S.netDays.has(d)) {
                    req.socket.destroy()
                    return null
                }
                if (S.shapeDays.has(d)) {
                    return send(200, { jsonrpc: '2.0', result: { has_more: false } })
                }
                let count = Number(q.get('count'))
                let all = q.get('currency') === 'ETH' ? [...(S.early ? [EARLY] : []), ...TRADES].filter((t) => t.timestamp >= a && t.timestamp <= b) : []
                let page = all.slice(0, count)
                if (S.junk && page.length > 0) {
                    //無編號之成交: 正規化後應被丟棄
                    page = [{ timestamp: page[0].timestamp, instrument_name: 'ETH-8MAR24-3000-P' }, ...page]
                }
                return send(200, { jsonrpc: '2.0', result: { trades: page, has_more: all.length > count } })
            }
            if (u.pathname === '/api/v2/public/get_volatility_index_data' && S.volPlan) {
                return S.volPlan(send)
            }
            if (u.pathname === '/api/v2/public/get_volatility_index_data') {
                let all = DVOL.filter((p) => p[0] >= a && p[0] <= b)
                let part = all.slice(Math.max(0, all.length - S.maxPts))
                let cont = all.length > part.length ? part[0][0] - 1 : null
                if (cont !== null && S.overlap) {
                    cont = part[0][0] //重疊: 下一頁含本頁最早之點
                }
                if (cont !== null && S.stuck) {
                    cont = b //不前進之continuation
                }

                //continuation為下一次可直接當迄(含)之時刻: 預設為本頁最早之點之前1毫秒, S.contExact時為尚未回傳之下一個較早之點之時刻本身
                if (cont !== null && S.contExact) {
                    cont = all[all.length - part.length - 1][0]
                }

                //S.extra: 回應另夾帶範圍外(起點之前與迄點之後)之點, 驗下載端會濾除
                return send(200, { jsonrpc: '2.0', result: { data: S.extra ? [[a - H, 1, 2, 0.5, 1.5], ...part, [D1 + 1000 * H, 1, 2, 0.5, 1.5]] : part, continuation: cont } })
            }
            return send(404, { jsonrpc: '2.0', error: { code: -32601, message: 'Method not found' } })
        })
        host = srv.host
    })

    after(async function() {
        await srv.close()
        restoreProxy()
        fs.rmSync(FD, { recursive: true, force: true })
    })

    beforeEach(function() {
        resetS()
        srv.requests.length = 0
        fc = installFakeClock(D1 + 2 * DAY + 12 * H)
        getOptReader.resetWarned()
    })

    afterEach(function() {
        fc.restore()
    })

    let mk = (extra = {}) => WDwdataDeribit({ minGapMs: 0, retryTimes: 1, ...extra, hostHistory: host, hostLive: host })
    let fresh = (name) => {
        let fd = path.join(FD, name)
        fs.rmSync(fd, { recursive: true, force: true })
        return fd
    }
    let idsIn = (a, b) => TRADES.filter((t) => t.timestamp >= a && t.timestamp < b).map((t) => t.trade_id)
    let filesIn = (fd) => {
        let r = []
        let walk = (d) => {
            if (!fs.existsSync(d)) {
                return
            }
            for (let n of fs.readdirSync(d)) {
                let p = path.join(d, n)
                fs.statSync(p).isDirectory() ? walk(p) : r.push(path.relative(fd, p).replace(/\\/g, '/'))
            }
        }
        walk(fd)
        return r.sort()
    }

    //isWriteErr, 寫檔失敗之錯誤(R2、R10): 固定訊息, 系統錯誤碼設於code, 無kind與其他屬性, 不帶路徑
    let isWriteErr = (msg, code) => (e) => {
        assert.deepStrictEqual({ msg: e.message, code: e.code, keys: Object.keys(e) }, { msg, code, keys: code === undefined ? [] : ['code'] })
        assert.ok(!util.inspect(e).includes(path.basename(path.dirname(FD))), '錯誤物件不得帶檔案路徑')
        return true
    }

    //undos, 本檔對fs之替換, 各案結束後還原
    let undos = []
    afterEach(function() {
        undos.splice(0).reverse().forEach((f) => f())
    })
    let replaceFs = (name, f) => {
        let ori = fs[name]
        fs[name] = (...args) => f((...a) => ori.apply(fs, a), ...args)
        undos.push(() => {
            fs[name] = ori
        })
    }

    //occupyRename, 令符合isHit(來源, 目的)之改名於前num次呼叫時真的遇到占用: 改名當下開著來源(以不共用方式)或目的之檔, 改名失敗後即關閉; 不以時間對賭. 非Windows之改名不受開檔影響, 改拋同形之錯誤
    //回傳codes, 各次遇到占用之錯誤碼(空字串為改名竟成功, 前提不成立)
    let occupyRename = (isHit, holdSrc, num) => {
        let codes = []
        replaceFs('renameSync', (ori, a, b) => {
            if (!isHit(a, b) || codes.length >= num) {
                return ori(a, b)
            }
            if (process.platform !== 'win32') {
                codes.push('EBUSY')
                throw Object.assign(new Error(`EBUSY: mock, rename '${a}'`), { code: 'EBUSY' })
            }
            let h = holdSrc ? fs.openSync(a, fs.constants.O_RDONLY | 0x10000000) : fs.openSync(b, 'r') //0x10000000為UV_FS_O_EXLOCK
            try {
                ori(a, b)
                codes.push('')
            }
            catch (err) {
                codes.push(err.code)
                throw err
            }
            finally {
                fs.closeSync(h)
            }
        })
        return codes
    }
    let isBusy = (code) => ['EPERM', 'EBUSY', 'EACCES'].includes(code)
    let isSame = (p, q) => path.resolve(p) === path.resolve(q)

    it('D1 downloadTrades: 依時間分頁、同毫秒者以編號去重、區間為半開、查詢參數正確', async function() {
        let wdd = mk()

        //單頁7筆 ⇒ 03-01之28筆須多頁; 同毫秒之5筆跨頁亦不重不漏
        let r = await wdd.downloadTrades('ETH', 'option', D1, D1 + DAY, { count: 7 })
        assert.deepStrictEqual(r.trades.map((t) => t.trade_id), idsIn(D1, D1 + DAY))
        assert.ok(r.trades.length === 28 && r.pages >= 4 && new Set(r.trades.map((t) => t.trade_id)).size === 28, `筆數或頁數不符 ${r.trades.length} ${r.pages}`)

        //查詢參數: 第1頁自起點、迄為tEnd−1、依時間遞增; 之後各頁自上一頁末筆之時刻起
        let qs = tradeQs()
        assert.ok(qs.length === r.pages && qs[0].get('currency') === 'ETH' && qs[0].get('kind') === 'option' && qs[0].get('start_timestamp') === String(D1) && qs[0].get('end_timestamp') === String(D1 + DAY - 1) && qs[0].get('count') === '7' && qs[0].get('sorting') === 'asc', `第1頁之查詢不符 ${qs[0]}`)
        assert.ok(qs.every((q) => q.get('end_timestamp') === String(D1 + DAY - 1)) && Number(qs[1].get('start_timestamp')) >= D1, '各頁之迄不符')

        //半開區間: 恰在迄點(03-02 00:00:00.000)之一筆不屬03-01, 而屬03-02(為其第一筆)
        assert.ok(!r.trades.some((t) => t.timestamp === D1 + DAY), '迄點之成交不應納入')
        let r2 = await wdd.downloadTrades('ETH', 'option', D1 + DAY, D1 + 2 * DAY, { count: 7 })
        assert.ok(r2.trades[0].timestamp === D1 + DAY && r2.trades.length === 18, `起點之成交應納入 ${r2.trades.length}`)

        //預設單頁10000筆: 一頁即完
        srv.requests.length = 0
        let r3 = await wdd.downloadTrades('ETH', 'option', D1, D1 + 3 * DAY)
        assert.ok(r3.pages === 1 && r3.trades.length === TRADES.length, '預設之單頁筆數不符')
        assert.ok(tradeQs()[0].get('count') === '10000', '預設count應為10000')

        //供應範圍內確實無成交之區間(02-29, 來源自02-20起有成交) ⇒ 空(有效之回答)
        assert.deepStrictEqual((await wdd.downloadTrades('ETH', 'option', D1 - DAY, D1)).trades, [])
        //來源無任何成交之幣別 ⇒ 早於供應範圍, 拋錯(不得回空)
        await assert.rejects(() => wdd.downloadTrades('BTC', 'option', D1, D1 + DAY), (e) => e.kind === 'outOfRange')

        //起迄可為數字字串
        assert.ok((await wdd.downloadTrades('ETH', 'option', String(D1), ` ${D1 + DAY} `)).trades.length === 28, '數字字串之起迄應可')
    })

    it('D2 downloadTrades: 同毫秒筆數達單頁上限而無從分頁即拋(kind為pagingLimit)、count無效改用預設、必須參數無效即拋且不送請求', async function() {
        let wdd = mk()

        //同一毫秒之筆數達單頁上限 ⇒ 無從以時刻續頁, 拋錯(帶kind, 不重試)
        await assert.rejects(() => wdd.downloadTrades('ETH', 'option', D1, D1 + DAY, { count: 3 }), (e) => /too many trades at one timestamp/.test(e.message) && e.kind === 'pagingLimit')

        //count無效(超過交易所上限、非整數、負數): 改用預設10000, 不拋; 數字字串可
        for (let bad of [20000, 0, -1, 1.5, 'abc', Infinity]) {
            srv.requests.length = 0
            let r = await wdd.downloadTrades('ETH', 'option', D1, D1 + DAY, { count: bad })
            assert.ok(r.trades.length === 28 && tradeQs()[0].get('count') === '10000', `count無效時應用預設 ${String(bad)}`)
        }
        srv.requests.length = 0
        await wdd.downloadTrades('ETH', 'option', D1, D1 + DAY, { count: '9' })
        assert.ok(tradeQs()[0].get('count') === '9', '數字字串之count應轉為數值')

        //必須參數無效: reject, 訊息不帶輸入值, 先於任何請求
        srv.requests.length = 0
        let secret = 'sec-ret-val'
        await assert.rejects(() => wdd.downloadTrades('', 'option', D1, D1 + DAY), (e) => e.message === 'invalid currency: must be a non-empty string')
        await assert.rejects(() => wdd.downloadTrades('ETH', 5, D1, D1 + DAY), (e) => e.message === 'invalid kind: must be a non-empty string')
        await assert.rejects(() => wdd.downloadTrades('ETH', 'option', secret, D1 + DAY), (e) => e.message === 'invalid tStart: must be a timestamp in milliseconds' && !e.message.includes(secret))
        await assert.rejects(() => wdd.downloadTrades('ETH', 'option', D1, null), (e) => e.message === 'invalid tEnd: must be a timestamp in milliseconds')
        await assert.rejects(() => wdd.downloadTrades('ETH', 'option', D1, D1), (e) => e.message === 'invalid tEnd: must be greater than tStart')
        await assert.rejects(() => wdd.downloadTrades('ETH', 'option', D1, D1 - 1), /invalid tEnd/)
        await assert.rejects(() => wdd.downloadTrades('ETH', 'option', true, D1 + 1), /invalid tStart/)
        await assert.rejects(() => wdd.downloadTrades('ETH', 'option', D1 + 0.5, D1 + 1), /invalid tStart/)
        assert.ok(srv.requests.length === 0, '必須參數無效時不應送請求')

        //回應缺trades: invalidResponse; 400: badRequest, 不重試
        S.shapeDays.add('2024-03-01')
        await assert.rejects(() => wdd.downloadTrades('ETH', 'option', D1, D1 + DAY), (e) => e.kind === 'invalidResponse' && e.httpStatus === 200)
        srv.requests.length = 0
        await assert.rejects(() => wdd.downloadTrades('ETH', 'bad', D1, D1 + DAY), (e) => e.kind === 'badRequest' && e.attempts === 1)
        assert.ok(srv.requests.length === 1, '400不應重試')
    })

    it('D2b downloadTrades: 整頁皆已見過而未達單頁上限且仍有後續(伺服器之異常回應)時前進1毫秒續頁, 不無窮重取', async function() {

        //腳本化之伺服器: 第1頁 [x1, x2](有後續)、第2頁自x2之時刻起仍回 [x2](已見過、有後續)、其後之頁自x2之時刻 + 1起回 [x3](無後續)
        let mkTrade = (id, ts) => ({ trade_id: id, timestamp: ts, instrument_name: 'ETH-8MAR24-3000-P', direction: 'buy', amount: 1, price: 0.01, iv: 50, index_price: 3300, mark_price: 0.01 })
        let x1 = mkTrade('X-1', D1 + 1000)
        let x2 = mkTrade('X-2', D1 + 2000)
        let x3 = mkTrade('X-3', D1 + 3000)
        let starts = []
        let s2 = await startServer((req, res, u) => {
            let st = Number(u.searchParams.get('start_timestamp'))
            starts.push(st)
            let r = null
            if (starts.length === 1) {
                r = { trades: [x1, x2], has_more: true }
            }
            else if (st <= x2.timestamp && starts.length < 6) {
                r = { trades: [x2], has_more: true }
            }
            else {
                r = { trades: [x3], has_more: false }
            }
            return sendJson(res, 200, { jsonrpc: '2.0', result: r })
        })
        try {
            let w = WDwdataDeribit({ minGapMs: 0, hostHistory: s2.host })
            let r = await w.downloadTrades('ETH', 'option', D1, D1 + DAY)
            assert.deepStrictEqual(r.trades.map((t) => t.trade_id), ['X-1', 'X-2', 'X-3'])
            assert.deepStrictEqual(starts, [D1, D1 + 2000, D1 + 2001], `各頁之起點不符 ${starts}`)
            assert.ok(r.pages === 3, '頁數不符')
        }
        finally {
            await s2.close()
        }
    })

    it('D3 saveTrades、readTrades、summarizeRange: 只存已完整之日、續傳不重抓、日終寬限、以使用端之日界取用', async function() {
        let fdTrades = fresh('D3')
        let evs = []
        let wdd = mk({ onTrace: (e) => evs.push(e) })

        //現在 = 03-03 12:00; 寬限10分 ⇒ 已完整之日至03-02(03-03尚未結束); 起日02-29(該日無成交)
        let r = await wdd.saveTrades('ETH', 'option', fdTrades, '2024-02-29')
        assert.deepStrictEqual(r.saved.map((x) => [x.day, x.n, x.dropped]), [['2024-02-29', 0, 0], ['2024-03-01', 28, 0], ['2024-03-02', 18, 0]])
        assert.ok(r.days === 3 && r.skipped === 0 && r.failed.length === 0 && r.halted === null, `回傳不符 ${JSON.stringify(r)}`)
        assert.deepStrictEqual(filesIn(fdTrades), ['2024/2024-02-29.csv.gz', '2024/2024-03-01.csv.gz', '2024/2024-03-02.csv.gz'])
        assert.deepStrictEqual(evs.filter((e) => e.type === 'day').map((e) => [e.day, e.state, e.n]), [['2024-02-29', 'saved', 0], ['2024-03-01', 'saved', 28], ['2024-03-02', 'saved', 18]])

        //檔案內容: gzip之CSV, 首列為欄名, 0筆之日只有欄名; 檔內之成交與正規化後之成交相同
        let text = zlib.gunzipSync(fs.readFileSync(fpOfDay(fdTrades, '2024-03-01'))).toString('utf8')
        let lines = text.split('\n')
        assert.ok(lines[0] === 'ts,id,name,dir,amount,price,iv,index,mark' && lines.length === 30 && lines[29] === '', `CSV之行數不符 ${lines.length}`)
        assert.ok(lines[1].startsWith(`${TRADES[0].timestamp},ETH-1000,ETH-8MAR24-3000-P,`), `首筆不符 ${lines[1]}`)
        assert.ok(zlib.gunzipSync(fs.readFileSync(fpOfDay(fdTrades, '2024-02-29'))).toString('utf8') === 'ts,id,name,dir,amount,price,iv,index,mark\n', '0筆之日應只有欄名')

        //0筆之日為已完整(有檔、非缺); 讀取時不列為缺
        let z = wdd.readTrades(fdTrades, D1 - DAY, D1)
        assert.ok(z.trades.length === 0 && z.missingDays.length === 0, '0筆之日應為已完整')

        //續傳: 已有檔之日不重抓(不送請求)
        srv.requests.length = 0
        evs.length = 0
        let r2 = await wdd.saveTrades('ETH', 'option', fdTrades, '2024-02-29')
        assert.ok(r2.skipped === 3 && r2.saved.length === 0 && srv.requests.length === 0, `續傳不應重抓 ${JSON.stringify(r2)}`)
        assert.deepStrictEqual(evs.filter((e) => e.type === 'day').map((e) => e.state), ['skipped', 'skipped', 'skipped'])

        //日終之寬限: 現在 = 03-04 00:05、寬限10分(預設)⇒ 03-03尚不算完整; 現在 = 03-04 00:10 ⇒ 完整
        fc.set(D1 + 3 * DAY + 300000)
        let r3 = await wdd.saveTrades('ETH', 'option', fdTrades, '2024-03-01')
        assert.ok(r3.days === 2 && r3.saved.length === 0 && r3.skipped === 2, `寬限不符 ${JSON.stringify(r3)}`)
        fc.set(D1 + 3 * DAY + 600000)
        let r4 = await wdd.saveTrades('ETH', 'option', fdTrades, '2024-03-01')
        assert.ok(r4.days === 3 && r4.saved.length === 1 && r4.saved[0].day === '2024-03-03' && r4.saved[0].n === 9, `寬限之界不符 ${JSON.stringify(r4)}`)

        //opt.timeGrace: 寬限可調(數字字串可); 無效改用預設
        //(下載器記得下一次請求可起始之時刻, 時鐘往回撥時須另建下載器)
        let wdd2 = mk()
        let fd2 = fresh('D3b')
        fc.set(D1 + DAY + 1000)
        assert.ok((await wdd2.saveTrades('ETH', 'option', fd2, '2024-03-01', { timeGrace: '1000' })).saved.length === 1, '寬限1000毫秒應已完整')
        let fd3 = fresh('D3c')
        let rg = await wdd2.saveTrades('ETH', 'option', fd3, '2024-03-01', { timeGrace: 'abc' })
        assert.ok(rg.days === 0, `寬限無效應改用預設10分 ${JSON.stringify(rg)}`)

        //opt.dayEnd: 範圍之迄(含)
        let fd4 = fresh('D3d')
        fc.set(D1 + 10 * DAY)
        let r5 = await wdd2.saveTrades('ETH', 'option', fd4, '2024-03-01', { dayEnd: '2024-03-02' })
        assert.deepStrictEqual(r5.saved.map((x) => x.day), ['2024-03-01', '2024-03-02'])
        assert.ok(r5.days === 2, '迄日(含)之範圍不符')

        //起日晚於迄日 ⇒ 空範圍
        let r6 = await wdd2.saveTrades('ETH', 'option', fd4, '2024-03-05', { dayEnd: '2024-03-02' })
        assert.ok(r6.days === 0 && r6.saved.length === 0, '起日晚於迄日應為空範圍')

        //以使用端之日界取用: 台北之03-02 = [03-01 16:00Z, 03-02 16:00Z), 跨兩個UTC日之檔
        fc.set(D1 + 2 * DAY + 12 * H)
        let a = D1 + 16 * H
        let b = a + DAY
        let rd = wdd.readTrades(fdTrades, a, b)
        assert.deepStrictEqual(rd.trades.map((t) => t.id), idsIn(a, b))
        assert.deepStrictEqual(rd.trades, TRADES.filter((t) => t.timestamp >= a && t.timestamp < b).map(normalizeTrade))
        assert.ok(rd.trades.length >= 10 && rd.trades.some((t) => t.ts < D1 + DAY) && rd.trades.some((t) => t.ts >= D1 + DAY), '取樣須跨兩個UTC日')

        //讀取亦為半開區間: 迄點取同毫秒5筆之時刻 ⇒ 該5筆不納入; 起點為同毫秒5筆之時刻 ⇒ 該5筆納入
        let cut = D1 + 14 * H + 777
        let rc = wdd.readTrades(fdTrades, D1, cut)
        assert.deepStrictEqual(rc.trades.map((t) => t.id), idsIn(D1, cut))
        assert.ok(TRADES.filter((t) => t.timestamp === cut).length === 5 && !rc.trades.some((t) => t.ts === cut) && rc.trades.length >= 5, '讀取之迄點不應納入')
        assert.ok(wdd.readTrades(fdTrades, cut, cut + 1).trades.length === 5, '讀取之起點應納入')

        //summarizeRange: 入格與略過之筆數合計 = 讀到之筆數; 取樣內含已過到期之合約(ETH-2MAR24於03-02 08:00Z到期)之成交 ⇒ 略過 >= 1
        let sm = wdd.summarizeRange(fdTrades, a, b)
        let want = aggregateTrades(rd.trades)
        assert.ok(sm.complete && sm.n === want.n && sm.skipped === want.skipped && sm.n + sm.skipped === rd.trades.length && sm.skipped >= 1 && sm.n >= 10, `彙整之筆數不符 ${sm.n} ${sm.skipped} ${rd.trades.length}`)
        assert.deepStrictEqual(sm.cells, want.cells)
        assert.ok(sm.summary.total > 0 && sm.summary.pcr > 0 && sm.summary.pcr < 1, '基本量不符')

        //口徑選項透傳給彙整
        let smStd = wdd.summarizeRange(fdTrades, a, b, { moneyness: 'std' })
        assert.deepStrictEqual(smStd.cells, aggregateTrades(rd.trades, { moneyness: 'std' }).cells)
        assert.throws(() => wdd.summarizeRange(fdTrades, a, b, { moneyness: 'delta' }), /invalid opt\.moneyness/)

        //範圍內有尚未下載之日 ⇒ 標示不完整
        let sm2 = wdd.summarizeRange(fdTrades, D1 + 5 * DAY + 16 * H, D1 + 6 * DAY + 16 * H)
        assert.ok(!sm2.complete && sm2.missingDays.length === 2 && sm2.n === 0 && sm2.missingDays[0] === '2024-03-06', `缺日之標示不符 ${JSON.stringify(sm2.missingDays)}`)

        //迄點恰在UTC日界: 迄點所屬之日(半開區間之外)不列為缺
        assert.deepStrictEqual(wdd.readTrades(fdTrades, D1 + 5 * DAY, D1 + 6 * DAY).missingDays, ['2024-03-06'])
        assert.deepStrictEqual(wdd.readTrades(fdTrades, D1 + 5 * DAY - 1, D1 + 5 * DAY).missingDays, ['2024-03-05'])
    })

    it('D4 saveTrades: 暫存檔不殘留、無效之成交丟棄並計入dropped、檔案損毀時讀取即拋', async function() {
        let fdTrades = fresh('D4')
        let wdd = mk()
        S.junk = true
        let r = await wdd.saveTrades('ETH', 'option', fdTrades, '2024-03-01', { dayEnd: '2024-03-01' })
        assert.deepStrictEqual(r.saved.map((x) => [x.day, x.n, x.dropped]), [['2024-03-01', 28, 1]])
        assert.deepStrictEqual(filesIn(fdTrades), ['2024/2024-03-01.csv.gz'], '不應殘留暫存檔')

        //寫檔失敗(年份夾之位置為檔案, 無法建夾)⇒ 非請求之錯誤以固定訊息reject(無kind, 不列入failed), 且不留下任何檔
        S.junk = false
        let fd3 = fresh('D4c')
        fs.mkdirSync(fd3, { recursive: true })
        fs.writeFileSync(path.join(fd3, '2024'), 'x')
        await assert.rejects(() => wdd.saveTrades('ETH', 'option', fd3, '2024-03-01', { dayEnd: '2024-03-01' }), isWriteErr('failed to write the trade file', 'ENOTDIR'))
        assert.deepStrictEqual(filesIn(fd3), ['2024'], '寫檔失敗不應殘留暫存檔')

        //檔案損毀: 欄名不符、欄數不符、非gzip ⇒ 讀取即拋(訊息不帶內容與路徑)
        let fd5 = fresh('D4e')
        let put = (day, buf) => {
            let fp = fpOfDay(fd5, day)
            fs.mkdirSync(path.dirname(fp), { recursive: true })
            fs.writeFileSync(fp, buf)
        }
        put('2024-03-01', zlib.gzipSync(Buffer.from('a,b\n1,2\n')))
        assert.throws(() => wdd.readTrades(fd5, D1, D1 + 1), (e) => e.message === 'invalid trade file: unexpected header')
        put('2024-03-01', zlib.gzipSync(Buffer.from('ts,id,name,dir,amount,price,iv,index,mark\n1,a\n')))
        assert.throws(() => wdd.readTrades(fd5, D1, D1 + 1), (e) => e.message === 'invalid trade file: unexpected row')
        //時刻欄為空或純空白之列(Number為0, 曾得ts 0而被區間濾掉、不報錯)⇒ 讀取即拋
        for (let ts of ['', '   ']) {
            put('2024-03-01', zlib.gzipSync(Buffer.from(`ts,id,name,dir,amount,price,iv,index,mark\n${ts},a,ETH-8MAR24-3000-P,buy,1,0.01,50,3300,0.01\n`)))
            assert.throws(() => wdd.readTrades(fd5, D1, D1 + 1), (e) => e.message === 'invalid trade file: unexpected row', `時刻欄「${ts}」應拋`)
        }
        put('2024-03-01', Buffer.from('not gzip'))
        assert.throws(() => wdd.readTrades(fd5, D1, D1 + 1), (e) => !e.message.includes('2024-03-01'))
    })

    it('D5 saveTrades之失敗與停止: 失敗之日不寫檔; 維護或流量限制用盡即停止, 未送者為notRequested; 連續連線層失敗達netFailTimes即停止; 其餘失敗不停止; 恢復後只補未完成之日; 流量限制後同一行程之他下載器於停抓期間亦不送出', async function() {
        let wdd = mk()
        let evs = []
        let wdt = mk({ onTrace: (e) => evs.push(e) })

        //維護(503): 停止本次之後續請求, 未送者列為notRequested; 失敗之日不寫檔
        let fd2 = fresh('D5a')
        S.badDays = new Set(['2024-03-02'])
        fc.set(D1 + 3 * DAY + 12 * H)
        let f = await wdt.saveTrades('ETH', 'option', fd2, '2024-03-01')
        assert.deepStrictEqual(f.saved.map((x) => x.day), ['2024-03-01'])
        assert.deepStrictEqual(f.failed.map((x) => [x.day, x.kind, x.attempts]), [['2024-03-02', 'maintenance', 2], ['2024-03-03', 'notRequested', 0]])
        assert.ok(f.halted === 'maintenance' && !fs.existsSync(fpOfDay(fd2, '2024-03-02')) && !fs.existsSync(fpOfDay(fd2, '2024-03-03')), '失敗之日不應有檔')
        assert.deepStrictEqual(evs.filter((e) => e.type === 'halt').map((e) => [e.day, e.reason]), [['2024-03-02', 'maintenance']])
        assert.deepStrictEqual(evs.filter((e) => e.type === 'day').map((e) => [e.day, e.state, e.kind]), [['2024-03-01', 'saved', null], ['2024-03-02', 'failed', 'maintenance'], ['2024-03-03', 'notRequested', 'notRequested']])

        //恢復後再跑: 只補未完成之日
        S.badDays = new Set()
        let f2 = await wdd.saveTrades('ETH', 'option', fd2, '2024-03-01')
        assert.deepStrictEqual(f2.saved.map((x) => [x.day, x.n]), [['2024-03-02', 18], ['2024-03-03', 9]])
        assert.ok(f2.skipped === 1 && f2.failed.length === 0 && f2.halted === null, '補抓之回傳不符')

        //流量限制(429)用盡重試 ⇒ 停止
        let fd3 = fresh('D5b')
        S.limitDays = new Set(['2024-03-01'])
        let g = await wdd.saveTrades('ETH', 'option', fd3, '2024-03-01')
        assert.deepStrictEqual(g.failed.map((x) => [x.day, x.kind]), [['2024-03-01', 'rateLimited'], ['2024-03-02', 'notRequested'], ['2024-03-03', 'notRequested']])
        assert.ok(g.halted === 'rateLimited' && g.saved.length === 0, `流量限制之處置不符 ${JSON.stringify(g)}`)

        //停抓10分鐘: 期間內同一行程之他下載器(同一主機)亦不送出, 期滿即恢復
        S.limitDays = new Set()
        srv.requests.length = 0
        let hw = mk()
        fc.set(fc.now() + 400000)
        let h = await hw.saveTrades('ETH', 'option', fd3, '2024-03-01')
        assert.deepStrictEqual(h.failed.map((x) => [x.day, x.kind, x.httpStatus, x.attempts]), [['2024-03-01', 'rateLimited', null, 0], ['2024-03-02', 'notRequested', null, 0], ['2024-03-03', 'notRequested', null, 0]])
        assert.ok(h.halted === 'rateLimited' && srv.requests.length === 0 && hw.stats.requests === 0, `停抓期間不應送出 ${JSON.stringify(h)}`)
        fc.set(fc.now() + 200000)
        let h2 = await hw.saveTrades('ETH', 'option', fd3, '2024-03-01')
        assert.ok(h2.saved.length === 3 && h2.failed.length === 0 && h2.halted === null, `停抓期滿應恢復 ${JSON.stringify(h2)}`)

        //連線層失敗: 連續netFailTimes日才停止, 中間有成功者歸零
        let fd4 = fresh('D5c')
        S.netDays = new Set(['2024-02-27', '2024-02-29', '2024-03-01'])
        let n = await mk({ retryTimes: 0 }).saveTrades('ETH', 'option', fd4, '2024-02-27', { netFailTimes: 2 })
        assert.deepStrictEqual(n.failed.map((x) => [x.day, x.kind, x.attempts]), [['2024-02-27', 'network', 1], ['2024-02-29', 'network', 1], ['2024-03-01', 'network', 1], ['2024-03-02', 'notRequested', 0], ['2024-03-03', 'notRequested', 0]])
        assert.deepStrictEqual(n.saved.map((x) => x.day), ['2024-02-28'])
        assert.ok(n.halted === 'network', '連續2日連線層失敗應停止')

        //netFailTimes為0: 不停止
        let fd5 = fresh('D5d')
        S.netDays = new Set(['2024-02-27', '2024-02-28', '2024-02-29', '2024-03-01'])
        let n0 = await mk({ retryTimes: 0 }).saveTrades('ETH', 'option', fd5, '2024-02-27', { netFailTimes: 0 })
        assert.ok(n0.halted === null && n0.failed.length === 4 && n0.saved.map((x) => x.day).join() === '2024-03-02,2024-03-03', `netFailTimes為0不應停止 ${JSON.stringify(n0)}`)

        //預設netFailTimes為3: 連續2日失敗不停止, 第3日起停止
        let fd6 = fresh('D5e')
        S.netDays = new Set(['2024-02-27', '2024-02-28'])
        let nd = await mk({ retryTimes: 0 }).saveTrades('ETH', 'option', fd6, '2024-02-27')
        assert.ok(nd.halted === null && nd.failed.length === 2 && nd.saved.length === 4, '連續2日失敗不應停止')
        let fd7 = fresh('D5f')
        S.netDays = new Set(['2024-02-27', '2024-02-28', '2024-02-29'])
        let nd3 = await mk({ retryTimes: 0 }).saveTrades('ETH', 'option', fd7, '2024-02-27')
        assert.ok(nd3.halted === 'network' && nd3.failed.length === 6 && nd3.failed.filter((x) => x.kind === 'notRequested').length === 3 && nd3.saved.length === 0, '連續3日失敗應停止')

        //5xx用盡、回應格式不符、同毫秒筆數達單頁上限: 列入failed而不停止, 下一日照常
        let fd8 = fresh('D5g')
        S.netDays = new Set()
        S.errDays = new Set(['2024-03-01'])
        S.shapeDays = new Set(['2024-03-02'])
        let m = await wdd.saveTrades('ETH', 'option', fd8, '2024-03-01')
        assert.deepStrictEqual(m.failed.map((x) => [x.day, x.kind, x.httpStatus, x.attempts]), [['2024-03-01', 'httpError', 500, 2], ['2024-03-02', 'invalidResponse', 200, 1]])
        assert.ok(m.halted === null && m.saved.map((x) => x.day).join() === '2024-03-03', `5xx與格式不符不應停止 ${JSON.stringify(m)}`)
        let fd9 = fresh('D5h')
        S.errDays = new Set()
        S.shapeDays = new Set()
        let pg = await wdd.saveTrades('ETH', 'option', fd9, '2024-03-01', { count: 3 })
        assert.deepStrictEqual(pg.failed.map((x) => [x.day, x.kind, x.attempts]), [['2024-03-01', 'pagingLimit', 0]])
        assert.ok(pg.halted === null && pg.saved.map((x) => x.day).join() === '2024-03-02,2024-03-03' && !fs.existsSync(fpOfDay(fd9, '2024-03-01')), `pagingLimit之處置不符 ${JSON.stringify(pg)}`)

        //400(種類不被接受): 列入failed、不重試
        srv.requests.length = 0
        let fd10 = fresh('D5i')
        let bad = await wdd.saveTrades('ETH', 'bad', fd10, '2024-03-01', { dayEnd: '2024-03-01' })
        assert.ok(bad.failed.length === 1 && bad.failed[0].kind === 'badRequest' && bad.failed[0].attempts === 1 && srv.requests.length === 1 && bad.halted === null, `400之處置不符 ${JSON.stringify(bad)}`)
    })

    it('D6 saveTrades之必須參數與選項: 無效即reject(先於任何請求與寫檔), 訊息不帶輸入值', async function() {
        let fd = fresh('D6')
        let wdd = mk()
        let secret = 'sec-ret-val'
        let bad = async (args, msg) => {
            await assert.rejects(() => wdd.saveTrades(...args), (e) => e.message === msg && !e.message.includes(secret))
        }
        await bad(['', 'option', fd, '2024-03-01'], 'invalid currency: must be a non-empty string')
        await bad(['ETH', undefined, fd, '2024-03-01'], 'invalid kind: must be a non-empty string')
        await bad(['ETH', 'option', 5, '2024-03-01'], 'invalid fdTrades: must be a non-empty string')
        await bad(['ETH', 'option', 'a\0b', '2024-03-01'], 'invalid fdTrades: must be a non-empty string')
        await bad(['ETH', 'option', fd, secret], 'invalid dayStart: must be a day string in YYYY-MM-DD')
        await bad(['ETH', 'option', fd, '2024-3-1'], 'invalid dayStart: must be a day string in YYYY-MM-DD')
        await bad(['ETH', 'option', fd, '2024-02-30'], 'invalid dayStart: must be a day string in YYYY-MM-DD')
        await bad(['ETH', 'option', fd, undefined], 'invalid dayStart: must be a day string in YYYY-MM-DD')

        //dayEnd決定下載之範圍: 給了而無效即拋, 不改用預設; undefined與null為未給
        await bad(['ETH', 'option', fd, '2024-03-01', { dayEnd: secret }], 'invalid opt.dayEnd: must be a day string in YYYY-MM-DD')
        await bad(['ETH', 'option', fd, '2024-03-01', { dayEnd: 20240301 }], 'invalid opt.dayEnd: must be a day string in YYYY-MM-DD')

        //dspec 輸入參數之檢測機制 §4 V4: 含決定下載範圍之dayEnd, 故opt非一般物件即reject(不以預設之範圍下載); dayEnd讀取拋錯即reject(訊息不帶拋出之內容)
        let pr = Proxy.revocable({}, {})
        pr.revoke()
        for (let o of [pr.proxy, [], new Map([['dayEnd', '2024-03-01']]), Object.create({ dayEnd: '2024-03-01' })]) {
            await bad(['ETH', 'option', fd, '2024-03-01', o], 'invalid opt: must be a readable object')
        }
        let boom = Object.defineProperty({}, 'dayEnd', {
            enumerable: true,
            get() {
                throw new Error(secret)
            },
        })
        await bad(['ETH', 'option', fd, '2024-03-01', boom], 'invalid opt.dayEnd: must be a day string in YYYY-MM-DD')
        assert.ok(srv.requests.length === 0 && !fs.existsSync(fd), '必須參數無效時不應送請求或建夾')
        assert.ok((await wdd.saveTrades('ETH', 'option', fd, '2024-03-01', { dayEnd: null })).saved.length === 2, 'dayEnd為null應視為未給')
        assert.ok((await wdd.saveTrades('ETH', 'option', fd, '2024-03-01', null)).skipped === 2, 'opt為null應視為未給')
        assert.ok((await wdd.saveTrades('ETH', 'option', fd, '2024-03-01')).skipped === 2, 'opt未給應可')

        //readTrades之必須參數
        assert.throws(() => wdd.readTrades('', D1, D1 + 1), /invalid fdTrades/)
        assert.throws(() => wdd.readTrades(fd, 'x', D1 + 1), /invalid tStart/)
        assert.throws(() => wdd.readTrades(fd, D1, D1), (e) => e.message === 'invalid tEnd: must be greater than tStart')
        assert.throws(() => wdd.summarizeRange(fd, D1, D1 - 1), /invalid tEnd/)
    })

    it('D7 並行與觀察: 同一下載器之並行saveTrades共用節流, 事件與回傳一致, 請求數累計', async function() {
        let fdA = fresh('D7a')
        let fdB = fresh('D7b')
        let evs = []
        let wdd = mk({ minGapMs: 220, onTrace: (e) => evs.push(e) })
        fc.set(D1 + 5 * DAY)
        let [ra, rb] = await Promise.all([
            wdd.saveTrades('ETH', 'option', fdA, '2024-03-01', { dayEnd: '2024-03-01' }),
            wdd.saveTrades('ETH', 'option', fdB, '2024-03-02', { dayEnd: '2024-03-03' }),
        ])
        assert.ok(ra.saved.length === 1 && ra.saved[0].n === 28 && rb.saved.length === 2 && rb.saved[0].n === 18 && rb.saved[1].n === 9, `並行之回傳不符 ${JSON.stringify([ra, rb])}`)
        assert.ok(wdd.stats.requests === 3 && srv.requests.length === 3, `請求數不符 ${wdd.stats.requests} ${srv.requests.length}`)

        //3次請求(共用同一節流)之起始各相隔至少220: 第1次不等; 第2次(另一呼叫之首次)等220; 第3次(前一次完成後)距第2次之起始再等220 ⇒ 虛擬時鐘共前進440
        assert.deepStrictEqual(evs.filter((e) => e.type === 'throttle').map((e) => e.wait), [220, 220])
        assert.ok(fc.now() === D1 + 5 * DAY + 440, `虛擬時鐘應前進440 ${fc.now() - (D1 + 5 * DAY)}`)
        assert.ok(evs.filter((e) => e.type === 'attempt').every((e) => e.kind === 'ok'), '各次嘗試應皆成功')
    })

    it('D8 downloadVolIndex、saveVolIndex: 區間為半開[tStart, tEnd)、依continuation往前續頁、不重不漏、存成CSV、解析度之檢測', async function() {
        let wdd = mk()

        //區間為半開[tStart, tEnd): 恰在tStart之點入、恰在tEnd之點不入(假伺服器之迄為含, 故回應含恰在tEnd之點, 須由本端濾除);
        //交易所之迄仍送tEnd; 每次回應至多50點 ⇒ 回應共121點須3次請求, 保留120點
        let a = D1 + 10 * H
        let b = D1 + 130 * H
        assert.ok(DVOL.some((p) => p[0] === a) && DVOL.some((p) => p[0] === b), '夾具須有恰在起點與迄點之點')
        let d = await wdd.downloadVolIndex('ETH', a, b)
        assert.deepStrictEqual(d, DVOL.filter((p) => p[0] >= a && p[0] < b))
        assert.ok(d.length === 120 && d[0][0] === a && d[d.length - 1][0] === b - H && srv.requests.length === 3, `點數或請求數不符 ${d.length} ${srv.requests.length}`)
        let q0 = new URL(srv.requests[0].url, 'http://127.0.0.1').searchParams
        assert.ok(q0.get('currency') === 'ETH' && q0.get('resolution') === '3600' && q0.get('start_timestamp') === String(a) && q0.get('end_timestamp') === String(b), `第1次查詢不符 ${q0}`)
        let q1 = new URL(srv.requests[1].url, 'http://127.0.0.1').searchParams
        assert.ok(Number(q1.get('end_timestamp')) < b && q1.get('start_timestamp') === String(a), '續頁之迄應為continuation')

        //相鄰兩區間[a, m)與[m, b)之結果相接, 不重不漏(m上之點只屬後一區間)
        let m = D1 + 70 * H
        let dA = await wdd.downloadVolIndex('ETH', a, m)
        let dB = await wdd.downloadVolIndex('ETH', m, b)
        assert.ok(dA.length === 60 && dB.length === 60 && dA[dA.length - 1][0] === m - H && dB[0][0] === m, `相鄰區間之邊界不符 ${dA.length} ${dB.length}`)
        assert.deepStrictEqual([...dA, ...dB], d)
        assert.deepStrictEqual(await wdd.downloadVolIndex('ETH', m - H, m), [DVOL.find((p) => p[0] === m - H)], '恰在迄點之點不入, 恰在起點之點入')

        //起點晚於點1毫秒 ⇒ 該點不入; 迄點晚於點1毫秒 ⇒ 該點入
        assert.deepStrictEqual((await wdd.downloadVolIndex('ETH', a + 1, a + H + 1)).map((p) => p[0]), [a + H])
        assert.deepStrictEqual((await wdd.downloadVolIndex('ETH', a, a + 1)).map((p) => p[0]), [a])

        //存成CSV(欄: ts,open,high,low,close; 區間同上為半開, 末列為b - 1小時)
        let fp = path.join(fresh('D8'), 'ETH', 'volindex_3600.csv')
        let r = await wdd.saveVolIndex('ETH', fp, a, b)
        let lines = fs.readFileSync(fp, 'utf8').trim().split('\n')
        assert.ok(r.n === 120 && r.from === new Date(a).toISOString() && r.to === new Date(b - H).toISOString() && lines.length === 121 && lines[0] === 'ts,open,high,low,close' && lines[1] === d[0].join(',') && lines[120] === d[119].join(','), 'CSV不符')
        assert.deepStrictEqual(filesIn(path.dirname(path.dirname(fp))), ['ETH/volindex_3600.csv'], '不應殘留暫存檔')

        //相鄰兩區間各存一檔: 兩檔之資料列相接後與整段相同(邊界點不重複)
        let fpA = path.join(fresh('D8a'), 'a.csv')
        let fpB = path.join(fresh('D8c'), 'b.csv')
        await wdd.saveVolIndex('ETH', fpA, a, m)
        await wdd.saveVolIndex('ETH', fpB, m, b)
        let rowsOf = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').slice(1)
        assert.deepStrictEqual([...rowsOf(fpA), ...rowsOf(fpB)], lines.slice(1))

        //回應夾帶範圍外之點(起點之前、迄點之後)時濾除
        S.extra = true
        let d2 = await wdd.downloadVolIndex('ETH', a, b)
        S.extra = false
        assert.deepStrictEqual(d2, d)

        //continuation為尚未回傳之下一個較早之點之時刻本身(含): 該點不得漏
        S.contExact = true
        let d5 = await wdd.downloadVolIndex('ETH', a, b)
        S.contExact = false
        assert.deepStrictEqual(d5, d)

        //continuation與前一頁重疊(含上一頁最早之點)時依時刻去重; continuation不小於本次之迄時即停止(不無窮續頁)
        S.overlap = true
        let d3 = await wdd.downloadVolIndex('ETH', a, b)
        S.overlap = false
        assert.deepStrictEqual(d3, d)
        S.stuck = true
        srv.requests.length = 0
        let d4 = await wdd.downloadVolIndex('ETH', a, b)
        S.stuck = false
        assert.ok(srv.requests.length === 1 && d4.length === 49, `continuation不小於迄時應停止(單頁50點中恰在迄點者不入) ${srv.requests.length} ${d4.length}`)

        //範圍內無資料 ⇒ 只有欄名之檔, n為0
        let fp2 = path.join(fresh('D8b'), 'v.csv')
        let r2 = await wdd.saveVolIndex('ETH', fp2, D1 + 500 * H, D1 + 501 * H)
        assert.ok(r2.n === 0 && r2.from === null && r2.to === null && fs.readFileSync(fp2, 'utf8') === 'ts,open,high,low,close\n', '無資料之檔不符')

        //解析度: 預設3600; 可給秒數(數字或數字字串)與'1D'; 給了而無效即拋(不送請求)
        srv.requests.length = 0
        await wdd.downloadVolIndex('ETH', a, a + H, { resolution: 60 })
        await wdd.downloadVolIndex('ETH', a, a + H, { resolution: '43200' })
        await wdd.downloadVolIndex('ETH', a, a + H, { resolution: '1D' })
        await wdd.downloadVolIndex('ETH', a, a + H, { resolution: null })
        assert.deepStrictEqual(srv.requests.map((q) => new URL(q.url, 'http://127.0.0.1').searchParams.get('resolution')), ['60', '43200', '1D', '3600'])
        srv.requests.length = 0
        let secret = 'sec-ret-val'
        for (let bad of [secret, 0, -60, 1.5, '1d', true, {}]) {
            await assert.rejects(() => wdd.downloadVolIndex('ETH', a, a + H, { resolution: bad }), (e) => e.message === 'invalid opt.resolution: must be a positive integer in seconds or 1D' && !e.message.includes(secret))
        }

        //dspec 輸入參數之檢測機制 §4 V4: resolution讀取拋錯即reject; opt非一般物件即reject(含決定取樣間隔之resolution), 存檔者不建夾
        let boom = Object.defineProperty({}, 'resolution', {
            enumerable: true,
            get() {
                throw new Error(secret)
            },
        })
        await assert.rejects(() => wdd.downloadVolIndex('ETH', a, a + H, boom), (e) => e.message === 'invalid opt.resolution: must be a positive integer in seconds or 1D')
        let pr = Proxy.revocable({}, {})
        pr.revoke()
        let fdNo = path.join(fresh('D8c'), 'sub')
        for (let o of [pr.proxy, [], new Map(), Object.create({ resolution: 60 })]) {
            await assert.rejects(() => wdd.downloadVolIndex('ETH', a, a + H, o), (e) => e.message === 'invalid opt: must be a readable object')
            await assert.rejects(() => wdd.saveVolIndex('ETH', path.join(fdNo, 'v.csv'), a, a + H, o), (e) => e.message === 'invalid opt: must be a readable object')
        }
        assert.ok(!fs.existsSync(fdNo), '選項無效時不應建夾')
        assert.ok(srv.requests.length === 0, '解析度無效時不應送請求')

        //必須參數
        await assert.rejects(() => wdd.downloadVolIndex('', a, b), /invalid currency/)
        await assert.rejects(() => wdd.downloadVolIndex('ETH', b, a), (e) => e.message === 'invalid tEnd: must be greater than tStart')
        await assert.rejects(() => wdd.saveVolIndex('ETH', '', a, b), /invalid fp/)
        await assert.rejects(() => wdd.saveVolIndex('ETH', fp, 'x', b), /invalid tStart/)
    })

    it('D9 WDwdataDeribit之選項: 主機決定下載來源, 給了而無效或讀取拋錯即拋(不改用預設), opt非一般物件即拋, 已移除之opt.proxy給了即拋; 訊息不帶輸入值; 主機之尾端斜線與路徑', async function() {
        let secret = 'sec-ret-val'
        let bad = (o, msg) => assert.throws(() => WDwdataDeribit(o), (e) => e.message === msg && !e.message.includes(secret))
        let hostMsg = (k) => `invalid opt.${k}: must be an http(s) url without credentials, query or hash`
        let proxyMsg = 'invalid opt.proxy: not supported, use NODE_USE_ENV_PROXY=1 with HTTPS_PROXY'
        bad({ hostHistory: secret }, hostMsg('hostHistory'))
        bad({ hostHistory: 'history.deribit.com' }, hostMsg('hostHistory'))
        bad({ hostHistory: 'ftp://history.deribit.com' }, hostMsg('hostHistory'))
        bad({ hostHistory: 'https://u:p@history.deribit.com' }, hostMsg('hostHistory'))
        bad({ hostHistory: 'https://history.deribit.com/?a=1' }, hostMsg('hostHistory'))
        bad({ hostHistory: 'https://history.deribit.com/#x' }, hostMsg('hostHistory'))
        bad({ hostHistory: 5 }, hostMsg('hostHistory'))
        bad({ hostLive: '' }, hostMsg('hostLive'))
        bad({ proxy: secret }, proxyMsg)
        bad({ proxy: { protocol: 'https', host: 'proxy.example', port: 8080, auth: { username: 'u', password: secret } } }, proxyMsg)
        bad({ proxy: false }, proxyMsg)

        //dspec 輸入參數之檢測機制 §4 V4鍵層: 讀取拋錯(存取器拋錯)即拋該鍵之訊息, 不改用預設主機; 代理無從得知是否給了, 不靜默直連
        let boom = (k) => Object.defineProperty({}, k, {
            enumerable: true,
            get() {
                throw new Error(secret)
            },
        })
        bad(boom('hostHistory'), hostMsg('hostHistory'))
        bad(boom('hostLive'), hostMsg('hostLive'))
        bad(boom('proxy'), proxyMsg)

        //V4: 含決定下載來源之主機, 故opt非一般物件(已撤銷之Proxy、陣列、類別實例、Map、自訂原型之物件、函數、原始值)即拋; 無原型之一般物件照讀
        let pr = Proxy.revocable({}, {})
        pr.revoke()
        class Cfg {
            constructor() {
                this.hostHistory = 'https://h.example'
            }
        }
        for (let o of [pr.proxy, [], new Cfg(), new Map(), Object.create({ hostHistory: 'https://h.example' }), () => 0, 5, 'x', true]) {
            bad(o, 'invalid opt: must be a readable object')
        }
        let np = Object.create(null)
        np.hostLive = secret
        bad(np, hostMsg('hostLive'))

        //主機之選項先於代理之拒絕(各自之訊息)
        bad({ hostHistory: secret, proxy: {} }, hostMsg('hostHistory'))

        //undefined、null為未給
        assert.ok(WDwdataDeribit({ hostHistory: undefined, hostLive: null, proxy: null }) && WDwdataDeribit({ proxy: undefined }) && WDwdataDeribit(null) && WDwdataDeribit(), 'undefined與null應視為未給')

        //主機之尾端斜線與路徑前綴: 請求之路徑為 <路徑前綴>/api/v2/public/...
        let wdd = WDwdataDeribit({ minGapMs: 0, hostHistory: `${host}/`, hostLive: `${host}///` })
        srv.requests.length = 0
        await wdd.downloadTrades('ETH', 'option', D1, D1 + DAY)
        await wdd.downloadVolIndex('ETH', D1, D1 + H)
        assert.ok(srv.requests[0].url.startsWith('/api/v2/public/get_last_trades_by_currency_and_time?') && srv.requests[1].url.startsWith('/api/v2/public/get_volatility_index_data?'), `路徑不符 ${srv.requests.map((q) => q.url)}`)
        let p2 = WDwdataDeribit({ minGapMs: 0, hostHistory: `${host}/pre/fix/` })
        srv.requests.length = 0
        await assert.rejects(() => p2.downloadTrades('ETH', 'option', D1, D1 + 1), (e) => e.kind === 'httpError' && e.httpStatus === 404)
        assert.ok(srv.requests[0].url.startsWith('/pre/fix/api/v2/public/get_last_trades_by_currency_and_time?'), `路徑前綴不符 ${srv.requests[0].url}`)

        //debug: 請求端選項無效時警告, 不含輸入值
        let msgs = []
        WDwdataDeribit({ minGapMs: secret, debug: true, funLog: (m) => msgs.push(m) })
        assert.ok(msgs.length === 1 && msgs[0].includes('invalid opt.minGapMs') && !msgs[0].includes(secret), `警告不符 ${JSON.stringify(msgs)}`)
        assert.deepStrictEqual(Object.keys(wdd), ['downloadTrades', 'getTradesStart', 'saveTrades', 'readTrades', 'summarizeRange', 'aggregateTrades', 'summarizeCells', 'parseInstrument', 'downloadVolIndex', 'saveVolIndex', 'stats'])
    })

    it('D10 歷史主機與即時主機: 逐筆成交(下載與逐日存檔)走hostHistory, 波動指數(下載與存檔)走hostLive(兩者各為獨立之伺服器)', async function() {
        fresh('D10t')
        let live = await startServer((req, res, u) => {
            if (u.pathname === '/api/v2/public/get_volatility_index_data') {
                return sendJson(res, 200, { jsonrpc: '2.0', result: { data: [[D1, 1, 2, 0.5, 1.5]], continuation: null } })
            }
            return sendJson(res, 404, { jsonrpc: '2.0', error: { code: -32601, message: 'x' } })
        })
        try {
            let wdd = WDwdataDeribit({ minGapMs: 0, hostHistory: host, hostLive: live.host })
            let t = await wdd.downloadTrades('ETH', 'option', D1, D1 + DAY)
            let v = await wdd.downloadVolIndex('ETH', D1, D1 + H)
            let fp = path.join(fresh('D10'), 'v.csv')
            await wdd.saveVolIndex('ETH', fp, D1, D1 + H)
            let sv = await wdd.saveTrades('ETH', 'option', path.join(FD, 'D10t'), '2024-03-01', { dayEnd: '2024-03-01' })
            let start = await wdd.getTradesStart('ETH', 'option') //查最早成交亦屬歷史主機
            assert.ok(t.trades.length === 28 && v.length === 1 && fs.readFileSync(fp, 'utf8').split('\n')[1] === `${D1},1,2,0.5,1.5` && sv.saved.length === 1 && sv.saved[0].n === 28 && start === EARLY.timestamp, '各主機之回應不符')
            assert.ok(srv.requests.length === 3 && srv.requests.every((r) => r.url.includes('get_last_trades')) && live.requests.length === 2 && live.requests.every((r) => r.url.includes('get_volatility_index_data')), `請求之主機不符 ${srv.requests.length} ${live.requests.length}`)
            assert.ok(wdd.stats.requests === 5, '請求數應跨主機累計')
        }
        finally {
            await live.close()
        }
    })

    it('D11 日之清單(saveTrades逐日、readTrades之缺日): 跨月跨年與閏年、起訖相同、起晚於迄、年份0000~0099、時間戳之兩端、非真實存在之日', async function() {
        let startOf = (day) => Date.parse(`${day}T00:00:00Z`)
        let msgDay = (name) => `invalid ${name}: must be a day string in YYYY-MM-DD`

        //現在 = 2101-01-01(取樣之日皆已完整): 清單須與手算者相同, 每日一個請求, 起訖為該日之[00:00, 次日00:00)
        //本案驗日之清單, 與供應範圍無關: 假伺服器令每日皆有一筆成交(無回空之日, 不查最早)
        S.fill = true
        fc.set(Date.UTC(2101, 0, 1))
        let wdd = mk()
        let spans = [
            ['2023-12-30', '2024-01-02', ['2023-12-30', '2023-12-31', '2024-01-01', '2024-01-02']], //跨年
            ['2024-04-30', '2024-05-01', ['2024-04-30', '2024-05-01']], //跨月
            ['2024-02-28', '2024-03-01', ['2024-02-28', '2024-02-29', '2024-03-01']], //閏年
            ['2023-02-28', '2023-03-01', ['2023-02-28', '2023-03-01']], //平年
            ['2000-02-28', '2000-03-01', ['2000-02-28', '2000-02-29', '2000-03-01']], //400整除之世紀年為閏年
            ['2100-02-28', '2100-03-01', ['2100-02-28', '2100-03-01']], //100整除之世紀年非閏年
            ['2024-03-15', '2024-03-15', ['2024-03-15']], //起訖相同
            ['2024-03-16', '2024-03-15', []], //起晚於迄
            ['0099-12-31', '0100-01-01', ['0099-12-31', '0100-01-01']], //年份0000~0099不對映為1900年代
            ['0000-01-01', '0000-01-01', ['0000-01-01']], //可表示之最早日
        ]
        for (let i = 0; i < spans.length; i++) {
            let [s, e, want] = spans[i]
            let fd = fresh(`D11a${i}`)
            srv.requests.length = 0
            let r = await wdd.saveTrades('ETH', 'option', fd, s, { dayEnd: e })
            assert.deepStrictEqual(r.saved.map((x) => x.day), want, `${s}~${e}之日清單`)
            assert.ok(r.days === want.length && r.skipped === 0 && r.failed.length === 0, `${s}~${e}之回傳 ${JSON.stringify(r)}`)
            assert.deepStrictEqual(filesIn(fd), want.map((d) => `${d.slice(0, 4)}/${d}.csv.gz`), `${s}~${e}之每日檔`)
            assert.deepStrictEqual(tradeQs().map((q) => [q.get('start_timestamp'), q.get('end_timestamp')]), want.map((d) => [String(startOf(d)), String(startOf(d) + DAY - 1)]), `${s}~${e}之請求起訖`)
        }

        //迄於最近一個已完整之日(現在減寬限所在UTC日之前一日), 跨年界: 寬限(預設10分)恰過即含12-31; 給了晚於它之dayEnd者亦以它為迄
        let at = Date.UTC(2024, 0, 1, 0, 10)
        let lasts = [
            [at, '2023-12-31', {}, ['2023-12-31']],
            [at - 1, '2023-12-31', {}, []],
            [at - 1, '2023-12-30', {}, ['2023-12-30']],
            [at, '2023-12-30', { dayEnd: '2024-01-05' }, ['2023-12-30', '2023-12-31']],
            [at, '2023-12-30', { dayEnd: '2023-12-30' }, ['2023-12-30']],
            [at - 1, '2023-12-29', { dayEnd: '2023-12-31' }, ['2023-12-29', '2023-12-30']],
            //寬限滿一日以上者整段計入: 1日 ⇒ 迄於03-01(不是03-02); 上限2147483647毫秒(約24.86日) ⇒ 迄於02-06
            [Date.UTC(2024, 2, 3, 0, 10), '2024-03-01', { timeGrace: '86400000' }, ['2024-03-01']],
            [Date.UTC(2024, 2, 3), '2024-02-05', { timeGrace: 2147483647 }, ['2024-02-05', '2024-02-06']],
        ]
        for (let i = 0; i < lasts.length; i++) {
            let [now, dayStart, opt, want] = lasts[i]
            fc.set(now) //時鐘往回撥, 須另建下載器
            let r = await mk().saveTrades('ETH', 'option', fresh(`D11b${i}`), dayStart, opt)
            assert.deepStrictEqual(r.saved.map((x) => x.day), want, `第${i}案之日清單`)
            assert.ok(r.days === want.length, `第${i}案之日數 ${r.days}`)
        }

        //系統時鐘超出年份9999(now − timeGrace之UTC日非4位數年份): 無法表示之日, 視為沒有已完整之日, 不送請求(規則帳本R15之已知差異)
        fc.set(253402300800000 + 600000)
        srv.requests.length = 0
        let rFar = await mk().saveTrades('ETH', 'option', fresh('D11e'), '9999-12-30', { dayEnd: '9999-12-30' })
        assert.ok(rFar.days === 0 && rFar.saved.length === 0 && srv.requests.length === 0, `超出年份9999之時鐘 ${JSON.stringify(rFar)}`)

        //非真實存在之日、非標準寫法、非原始字串: dayStart與dayEnd皆拋, 不送請求、不建夾
        srv.requests.length = 0
        let fdBad = fresh('D11c')
        let notDays = ['2023-02-29', '2100-02-29', '2024-04-31', '2024-13-01', '2024-00-10', '2024-01-00', '10000-01-01', '-000001-01-01', ' 2024-03-01', '2024-03-01\n', '2024-03-01T00', '', 20240301, Object('2024-03-01'), ['2024-03-01']]
        for (let i = 0; i < notDays.length; i++) {
            await assert.rejects(() => wdd.saveTrades('ETH', 'option', fdBad, notDays[i]), (e) => e.message === msgDay('dayStart'), `第${i}種dayStart`)
            await assert.rejects(() => wdd.saveTrades('ETH', 'option', fdBad, '2024-03-01', { dayEnd: notDays[i] }), (e) => e.message === msgDay('opt.dayEnd'), `第${i}種dayEnd`)
        }
        assert.ok(srv.requests.length === 0 && !fs.existsSync(fdBad), '無效之日不應送請求或建夾')

        //readTrades之缺日 = [tStart, tEnd)所及之UTC日(含起訖同日者)
        let fdR = fresh('D11d')
        let miss = (a, b) => wdd.readTrades(fdR, a, b).missingDays
        let reads = [
            [Date.parse('2023-12-31T12:00:00Z'), Date.parse('2024-01-01T12:00:00Z'), ['2023-12-31', '2024-01-01']],
            [startOf('2024-02-28'), startOf('2024-03-01'), ['2024-02-28', '2024-02-29']],
            [startOf('2023-02-28'), startOf('2023-03-01') + 1, ['2023-02-28', '2023-03-01']],
            [startOf('2024-03-15'), startOf('2024-03-16'), ['2024-03-15']],
            [startOf('2024-03-15') + H, startOf('2024-03-15') + H + 1, ['2024-03-15']],
            [-1, 1, ['1969-12-31', '1970-01-01']],
            [startOf('0100-01-01') - 1, startOf('0100-01-01') + 1, ['0099-12-31', '0100-01-01']],
            [-62167219200000, -62167219199999, ['0000-01-01']],
            [253402300799998, 253402300799999, ['9999-12-31']],
        ]
        for (let [a, b, want] of reads) {
            assert.deepStrictEqual(miss(a, b), want, `[${a}, ${b})之缺日`)
        }

        //時間戳限於年份0000~9999, 超出即拋(故日清單之兩端恆為4位數年份之日字串, 不會靜默得空清單); 起訖可給數字字串
        assert.throws(() => miss(-62167219200001, 0), (e) => e.message === 'invalid tStart: must be a timestamp in milliseconds')
        assert.throws(() => miss(0, 253402300800000), (e) => e.message === 'invalid tEnd: must be a timestamp in milliseconds')
        assert.deepStrictEqual(miss(' -1 ', '1'), ['1969-12-31', '1970-01-01'])

        //跨年界之實際檔(分屬兩個年份夾): 兩日之成交皆讀到, 不列缺
        let fdY = fresh('D11f')
        let rowAt = (ts, id) => `${ts},${id},ETH-29MAR24-3400-C,buy,1.5,0.02,55,3300,0.021`
        for (let [day, ts, id] of [['2023-12-31', startOf('2024-01-01') - 1, 'Y-1'], ['2024-01-01', startOf('2024-01-01'), 'Y-2']]) {
            let fp = fpOfDay(fdY, day)
            fs.mkdirSync(path.dirname(fp), { recursive: true })
            fs.writeFileSync(fp, zlib.gzipSync(Buffer.from(`ts,id,name,dir,amount,price,iv,index,mark\n${rowAt(ts, id)}\n`)))
        }
        let rY = wdd.readTrades(fdY, startOf('2024-01-01') - 1, startOf('2024-01-01') + 1)
        assert.deepStrictEqual(rY.trades.map((t) => t.id), ['Y-1', 'Y-2'])
        assert.deepStrictEqual(rY.missingDays, [])
    })

    //早於供應範圍: 固定訊息(不帶輸入值)與欄; S.early為false時來源之供應範圍自03-01起(首筆03-01 00:10)
    let isOor = (e) => e.message === 'tStart is before the range served by the source: get the available start by getTradesStart' && e.kind === 'outOfRange' && e.httpStatus === null && e.code === null && e.attempts === 0
    let oor = (day) => ({ day, kind: 'outOfRange', httpStatus: null, attempts: 0 })
    let plan = (status, body) => (req, res, send) => {
        send(status, body)
        return 'sent'
    }
    let okBody = (result) => ({ jsonrpc: '2.0', result })

    it('D12 getTradesStart: 查最早一筆成交之時刻(1次請求, 自0起遞增取1筆), 來源無任何成交者為null, 回應格式不符為invalidResponse, 必須參數無效即拋', async function() {
        let wdd = mk()
        assert.strictEqual(await wdd.getTradesStart('ETH', 'option'), EARLY.timestamp)
        let q = tradeQs()[0]
        assert.ok(srv.requests.length === 1 && q.get('currency') === 'ETH' && q.get('kind') === 'option' && q.get('start_timestamp') === '0' && q.get('end_timestamp') === String(D1 + 2 * DAY + 12 * H) && q.get('count') === '1' && q.get('sorting') === 'asc', `查詢不符 ${q}`)
        S.early = false
        assert.strictEqual(await wdd.getTradesStart('ETH', 'option'), TRADES[0].timestamp)
        assert.strictEqual(await wdd.getTradesStart('BTC', 'option'), null)

        //回應格式不符: 成交非陣列、首筆非物件、時刻缺或非毫秒時間戳(字串、非整數、超出年份9999)
        let bodies = [{ has_more: false }, { trades: {} }, { trades: [null] }, { trades: [{}] }, { trades: [{ timestamp: null }] }, { trades: [{ timestamp: String(D1) }] }, { trades: [{ timestamp: D1 + 0.5 }] }, { trades: [{ timestamp: 1e20 }] }, { trades: [{ timestamp: 253402300800000 }] }, { trades: [{ timestamp: -62167219200001 }] }]
        for (let i = 0; i < bodies.length; i++) {
            S.startPlan = plan(200, okBody(bodies[i]))
            await assert.rejects(() => wdd.getTradesStart('ETH', 'option'), (e) => e.kind === 'invalidResponse' && e.httpStatus === 200 && e.attempts === 1, `第${i}種回應`)
        }
        S.startPlan = plan(200, okBody(null)) //無result: 請求端即判invalidResponse(會重試)
        await assert.rejects(() => wdd.getTradesStart('ETH', 'option'), (e) => e.kind === 'invalidResponse' && e.attempts === 2)

        S.startPlan = null
        srv.requests.length = 0
        await assert.rejects(() => wdd.getTradesStart('', 'option'), (e) => e.message === 'invalid currency: must be a non-empty string')
        await assert.rejects(() => wdd.getTradesStart('ETH'), (e) => e.message === 'invalid kind: must be a non-empty string')
        assert.ok(srv.requests.length === 0, '必須參數無效時不應送請求')
    })

    it('D13 downloadTrades早於供應範圍: 首頁之首筆不在tStart當日者查1次最早成交, tStart早於其所屬UTC日之起點即reject(kind為outOfRange), 續頁之前即拒; 首筆在tStart當日者不多送請求', async function() {
        let wdd = mk()
        S.early = false
        let dl = (a, b, opt) => wdd.downloadTrades('ETH', 'option', a, b, opt)

        //界線前數日(首頁空)、界線前1毫秒(首筆為次日之成交)、跨越界線之多頁範圍: 皆拒, 只送1次分頁與1次查最早(不先抓完各頁)
        for (let [a, b, opt] of [[D1 - 5 * DAY, D1 - 4 * DAY, {}], [D1 - 1, D1 + DAY, {}], [D1 - 5 * DAY, D1 + 3 * DAY, { count: 7 }]]) {
            srv.requests.length = 0
            await assert.rejects(() => dl(a, b, opt), isOor, `[${a}, ${b})`)
            assert.ok(dayQs().length === 1 && startQs().length === 1 && srv.requests.length === 2, `請求數不符 ${dayQs().length} ${startQs().length}`)
        }

        //起點即界線當日(首筆00:10晚於00:00): 照常下載, 不查最早
        srv.requests.length = 0
        assert.deepStrictEqual((await dl(D1, D1 + DAY)).trades.map((t) => t.trade_id), idsIn(D1, D1 + DAY))
        assert.ok(startQs().length === 0 && srv.requests.length === 1, '正常情形之請求數應不變')

        //界線當日首筆之前之區間(無成交): 查1次最早, tStart不早於其日起點 ⇒ 空, 不拋
        srv.requests.length = 0
        assert.deepStrictEqual((await dl(D1, D1 + 60000)).trades, [])
        assert.ok(startQs().length === 1 && srv.requests.length === 2, `請求數不符 ${srv.requests.length}`)

        //首筆恰在tStart次日00:00:00.000(不在tStart當日) ⇒ 查1次; tStart在供應範圍內 ⇒ 照常
        srv.requests.length = 0
        let r = await dl(D1 + 23 * H, D1 + DAY + 1)
        assert.deepStrictEqual(r.trades.map((t) => t.trade_id), idsIn(D1 + 23 * H, D1 + DAY + 1))
        assert.ok(r.trades.length === 1 && r.trades[0].timestamp === D1 + DAY && startQs().length === 1 && dayQs().length === 1, `邊界之首筆 ${srv.requests.length}`)

        //首筆不在tStart當日而有多頁: 只查1次
        srv.requests.length = 0
        let r2 = await dl(D1 + 23 * H, D1 + 3 * DAY, { count: 7 })
        assert.ok(r2.pages >= 4 && startQs().length === 1 && r2.trades.length === idsIn(D1 + 23 * H, D1 + 3 * DAY).length, `多頁之查詢數 ${startQs().length}`)

        //首頁全為無效項(null、無成交時刻、範圍外): 範圍內照舊回空; 早於供應範圍者拒
        S.dayPlan = (req, res, send, a) => {
            //只有首頁(起點為該區間之tStart)回無效項, 其後回空
            send(200, okBody({ trades: a === D1 + 23 * H || a === D1 - 3 * DAY ? [null, {}, { timestamp: a - 5, trade_id: 'x' }] : [], has_more: false }))
            return 'sent'
        }
        assert.deepStrictEqual((await dl(D1 + 23 * H, D1 + DAY)).trades, [])
        await assert.rejects(() => dl(D1 - 3 * DAY, D1 - 2 * DAY), isOor)
        S.dayPlan = null

        //查最早失敗: 以其失敗之種類reject(不回不完整之資料)
        S.startPlan = plan(503, { jsonrpc: '2.0', error: { code: 13028, message: 'x' } })
        await assert.rejects(() => dl(D1 - 3 * DAY, D1 - 2 * DAY), (e) => e.kind === 'maintenance' && e.httpStatus === 503 && e.attempts === 2)
    })

    it('D14 saveTrades早於供應範圍之日: 不寫檔並列入failed(outOfRange), 其後不再送請求, 供應範圍內之日照常; 既有之檔不重抓; 來源恢復供應較早者後重跑即補存', async function() {
        fc.set(D1 + 3 * DAY + 12 * H)
        S.early = false
        let evs = []
        let wdd = mk({ onTrace: (e) => evs.push(e) })
        let early = ['2024-02-25', '2024-02-26', '2024-02-27', '2024-02-28', '2024-02-29']

        //界線當日(首筆00:10)照常存檔; 更早之日不寫檔
        let fd = fresh('D14a')
        let r = await wdd.saveTrades('ETH', 'option', fd, '2024-02-25')
        assert.deepStrictEqual(r.failed, early.map(oor))
        assert.deepStrictEqual(r.saved.map((x) => [x.day, x.n]), [['2024-03-01', 28], ['2024-03-02', 18], ['2024-03-03', 9]])
        assert.ok(r.days === 8 && r.halted === null && r.skipped === 0, `回傳不符 ${JSON.stringify(r)}`)
        assert.deepStrictEqual(filesIn(fd), ['2024/2024-03-01.csv.gz', '2024/2024-03-02.csv.gz', '2024/2024-03-03.csv.gz'])
        assert.ok(dayQs().length === 4 && startQs().length === 1 && srv.requests.length === 5, `請求數不符 ${dayQs().length} ${startQs().length}`)
        assert.deepStrictEqual(evs.filter((e) => e.type === 'day').map((e) => [e.day, e.state, e.n, e.kind]), [...early.map((d) => [d, 'failed', null, 'outOfRange']), ['2024-03-01', 'saved', 28, null], ['2024-03-02', 'saved', 18, null], ['2024-03-03', 'saved', 9, null]])
        assert.ok(!evs.some((e) => e.type === 'halt'), '早於供應範圍不停止本次執行')
        assert.deepStrictEqual(wdd.readTrades(fd, Date.UTC(2024, 1, 25), D1 + DAY).missingDays, early)

        //541日之範圍其中539日超出: 請求數為常數(首日之分頁、查最早、供應範圍內之2日)
        fc.set(D1 + 2 * DAY + 12 * H)
        let first = dayOf(D1 - 539 * DAY)
        srv.requests.length = 0
        let r2 = await mk().saveTrades('ETH', 'option', fresh('D14b'), first)
        assert.ok(r2.days === 541 && r2.failed.length === 539 && r2.saved.length === 2 && srv.requests.length === 4, `常數級之請求數 ${r2.days} ${r2.failed.length} ${srv.requests.length}`)

        //來源無任何成交: 全部日皆outOfRange, 2個請求
        srv.requests.length = 0
        let r3 = await mk().saveTrades('BTC', 'option', fresh('D14c'), first)
        assert.ok(r3.days === 541 && r3.failed.length === 541 && r3.failed.every((x) => x.kind === 'outOfRange') && r3.saved.length === 0 && srv.requests.length === 2, `無任何成交 ${r3.failed.length} ${srv.requests.length}`)

        //既有之每日檔(含早於供應範圍之0筆檔)照舊不重抓、不改
        let fdE = fresh('D14d')
        let old = fpOfDay(fdE, '2024-02-26')
        let empty = zlib.gzipSync(Buffer.from('ts,id,name,dir,amount,price,iv,index,mark\n'))
        fs.mkdirSync(path.dirname(old), { recursive: true })
        fs.writeFileSync(old, empty)
        let r4 = await mk().saveTrades('ETH', 'option', fdE, '2024-02-25')
        assert.ok(r4.skipped === 1 && r4.failed.map((x) => x.day).join() === '2024-02-25,2024-02-27,2024-02-28,2024-02-29', `既有之檔 ${JSON.stringify(r4)}`)
        assert.ok(fs.readFileSync(old).equals(empty), '既有之檔不應改')

        //來源恢復供應較早者後重跑: 範圍內確實無成交之日寫0筆檔, 查最早只1次
        S.early = true
        srv.requests.length = 0
        let r5 = await mk().saveTrades('ETH', 'option', fdE, '2024-02-25')
        assert.deepStrictEqual(r5.saved.map((x) => [x.day, x.n]), [['2024-02-25', 0], ['2024-02-27', 0], ['2024-02-28', 0], ['2024-02-29', 0]])
        assert.ok(r5.failed.length === 0 && r5.skipped === 3 && dayQs().length === 4 && startQs().length === 1, `重跑 ${JSON.stringify(r5)} ${startQs().length}`)
        assert.strictEqual(zlib.gunzipSync(fs.readFileSync(fpOfDay(fdE, '2024-02-25'))).toString('utf8'), 'ts,id,name,dir,amount,price,iv,index,mark\n')
    })

    it('D15 saveTrades: 最早成交即在該日而該日回空(兩次查詢之間該日已移出供應範圍)列入outOfRange, 不寫成0筆檔', async function() {
        fc.set(D1 + 3 * DAY + 12 * H)
        S.early = false
        S.emptyDays = new Set(['2024-03-01'])
        let fd = fresh('D15a')
        let r = await mk().saveTrades('ETH', 'option', fd, '2024-03-01')
        assert.deepStrictEqual(r.failed, [oor('2024-03-01')])
        assert.deepStrictEqual(r.saved.map((x) => x.day), ['2024-03-02', '2024-03-03'])
        assert.ok(!fs.existsSync(fpOfDay(fd, '2024-03-01')), '不應寫0筆檔')

        //最早成交恰在該日00:00:00.000亦同
        S.startPlan = plan(200, okBody({ trades: [{ timestamp: D1, trade_id: 'z' }], has_more: false }))
        let fd2 = fresh('D15b')
        let r2 = await mk().saveTrades('ETH', 'option', fd2, '2024-03-01', { dayEnd: '2024-03-01' })
        assert.deepStrictEqual(r2.failed, [oor('2024-03-01')])
        assert.ok(r2.saved.length === 0 && filesIn(fd2).length === 0, '不應寫0筆檔')
    })

    it('D16 saveTrades查最早成交失敗: 該日以其失敗種類列入(503、429停止本次; 逾時併入netFailTimes; 格式不符不停止), 下一個回空之日再查, 查成功後沿用', async function() {
        fc.set(D1 + 3 * DAY + 12 * H)
        S.early = false
        let rest = ['2024-02-26', '2024-02-27', '2024-02-28', '2024-02-29', '2024-03-01', '2024-03-02', '2024-03-03']
        let brief = (r) => r.failed.map((x) => [x.day, x.kind, x.httpStatus, x.attempts])

        //503、429用盡重試: 停止本次, 未送者為notRequested, 不寫任何檔
        for (let [status, code, kind] of [[503, 13028, 'maintenance'], [429, 10028, 'rateLimited']]) {
            S.startPlan = plan(status, { jsonrpc: '2.0', error: { code, message: 'x' } })
            srv.requests.length = 0
            let fd = fresh(`D16-${status}`)
            let r = await mk().saveTrades('ETH', 'option', fd, '2024-02-25')
            assert.deepStrictEqual(brief(r), [['2024-02-25', kind, status, 2], ...rest.map((day) => [day, 'notRequested', null, 0])])
            assert.ok(r.halted === kind && r.saved.length === 0 && filesIn(fd).length === 0 && dayQs().length === 1 && startQs().length === 2, `${kind} ${JSON.stringify(r)}`)
            fc.set(fc.now() + 600000) //429之停抓期滿
        }

        //回應格式不符: 不停止; 下一個回空之日再查, 查成功後沿用
        let n = 0
        S.startPlan = (req, res, send) => {
            n++
            if (n === 1) {
                send(200, okBody({ has_more: false }))
                return 'sent'
            }
            return 'normal'
        }
        srv.requests.length = 0
        let m = await mk().saveTrades('ETH', 'option', fresh('D16c'), '2024-02-25')
        assert.deepStrictEqual(brief(m), [['2024-02-25', 'invalidResponse', 200, 1], ['2024-02-26', 'outOfRange', null, 0], ['2024-02-27', 'outOfRange', null, 0], ['2024-02-28', 'outOfRange', null, 0], ['2024-02-29', 'outOfRange', null, 0]])
        assert.ok(m.halted === null && m.saved.length === 3 && dayQs().length === 5 && startQs().length === 2, `格式不符 ${startQs().length} ${dayQs().length}`)

        //逾時: 查詢失敗之日各查各的, 連續netFailTimes(預設3)日即停止(以伺服器已收到請求為同步點, 於假時鐘觸發逾時)
        let seen = 0
        let waiters = []
        S.startPlan = () => {
            seen++
            waiters.splice(0).forEach((w) => w())
            return 'hang'
        }
        let waitSeen = (k) => new Promise((resolve) => {
            let chk = () => {
                if (seen >= k) {
                    resolve()
                }
                else {
                    waiters.push(chk)
                }
            }
            chk()
        })
        let p = mk().saveTrades('ETH', 'option', fresh('D16d'), '2024-02-25')
        for (let k = 1; k <= 6; k++) {
            await waitSeen(k)
            fc.fireTimeouts()
        }
        let t = await p
        assert.deepStrictEqual(brief(t), [['2024-02-25', 'timeout', null, 2], ['2024-02-26', 'timeout', null, 2], ['2024-02-27', 'timeout', null, 2], ...rest.slice(2).map((day) => [day, 'notRequested', null, 0])])
        assert.ok(t.halted === 'network' && t.saved.length === 0, `逾時 ${JSON.stringify(t)}`)
    })

    it('D17 saveVolIndex: 改名時既有之檔短暫被開著即重試而成功; 持續被開著或位置為資料夾時以固定訊息reject, 既有內容不變、暫存檔不殘留', async function() {
        let wdd = mk()
        let fd = fresh('D17')
        let fp = path.join(fd, 'v.csv')
        let rowsOf = (n) => ['ts,open,high,low,close', ...DVOL.slice(0, n).map((p) => p.join(','))].join('\n') + '\n'
        await wdd.saveVolIndex('ETH', fp, D1, D1 + 2 * H)
        assert.strictEqual(fs.readFileSync(fp, 'utf8'), rowsOf(2))

        //前2次改名遇占用, 第3次成功
        let codes = occupyRename((a, b) => isSame(b, fp), false, 2)
        let r = await wdd.saveVolIndex('ETH', fp, D1, D1 + 3 * H)
        assert.ok(codes.length === 2 && codes.every(isBusy), `前提: 改名須遇到占用 ${codes}`)
        assert.ok(r.n === 3 && fs.readFileSync(fp, 'utf8') === rowsOf(3), '應重試而寫入新內容')
        assert.deepStrictEqual(filesIn(fd), ['v.csv'], '不應殘留暫存檔')

        //持續占用: 首次加重試3次後放棄
        undos.splice(0).forEach((f) => f())
        let codes2 = occupyRename((a, b) => isSame(b, fp), false, Infinity)
        await assert.rejects(() => wdd.saveVolIndex('ETH', fp, D1, D1 + 4 * H), (e) => isWriteErr('failed to write the volatility index file', codes2[codes2.length - 1])(e))
        assert.ok(codes2.length === 4 && codes2.every(isBusy), `應重試3次 ${codes2}`)
        assert.strictEqual(fs.readFileSync(fp, 'utf8'), rowsOf(3), '既有內容應不變')
        assert.deepStrictEqual(filesIn(fd), ['v.csv'], '不應殘留暫存檔')

        //位置為資料夾: 不寫入
        undos.splice(0).forEach((f) => f())
        let fdBad = path.join(fd, 'sub')
        fs.mkdirSync(fdBad)
        await assert.rejects(() => wdd.saveVolIndex('ETH', fdBad, D1, D1 + 2 * H), isWriteErr('failed to write the volatility index file', 'EISDIR'))
        assert.ok(fs.statSync(fdBad).isDirectory() && fs.readdirSync(fdBad).length === 0, '資料夾應原樣')
        assert.deepStrictEqual(filesIn(fd), ['v.csv'], '不應殘留暫存檔')
    })

    it('D18 saveTrades: 暫存檔於改名時短暫被占用即重試而各日皆存; 持續被占用時以固定訊息reject而其後之日不處理, 清除暫存檔亦重試而不殘留, 下次執行補存', async function() {
        fc.set(D1 + 3 * DAY + 12 * H)
        let names = ['2024/2024-03-01.csv.gz', '2024/2024-03-02.csv.gz', '2024/2024-03-03.csv.gz']
        let isDay2 = (fd) => (a, b) => isSame(b, fpOfDay(fd, '2024-03-02'))

        //前2次改名遇占用, 第3次成功
        let fd = fresh('D18a')
        let codes = occupyRename(isDay2(fd), true, 2)
        let r = await mk().saveTrades('ETH', 'option', fd, '2024-03-01')
        assert.ok(codes.length === 2 && codes.every(isBusy), `前提: 改名須遇到占用 ${codes}`)
        assert.deepStrictEqual(r.saved.map((x) => x.day), ['2024-03-01', '2024-03-02', '2024-03-03'])
        assert.deepStrictEqual(filesIn(fd), names)

        //持續占用, 且首次清除暫存檔亦遇占用
        undos.splice(0).forEach((f) => f())
        let fd2 = fresh('D18b')
        let codes2 = occupyRename(isDay2(fd2), true, Infinity)
        let numDel = 0
        replaceFs('unlinkSync', (ori, p) => {
            numDel++
            if (numDel === 1) {
                throw Object.assign(new Error(`EBUSY: mock, unlink '${p}'`), { code: 'EBUSY' })
            }
            return ori(p)
        })
        srv.requests.length = 0
        await assert.rejects(() => mk().saveTrades('ETH', 'option', fd2, '2024-03-01'), (e) => isWriteErr('failed to write the trade file', codes2[codes2.length - 1])(e))
        assert.ok(codes2.length === 4 && codes2.every(isBusy) && numDel === 2, `應重試3次, 清除重試1次 ${codes2} ${numDel}`)
        assert.deepStrictEqual(filesIn(fd2), names.slice(0, 1), '不應殘留暫存檔')
        assert.deepStrictEqual(dayQs().map((q) => dayOf(Number(q.get('start_timestamp')))).filter((d) => d === '2024-03-03'), [], '其後之日不應處理')

        undos.splice(0).forEach((f) => f())
        let r2 = await mk().saveTrades('ETH', 'option', fd2, '2024-03-01')
        assert.ok(r2.skipped === 1 && r2.saved.length === 2, `應補存 ${JSON.stringify(r2)}`)
        assert.deepStrictEqual(filesIn(fd2), names)
    })

    it('D19 saveVolIndex: 同一行程之兩個執行緒同時存同一檔時各用各的暫存檔, 不因對方改名而失敗(0次ENOENT), 檔案為其中一方之完整內容', async function() {
        this.timeout(60000)
        let fd = fresh('D19')
        let fp = path.join(fd, 'v.csv')
        let rounds = 20
        let sab = new SharedArrayBuffer(4 * rounds * 2)
        let one = (value) => new Promise((resolve, reject) => {
            let w = new Worker(new URL('./tools/volWorker.mjs', import.meta.url), { workerData: { fp, rounds, value, sab } })
            w.once('message', resolve)
            w.once('error', reject)
        })
        let rs = await Promise.all([one(1), one(2)])
        assert.deepStrictEqual(rs.map((x) => x.numTimeout), [0, 0], '前提: 每輪兩方皆於寫好暫存檔後、改名前真的等到對方(等不到而逾時之次數為0)')
        assert.deepStrictEqual([...new Int32Array(sab)], Array(rounds * 2).fill(2), '前提: 每個會合點兩方各到場1次')
        let codes = rs.flatMap((x) => x.codes)
        assert.deepStrictEqual(codes.filter((c) => c === 'ENOENT'), [], '不應因共用暫存檔名而ENOENT')
        assert.ok(codes.every(isBusy) && rs.some((x) => x.numOk > 0), `其餘失敗只容許占用類 ${codes}`) //兩方互搶同一目標仍可能於重試用盡時失敗, 不斷言0次失敗
        assert.ok(rs.map((x) => x.text).includes(fs.readFileSync(fp, 'utf8')), '內容應為其中一方之完整內容')
        assert.deepStrictEqual(filesIn(fd), ['v.csv'], '不應殘留暫存檔')
    })

    //spy, 以存取器提供各鍵之選項, 讀取之次序記於order; 值為Error者讀取即拋
    let spy = (o, order) => {
        let r = {}
        for (let [k, v] of Object.entries(o)) {
            Object.defineProperty(r, k, {
                enumerable: true,
                get() {
                    order.push(k)
                    if (v instanceof Error) {
                        throw v
                    }
                    return v
                },
            })
        }
        return r
    }

    it('D20 選項每鍵只讀一次: 建立下載器與各函數皆於入口依序讀業務鍵, debug、funLog最後(dspec 輸入參數之檢測機制 §4 V11)', async function() {
        let log = { funLog: () => {}, debug: true }
        let order = []
        let evs = []
        let wdd = WDwdataDeribit(spy({ ...log, onTrace: (e) => evs.push(e), timeRequest: 5000, timeRetryMax: 5, timeRetry: 5, retryTimes: 1, minGapMs: 0, proxy: undefined, hostLive: host, hostHistory: host }, order))
        let want = ['hostHistory', 'hostLive', 'proxy', 'minGapMs', 'retryTimes', 'timeRetry', 'timeRetryMax', 'timeRequest', 'onTrace', 'debug', 'funLog']
        assert.deepStrictEqual(order, want)

        //各函數; 亦不再讀建立時之選項
        let fd = fresh('D20')
        let fp = path.join(FD, 'D20.csv')
        let calls = [
            [['count'], { count: 100 }, (o) => wdd.downloadTrades('ETH', 'option', D1, D1 + DAY, o)],
            [['dayEnd', 'timeGrace', 'netFailTimes', 'count'], { count: 100, netFailTimes: 1, timeGrace: 5, dayEnd: '2024-03-01' }, (o) => wdd.saveTrades('ETH', 'option', fd, '2024-03-01', o)],
            [['moneyness', 'priceInCoin', 'minDte'], { minDte: 1, priceInCoin: true, moneyness: 'std' }, (o) => wdd.aggregateTrades([], o)],
            [['moneyness', 'priceInCoin', 'minDte'], { minDte: 1, priceInCoin: true, moneyness: 'std' }, (o) => wdd.summarizeRange(fd, D1, D1 + DAY, o)],
            [['resolution'], { resolution: 60 }, (o) => wdd.downloadVolIndex('ETH', D1, D1 + H, o)],
            [['resolution'], { resolution: 60 }, (o) => wdd.saveVolIndex('ETH', fp, D1, D1 + H, o)],
        ]
        for (let i = 0; i < calls.length; i++) {
            let [keys, opt, f] = calls[i]
            order.length = 0
            let od = []
            await f(spy({ ...log, ...opt }, od))
            assert.deepStrictEqual(od, [...keys, 'debug', 'funLog'], `第${i}個函數之讀取次序`)
            assert.deepStrictEqual(order, [], `第${i}個函數不應再讀建立時之選項`)
        }
        assert.ok(evs.some((e) => e.type === 'attempt') && evs.some((e) => e.type === 'day'), '讀到之onTrace應生效')

        //不可列舉之自有屬性與讀取拋錯之鍵照舊: 前者生效, 後者改用預設並警告
        let opt = Object.defineProperty({ minGapMs: 0, hostHistory: host }, 'onTrace', { value: (e) => evs.push(e), enumerable: false })
        evs.length = 0
        await WDwdataDeribit(opt).getTradesStart('ETH', 'option')
        assert.deepStrictEqual(evs.map((e) => e.type), ['attempt'])
        let info = []
        WDwdataDeribit(spy({ timeRetry: new Error('sec-ret-val'), debug: true, funLog: (m, o) => info.push([m, o.reason]) }, []))
        assert.deepStrictEqual(info, [['[w-dwdata-deribit request] invalid opt.timeRetry: must be an integer between 0 and 2147483647, using default 1000', 'unreadable']])
    })

    it('D21 警告: 呼叫時未給debug、funLog者沿用建立下載器時所給, 給了以呼叫時為準; count讀取拋錯時saveTrades與downloadTrades之警告相同', async function() {
        let msgCount = '[w-dwdata-deribit downloadTrades] invalid opt.count: must be an integer between 1 and 10000, using default 10000'
        let msgGrace = '[w-dwdata-deribit saveTrades] invalid opt.timeGrace: must be an integer between 0 and 2147483647, using default 600000'
        let msgNet = '[w-dwdata-deribit saveTrades] invalid opt.netFailTimes: must be an integer between 0 and 4294967295, using default 3'
        let n = 0
        //run, 以ctor建立、以call呼叫兩函數; 回傳各出口(A為建立時之funLog, B為呼叫時之funLog, W為console.warn)收到之訊息
        let run = async (ctor, call) => {
            let got = { A: [], B: [], W: [] }
            let pick = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === 'A' || v === 'B' ? (m) => got[v].push(m) : v]))
            let warn = console.warn
            console.warn = (m) => got.W.push(m)
            try {
                let wdd = mk(pick(ctor))
                getOptReader.resetWarned()
                await wdd.downloadTrades('ETH', 'option', D1, D1 + DAY, { count: 0, ...pick(call) })
                let dl = JSON.parse(JSON.stringify(got))
                Object.values(got).forEach((v) => v.splice(0))
                getOptReader.resetWarned()
                await wdd.saveTrades('ETH', 'option', fresh(`D21-${n++}`), '2024-03-01', { count: 0, timeGrace: -1, netFailTimes: 4294967296, ...pick(call) })
                return [dl, got]
            }
            finally {
                console.warn = warn
            }
        }
        let only = (k) => [{ A: [], B: [], W: [], [k]: [msgCount] }, { A: [], B: [], W: [], [k]: [msgGrace, msgNet, msgCount] }]
        let none = [{ A: [], B: [], W: [] }, { A: [], B: [], W: [] }]
        let table = [
            [{ debug: true, funLog: 'A' }, {}, only('A')],
            [{ debug: true, funLog: 'A' }, { debug: undefined, funLog: null }, only('A')],
            [{ debug: true, funLog: 'A' }, { debug: false }, none],
            [{ debug: true, funLog: 'A' }, { funLog: 'B' }, only('B')],
            [{ debug: true, funLog: 'A' }, { funLog: 'x' }, only('W')],
            [{ funLog: 'A' }, { debug: true }, only('A')],
            [{ funLog: 'A' }, {}, none],
            [{ debug: true }, {}, only('W')],
            [{}, { debug: true, funLog: 'B' }, only('B')],
            [{}, {}, none],
        ]
        for (let [ctor, call, want] of table) {
            assert.deepStrictEqual(await run(ctor, call), want, `建立時${JSON.stringify(ctor)} 呼叫時${JSON.stringify(call)}`)
        }

        //count讀取拋錯: 兩函數皆改用預設, 警告之文字與原因相同
        let infos = []
        for (let f of [(o) => mk().downloadTrades('ETH', 'option', D1, D1 + DAY, o), (o) => mk().saveTrades('ETH', 'option', fresh('D21x'), '2024-03-01', o)]) {
            getOptReader.resetWarned()
            srv.requests.length = 0
            let info = []
            await f(spy({ count: new Error('sec-ret-val'), debug: true, funLog: (m, o) => info.push([m, o.reason]) }, []))
            assert.strictEqual(dayQs()[0].get('count'), '10000')
            infos.push(info)
        }
        assert.deepStrictEqual(infos, [[[msgCount, 'unreadable']], [[msgCount, 'unreadable']]])
    })

    it('D22 summarizeRange: 口徑選項先於讀檔檢查(每日檔損毀時仍得選項之錯誤), 必須參數又先於選項', function() {
        let fd = fresh('D22')
        let fp = fpOfDay(fd, '2024-03-01')
        fs.mkdirSync(path.dirname(fp), { recursive: true })
        fs.writeFileSync(fp, 'not gzip')
        let wdd = mk()
        let msgOpt = 'invalid opt.moneyness: must be one of pct, std'
        assert.throws(() => wdd.summarizeRange(fd, D1, D1 + DAY, { moneyness: 'bad' }), (e) => e.message === msgOpt)
        assert.throws(() => wdd.summarizeRange(fd, D1, D1 + DAY, []), (e) => e.message === 'invalid opt: must be a readable object')
        assert.throws(() => wdd.summarizeRange(fd, D1, D1 + DAY), (e) => e.code === 'Z_DATA_ERROR', '選項有效時照舊拋讀檔之錯誤')
        assert.throws(() => wdd.summarizeRange('', D1, D1 + DAY, { moneyness: 'bad' }), (e) => e.message === 'invalid fdTrades: must be a non-empty string')
        assert.throws(() => wdd.summarizeRange(fd, D1, D1, { moneyness: 'bad' }), (e) => e.message === 'invalid tEnd: must be greater than tStart')
    })

    it('D23 輸出位置不能寫者於送出請求前即拒(訊息與錯誤碼同寫檔失敗): saveVolIndex與saveTrades; 寫檔當下另查一次', async function() {
        let wdd = mk()
        let fd = fresh('D23')
        let sub = path.join(fd, 'sub')
        fs.mkdirSync(sub, { recursive: true })
        fs.writeFileSync(path.join(fd, 'file'), 'x')
        let lnk = path.join(fd, 'lnk')
        fs.symlinkSync(sub, lnk, 'junction')
        try {
            let win = process.platform === 'win32'
            let list = [
                [sub, 'EISDIR'],
                [lnk, 'EINVAL'],
                [path.join(fd, 'file', 'v.csv'), 'ENOTDIR'],
                [path.join(fd, 'file', 'a', 'b', 'v.csv'), 'ENOTDIR'],
                [`${fd}/out/`, undefined],
                [`${fd}/out/.`, undefined],
                [`${fd}/sub/..`, undefined],
                ...(win ? [[path.join(fd, 'NUL'), undefined], [`${fd}/v.csv.`, undefined], [`${fd}/con/v.csv`, undefined], [`${fd}\\out\\`, undefined], ['C:', undefined]] : []),
            ]
            for (let [fp, code] of list) {
                srv.requests.length = 0
                await assert.rejects(() => wdd.saveVolIndex('ETH', fp, D1, D1 + H), isWriteErr('failed to write the volatility index file', code), `位置 ${path.basename(fp)}`)
                assert.ok(srv.requests.length === 0, `不應送出請求 ${path.basename(fp)}`)
            }
            assert.deepStrictEqual(fs.readdirSync(fd).sort(), ['file', 'lnk', 'sub'])

            //選項之錯誤先於位置
            await assert.rejects(() => wdd.saveVolIndex('ETH', sub, D1, D1 + H, { resolution: 0 }), (e) => /^invalid opt\.resolution/.test(e.message))

            //可寫者: 上層資料夾不存在、經連結之上層、檔名含點或帶副檔名之保留名
            for (let name of ['a/b/v.csv', 'lnk/v.csv', '.v', 'v..csv', 'nul.csv']) {
                srv.requests.length = 0
                let r = await wdd.saveVolIndex('ETH', path.join(fd, name), D1, D1 + H)
                assert.ok(r.n === 1 && srv.requests.length === 1 && fs.existsSync(path.join(fd, name)), `應可寫 ${name}`)
            }

            //下載期間位置變為資料夾: 寫檔當下拒收
            let late = path.join(fd, 'late.csv')
            S.volPlan = (send) => {
                fs.mkdirSync(late)
                send(200, { jsonrpc: '2.0', result: { data: [[D1, 1, 2, 0.5, 1.5]] } })
            }
            await assert.rejects(() => wdd.saveVolIndex('ETH', late, D1, D1 + H), isWriteErr('failed to write the volatility index file', 'EISDIR'))

            //saveTrades: 每日檔之位置為懸空之連結、資料夾名不得於Windows建立者亦同
            let fdL = path.join(fd, 'days')
            fs.mkdirSync(path.join(fdL, '2024'), { recursive: true })
            let gone = path.join(fd, 'gone')
            fs.mkdirSync(gone)
            fs.symlinkSync(gone, fpOfDay(fdL, '2024-03-02'), 'junction')
            fs.rmdirSync(gone)
            srv.requests.length = 0
            await assert.rejects(() => wdd.saveTrades('ETH', 'option', fdL, '2024-03-01', { dayEnd: '2024-03-02' }), isWriteErr('failed to write the trade file', 'EINVAL'))
            assert.deepStrictEqual(wdd.readTrades(fdL, D1, D1 + 2 * DAY).missingDays, ['2024-03-01', '2024-03-02'], '懸空之連結沒有檔可讀, 讀取時為缺日')
            fs.rmdirSync(fpOfDay(fdL, '2024-03-02'))
            if (win) {
                await assert.rejects(() => wdd.saveTrades('ETH', 'option', `${fd}/x.`, '2024-03-01', { dayEnd: '2024-03-01' }), isWriteErr('failed to write the trade file', undefined))
            }
            assert.ok(srv.requests.length === 0 && filesIn(fdL).length === 0, 'saveTrades不應送出請求')
        }
        finally {
            fs.rmdirSync(lnk)
        }
    })

    it('D24 路徑為純空白或含純空白之段者拋(先於任何請求與讀檔); 名稱內含空白者照常', async function() {
        let wdd = mk()
        let msgOf = (name, p) => `invalid ${name}: must ${p.trim() === '' ? 'be a non-blank string' : 'not contain a blank path segment'}`
        for (let p of [' ', '\t', '\u{3000}', 'a/ /b', 'a/\u{3000}', './  /v.csv']) {
            let is = (name) => (e) => e.message === msgOf(name, p)
            await assert.rejects(() => wdd.saveVolIndex('ETH', p, D1, D1 + H), is('fp'), `saveVolIndex ${JSON.stringify(p)}`)
            await assert.rejects(() => wdd.saveTrades('ETH', 'option', p, '2024-03-01'), is('fdTrades'), `saveTrades ${JSON.stringify(p)}`)
            assert.throws(() => wdd.readTrades(p, D1, D1 + DAY), is('fdTrades'), `readTrades ${JSON.stringify(p)}`)
            assert.throws(() => wdd.summarizeRange(p, D1, D1 + DAY), is('fdTrades'), `summarizeRange ${JSON.stringify(p)}`)
        }
        assert.ok(srv.requests.length === 0, '不應送出請求')
        let fd = fresh('D24')
        let r = await wdd.saveTrades('ETH', 'option', path.join(fd, 'a b', ' c'), '2024-03-01', { dayEnd: '2024-03-01' })
        assert.ok(r.saved.length === 1 && wdd.readTrades(path.join(fd, 'a b', ' c'), D1, D1 + DAY).trades.length === 28, '名稱內含空白者應照常')
    })

    it('D25 回應格式不符之錯誤帶該次實際之HTTP狀態與嘗試次數(重試後才得不符之回應者亦同)', async function() {
        let wdd = mk()
        let shape = (body) => (req, res, send) => {
            send(201, okBody(body))
            return 'sent'
        }
        let is = (e) => e.kind === 'invalidResponse' && e.httpStatus === 201 && e.code === null && e.attempts === 2 && e.message === 'request failed: kind[invalidResponse] status[201] attempts[2]'
        S.startPlan = shape({})
        S.dayPlan = shape({})
        S.volPlan = (send) => send(201, okBody({}))
        for (let [name, f] of Object.entries({
            getTradesStart: () => wdd.getTradesStart('ETH', 'option'),
            downloadTrades: () => wdd.downloadTrades('ETH', 'option', D1, D1 + DAY),
            downloadVolIndex: () => wdd.downloadVolIndex('ETH', D1, D1 + H),
        })) {
            S.failPlan = [503]
            await assert.rejects(f, is, name)
        }
        S.failPlan = [503]
        S.startPlan = shape({ trades: [{ timestamp: 'x' }] })
        await assert.rejects(() => wdd.getTradesStart('ETH', 'option'), is, 'getTradesStart之時刻不符')
        S.failPlan = [503]
        S.volPlan = (send) => send(201, okBody({ data: [[D1, 1, 2, 0.5, 1.5]], continuation: 'x' }))
        await assert.rejects(() => wdd.downloadVolIndex('ETH', D1, D1 + H), is, 'downloadVolIndex之continuation不符')
        S.failPlan = [503]
        let r = await wdd.saveTrades('ETH', 'option', fresh('D25'), '2024-03-01', { dayEnd: '2024-03-01' })
        assert.deepStrictEqual(r.failed, [{ day: '2024-03-01', kind: 'invalidResponse', httpStatus: 201, attempts: 2 }])
    })

    it('D26 每日檔: 只有不存在才算缺日或未下載; 位置為資料夾、上層為檔案、讀不到者拋固定訊息(帶錯誤碼, 不帶路徑), saveTrades於任何請求前即拒', async function() {
        let wdd = mk()
        let msgW = 'failed to write the trade file'
        let msgR = 'failed to read the trade file'
        let opt = { dayEnd: '2024-03-02' }
        //reject, 三個函數皆以該錯誤碼拋, 不送請求、不寫檔
        let reject = async (fd, code, label) => {
            srv.requests.length = 0
            let before = filesIn(fd)
            await assert.rejects(() => wdd.saveTrades('ETH', 'option', fd, '2024-03-01', opt), isWriteErr(msgW, code), `saveTrades ${label}`)
            assert.throws(() => wdd.readTrades(fd, D1, D1 + 2 * DAY), isWriteErr(msgR, code), `readTrades ${label}`)
            assert.throws(() => wdd.summarizeRange(fd, D1, D1 + 2 * DAY), isWriteErr(msgR, code), `summarizeRange ${label}`)
            assert.ok(srv.requests.length === 0, `不應送出請求 ${label}`)
            assert.deepStrictEqual(filesIn(fd), before, `不應寫檔 ${label}`)
        }

        //第2日之位置為資料夾: 第1日亦不下載
        let fd1 = fresh('D26a')
        fs.mkdirSync(fpOfDay(fd1, '2024-03-02'), { recursive: true })
        await reject(fd1, 'EISDIR', '資料夾')

        //年份夾為檔案; 資料夾本身為檔案
        let fd2 = fresh('D26b')
        fs.mkdirSync(fd2)
        fs.writeFileSync(path.join(fd2, '2024'), 'x')
        await reject(fd2, 'ENOTDIR', '年份夾為檔案')
        let fd3 = path.join(fd2, '2024')
        srv.requests.length = 0
        await assert.rejects(() => wdd.saveTrades('ETH', 'option', fd3, '2024-03-01', opt), isWriteErr(msgW, 'ENOTDIR'))
        assert.throws(() => wdd.readTrades(fd3, D1, D1 + DAY), isWriteErr(msgR, 'ENOTDIR'))
        assert.ok(srv.requests.length === 0, '不應送出請求')

        //取不到狀態(替身: 該檔之statSync得EPERM)
        let fd4 = fresh('D26c')
        replaceFs('statSync', (ori, p, ...rest) => {
            if (isSame(String(p), fpOfDay(fd4, '2024-03-02'))) {
                throw Object.assign(new Error(`EPERM: mock, stat '${p}'`), { code: 'EPERM' })
            }
            return ori(p, ...rest)
        })
        await reject(fd4, 'EPERM', '取不到狀態')
        undos.splice(0).forEach((f) => f())

        //檔不存在而取不到上層之狀態(替身: 年份夾之statSync得EPERM): 不能當成缺日
        let fd7 = fresh('D26g')
        replaceFs('statSync', (ori, p, ...rest) => {
            if (isSame(String(p), path.join(fd7, '2024'))) {
                throw Object.assign(new Error(`EPERM: mock, stat '${p}'`), { code: 'EPERM' })
            }
            return ori(p, ...rest)
        })
        await reject(fd7, 'EPERM', '取不到上層之狀態')
        undos.splice(0).forEach((f) => f())

        //檔存在而讀不到內容(替身: readFileSync得EACCES)
        let fd5 = fresh('D26d')
        await wdd.saveTrades('ETH', 'option', fd5, '2024-03-01', opt)
        replaceFs('readFileSync', (ori, p, ...rest) => {
            if (isSame(String(p), fpOfDay(fd5, '2024-03-01'))) {
                throw Object.assign(new Error(`EACCES: mock, open '${p}'`), { code: 'EACCES' })
            }
            return ori(p, ...rest)
        })
        assert.throws(() => wdd.readTrades(fd5, D1, D1 + DAY), isWriteErr(msgR, 'EACCES'))
        undos.splice(0).forEach((f) => f())

        //不存在(資料夾、年份夾或檔案尚未建立)照舊為缺日; 已有檔者照舊略過
        assert.deepStrictEqual(wdd.readTrades(fresh('D26e'), D1, D1 + DAY).missingDays, ['2024-03-01'])
        assert.deepStrictEqual(wdd.readTrades(fd5, D1, D1 + 3 * DAY).missingDays, ['2024-03-03'])
        assert.strictEqual((await wdd.saveTrades('ETH', 'option', fd5, '2024-03-01', opt)).skipped, 2)

        //下載期間由他方存好之日: 輪到時略過, 不重抓
        let fd6 = fresh('D26f')
        S.dayPlan = () => {
            fs.mkdirSync(path.join(fd6, '2024'), { recursive: true })
            fs.copyFileSync(fpOfDay(fd5, '2024-03-02'), fpOfDay(fd6, '2024-03-02'))
            return 'normal'
        }
        srv.requests.length = 0
        let r = await wdd.saveTrades('ETH', 'option', fd6, '2024-03-01', opt)
        assert.ok(r.saved.length === 1 && r.skipped === 1 && srv.requests.length === 1, `他方已存之日 ${JSON.stringify(r)}`)
    })

    it('D27 波動指數之點: 時刻非有限數字(含數字字串)者略過, 其後才去重、篩選、排序; 存檔與回傳一致', async function() {
        let wdd = mk()
        let good = [[D1 + H, 3, 4, 2.5, 3.5], [D1, 1, 2, 0.5, 1.5]]
        S.volPlan = (send) => send(200, okBody({ data: [good[0], [String(D1), 9, 9, 9, 9], good[1], [null, 9, 9, 9, 9], [[D1 + 1], 9, 9, 9, 9], [true, 9, 9, 9, 9], [], 'x'], continuation: null }))
        assert.deepStrictEqual(await wdd.downloadVolIndex('ETH', D1, D1 + 2 * H), [good[1], good[0]])
        assert.deepStrictEqual(await wdd.downloadVolIndex('ETH', 0, D1 + 2 * H), [good[1], good[0]])
        let fd = fresh('D27')
        let fp = path.join(fd, 'v.csv')
        let r = await wdd.saveVolIndex('ETH', fp, D1, D1 + 2 * H)
        assert.deepStrictEqual(r, { n: 2, from: new Date(D1).toISOString(), to: new Date(D1 + H).toISOString() })
        assert.strictEqual(fs.readFileSync(fp, 'utf8'), `ts,open,high,low,close\n${D1},1,2,0.5,1.5\n${D1 + H},3,4,2.5,3.5\n`)

        //有點而沒有一點之時刻可用: 回應格式不符, 既有檔不變(不得以只有欄名之檔取代)
        let before = fs.readFileSync(fp, 'utf8')
        S.volPlan = (send) => send(200, okBody({ data: [[String(D1), 9, 9, 9, 9]] }))
        await assert.rejects(wdd.saveVolIndex('ETH', fp, D1, D1 + H), { kind: 'invalidResponse', httpStatus: 200, attempts: 1 })
        await assert.rejects(wdd.downloadVolIndex('ETH', D1, D1 + H), { kind: 'invalidResponse' })
        assert.strictEqual(fs.readFileSync(fp, 'utf8'), before)

        //點皆在範圍外: 時刻可用而無一在內, 為無資料
        S.volPlan = (send) => send(200, okBody({ data: [[D1 + H, 9, 9, 9, 9]] }))
        assert.deepStrictEqual(await wdd.saveVolIndex('ETH', fp, D1, D1 + H), { n: 0, from: null, to: null })
        assert.strictEqual(fs.readFileSync(fp, 'utf8'), 'ts,open,high,low,close\n')
    })

    it('D28 downloadTrades: 以字串化之成交編號去重(數字與字串視為同一筆, 保留先出現之原物件), 時刻非有限數字者略過(同正規化)', async function() {
        let wdd = mk()
        let tr = (id, ts) => ({ ...TRADES[0], trade_id: id, timestamp: ts })
        let pages = [
            { trades: [tr(123, D1 + 1000), tr('7', D1 + 1000)], has_more: true },
            { trades: [tr('123', D1 + 1000), tr(7, D1 + 1000), tr('8', String(D1 + 2000)), tr('9', [D1 + 2000]), tr('10', D1 + 3000)], has_more: false },
        ]
        S.dayPlan = (req, res, send) => {
            send(200, okBody(pages.shift()))
            return 'sent'
        }
        let r = await wdd.downloadTrades('ETH', 'option', D1, D1 + DAY, { count: 10 })
        assert.deepStrictEqual(r.trades.map((t) => [t.trade_id, t.timestamp]), [[123, D1 + 1000], ['7', D1 + 1000], ['10', D1 + 3000]])
        assert.ok(r.pages === 2 && r.trades.every((t) => normalizeTrade(t) !== null), '取得者皆應可正規化')

        //區間含0時, null、false等不得以0計而入
        S.dayPlan = (req, res, send) => {
            send(200, okBody({ trades: [tr('1', null), tr('2', false), tr('3', ''), tr('4', 0)], has_more: false }))
            return 'sent'
        }
        S.startPlan = plan(200, okBody({ trades: [{ timestamp: -DAY }] }))
        assert.deepStrictEqual((await wdd.downloadTrades('ETH', 'option', -10, 10)).trades.map((t) => t.trade_id), ['4'])

        //有成交而沒有一筆之時刻可用: 回應格式不符, 不得當成無成交
        S.dayPlan = (req, res, send) => {
            send(200, okBody({ trades: [tr('1', String(D1)), tr('2', null), null], has_more: false }))
            return 'sent'
        }
        await assert.rejects(wdd.downloadTrades('ETH', 'option', D1, D1 + DAY), { kind: 'invalidResponse', httpStatus: 200, attempts: 1 })
    })

    it('D29 downloadVolIndex之continuation: 數字字串轉為數字才比較與送出(不以字典序比較), 給了而非有限數字者為回應格式不符(資料為空者亦同), 未給、null、0或無資料者停止', async function() {
        let wdd = mk()
        let ends = () => srv.requests.map((q) => new URL(q.url, 'http://127.0.0.1').searchParams.get('end_timestamp'))
        let run = async (conts, data = [[500, 1, 2, 0.5, 1.5]]) => {
            srv.requests.length = 0
            let list = [...conts]
            S.volPlan = (send) => send(200, okBody({ data, continuation: list.shift() }))
            return wdd.downloadVolIndex('ETH', 100, 2000)
        }
        await run(['999', '1000', null])
        assert.deepStrictEqual(ends(), ['2000', '999'], '不前進者應停止')
        await run([' 1e3 ', '998', 997, undefined])
        assert.deepStrictEqual(ends(), ['2000', '1000', '998', '997'])
        for (let stop of [null, undefined, 0, '0', 2000, '2000', 2001]) {
            assert.ok((await run([stop])).length === 1 && srv.requests.length === 1, `應停止 ${stop}`)
        }
        for (let bad of ['abc', '', ' ', '0x10', true, false, {}, [900], { a: 1 }]) {
            await assert.rejects(() => run([bad]), (e) => e.kind === 'invalidResponse' && e.httpStatus === 200 && e.attempts === 1, `應為格式不符 ${JSON.stringify(bad)}`)
            assert.ok(srv.requests.length === 1, '不應續頁')
            await assert.rejects(() => run([bad], []), { kind: 'invalidResponse', httpStatus: 200, attempts: 1 }, `資料為空而格式不符 ${JSON.stringify(bad)}`)
        }
        for (let stop of [null, undefined, 0, '0', 999, '999', 2000]) { //999為有效而會前進者: 資料為空即停止
            assert.ok((await run([stop], [])).length === 0 && srv.requests.length === 1, `無資料時應停止 ${stop}`)
        }
    })

    it('D30 文件所載: 已有當日檔者不比對內容即略過(資料夾由不同幣別共用時亦同); 其餘種類之失敗亦使連線層失敗重新計數; 警告每行程對每個函數與鍵一次', async function() {
        fc.set(D1 + 5 * DAY)
        let wdd = mk({ retryTimes: 0 })
        let fd = fresh('D30a')
        await wdd.saveTrades('ETH', 'option', fd, '2024-03-01', { dayEnd: '2024-03-01' })
        srv.requests.length = 0
        let r = await wdd.saveTrades('BTC', 'option', fd, '2024-03-01', { dayEnd: '2024-03-01' })
        assert.ok(r.skipped === 1 && r.saved.length === 0 && srv.requests.length === 0, `共用資料夾 ${JSON.stringify(r)}`)

        //連線層失敗2日、5xx 1日、連線層失敗2日: 未達連續3日, 不停止
        S.netDays = new Set(['2024-02-27', '2024-02-28', '2024-03-01', '2024-03-02'])
        S.errDays = new Set(['2024-02-29'])
        let n = await wdd.saveTrades('ETH', 'option', fresh('D30b'), '2024-02-27', { dayEnd: '2024-03-02' })
        assert.deepStrictEqual(n.failed.map((x) => x.kind), ['network', 'network', 'httpError', 'network', 'network'])
        assert.strictEqual(n.halted, null)

        //同一行程之第2個下載器, 同一函數與鍵不再警告
        getOptReader.resetWarned()
        let got = [[], []]
        got.forEach((v) => mk({ timeRetry: -1, debug: true, funLog: (m) => v.push(m) }))
        assert.deepStrictEqual(got.map((v) => v.length), [1, 0])
    })

    //link, 建連結(Windows為junction, 不需特別權限; 其他平台為符號連結), 各案結束後移除
    let link = (target, fp) => {
        fs.symlinkSync(target, fp, 'junction')
        undos.push(() => fs.unlinkSync(fp))
    }

    it('D31 輸出位置之上層為懸空之連結者於送出請求前即拒(code為ENOENT, 同寫檔失敗), 讀取時為缺日: saveVolIndex與saveTrades', async function() {
        let wdd = mk()
        let fd = fresh('D31')
        let gone = path.join(fd, 'gone')
        fs.mkdirSync(path.join(fd, 'days'), { recursive: true })
        fs.mkdirSync(gone)
        link(gone, path.join(fd, 'lnk'))
        link(gone, path.join(fd, 'days', '2024'))
        fs.rmdirSync(gone)

        //連結為直接之上層, 或其下另有尚不存在之資料夾
        for (let name of ['lnk/v.csv', 'lnk/a/b/v.csv']) {
            await assert.rejects(() => wdd.saveVolIndex('ETH', path.join(fd, name), D1, D1 + H), isWriteErr('failed to write the volatility index file', 'ENOENT'), name)
        }

        //saveTrades: 每日檔之資料夾、其上層、年份夾為懸空之連結
        for (let name of ['lnk', 'lnk/a', 'days']) {
            await assert.rejects(() => wdd.saveTrades('ETH', 'option', path.join(fd, name), '2024-03-01', { dayEnd: '2024-03-01' }), isWriteErr('failed to write the trade file', 'ENOENT'), name)
            assert.deepStrictEqual(wdd.readTrades(path.join(fd, name), D1, D1 + DAY).missingDays, ['2024-03-01'], name)
        }
        assert.strictEqual(srv.requests.length, 0, '不應送出請求')
        assert.deepStrictEqual(fs.readdirSync(fd).sort(), ['days', 'lnk'])

        //對照: 所指之資料夾存在時照常
        fs.mkdirSync(gone)
        assert.strictEqual((await wdd.saveVolIndex('ETH', path.join(fd, 'lnk/a/b/v.csv'), D1, D1 + H)).n, 1)
        assert.strictEqual((await wdd.saveTrades('ETH', 'option', path.join(fd, 'days'), '2024-03-01', { dayEnd: '2024-03-01' })).saved.length, 1)
        assert.deepStrictEqual(filesIn(gone), ['2024-03-01.csv.gz', 'a/b/v.csv'])
    })

    it('D32 每日檔之位置為連結: 只有指向檔案者視為已有檔, 指向資料夾與循環之連結於送出請求前以EINVAL拒(同saveVolIndex); 輪到該日時另判一次', async function() {
        let wdd = mk()
        let fd = fresh('D32')
        let msgW = 'failed to write the trade file'
        let msgR = 'failed to read the trade file'
        let opt = { dayEnd: '2024-03-02' }
        let dirOf = (name) => {
            let p = path.join(fd, name)
            fs.mkdirSync(path.join(p, '2024'), { recursive: true })
            return p
        }
        let target = path.join(fd, 'target')
        fs.mkdirSync(target, { recursive: true })

        let fd1 = dirOf('folder')
        link(target, fpOfDay(fd1, '2024-03-02'))
        let fd2 = dirOf('loop')
        link(path.join(fd, 'loopB'), fpOfDay(fd2, '2024-03-02'))
        link(fpOfDay(fd2, '2024-03-02'), path.join(fd, 'loopB'))
        for (let [p, codeR] of [[fd1, 'EISDIR'], [fd2, 'ELOOP']]) {
            await assert.rejects(() => wdd.saveTrades('ETH', 'option', p, '2024-03-01', opt), isWriteErr(msgW, 'EINVAL'))
            await assert.rejects(() => wdd.saveVolIndex('ETH', fpOfDay(p, '2024-03-02'), D1, D1 + H), isWriteErr('failed to write the volatility index file', 'EINVAL'))
            assert.throws(() => wdd.readTrades(p, D1, D1 + 2 * DAY), isWriteErr(msgR, codeR))
        }
        assert.strictEqual(srv.requests.length, 0, '不應送出請求')

        //指向檔案之連結: 已有檔而略過, 讀取照常(不能建檔案連結之環境以替身令該檔之lstat為連結)
        let fd3 = dirOf('file')
        await wdd.saveTrades('ETH', 'option', path.join(fd, 'src'), '2024-03-01', opt)
        let from = fpOfDay(path.join(fd, 'src'), '2024-03-02')
        let to = fpOfDay(fd3, '2024-03-02')
        try {
            fs.symlinkSync(from, to, 'file')
        }
        catch (err) {
            fs.copyFileSync(from, to)
            replaceFs('lstatSync', (ori, p, ...rest) => {
                let s = ori(p, ...rest)
                return isSame(String(p), to) ? Object.assign(Object.create(s), { isSymbolicLink: () => true, isFile: () => false }) : s
            })
        }
        srv.requests.length = 0
        let r = await wdd.saveTrades('ETH', 'option', fd3, '2024-03-01', opt)
        assert.ok(r.saved.length === 1 && r.skipped === 1 && dayQs().length === 1, `指向檔案之連結 ${JSON.stringify(r)}`)
        assert.strictEqual(wdd.readTrades(fd3, D1, D1 + 2 * DAY).missingDays.length, 0)
        undos.splice(-1).forEach((f) => process.platform === 'win32' && f())

        //下載第1日之期間, 第2日之位置變為指向資料夾之連結: 輪到時即拒, 不下載該日
        let fd4 = dirOf('late')
        S.dayPlan = () => {
            link(target, fpOfDay(fd4, '2024-03-02'))
            return 'normal'
        }
        srv.requests.length = 0
        await assert.rejects(() => wdd.saveTrades('ETH', 'option', fd4, '2024-03-01', opt), isWriteErr(msgW, 'EINVAL'))
        assert.strictEqual(srv.requests.length, 1)
        assert.deepStrictEqual(fs.readdirSync(target), [])
    })

    it('D33 輸出路徑含..者, 下載前之檢查依作業系統判定(同寫檔): POSIX之「連結/..」為連結所指之上層, Windows先以字面消去..', async function() {
        let wdd = mk()
        let fd = fresh('D33').replace(/\\/g, '/')
        fs.mkdirSync(`${fd}/real/deep`, { recursive: true })
        fs.mkdirSync(`${fd}/real/out`)
        fs.writeFileSync(`${fd}/out`, 'file')
        link(path.resolve(`${fd}/real/deep`), `${fd}/lnk`)
        let msg = 'failed to write the volatility index file'
        if (process.platform === 'win32') {
            await assert.rejects(() => wdd.saveVolIndex('ETH', `${fd}/lnk/../out/v.csv`, D1, D1 + H), isWriteErr(msg, 'ENOTDIR'))
            assert.strictEqual(srv.requests.length, 0, '不應送出請求')
        }
        else {
            assert.strictEqual((await wdd.saveVolIndex('ETH', `${fd}/lnk/../out/v.csv`, D1, D1 + H)).n, 1)
            assert.deepStrictEqual(filesIn(`${fd}/real`), ['out/v.csv'])
        }

        //對照: 沒有連結者兩種系統相同, 絕對與相對路徑相同
        srv.requests.length = 0
        await assert.rejects(() => wdd.saveVolIndex('ETH', `${fd}/real/../out/v.csv`, D1, D1 + H), isWriteErr(msg, 'ENOTDIR'))
        assert.strictEqual(srv.requests.length, 0, '不應送出請求')
        let rel = path.relative(path.resolve('.'), fd).replace(/\\/g, '/')
        for (let p of [`${fd}/real/../x/v.csv`, `${rel}/real/../y/z/v.csv`]) {
            assert.strictEqual((await wdd.saveVolIndex('ETH', p, D1, D1 + H)).n, 1)
        }
        assert.ok(fs.existsSync(`${fd}/x/v.csv`) && fs.existsSync(`${fd}/y/z/v.csv`), '應寫於..所指之處')
    })

    it('D34 saveTrades之count: 於入口檢測一次而警告恰一則: 全部略過、範圍內沒有日、實際下載多日者皆同', async function() {
        let msgCount = '[w-dwdata-deribit downloadTrades] invalid opt.count: must be an integer between 1 and 10000, using default 10000'
        let wdd = mk()
        let fd = fresh('D34')
        await wdd.saveTrades('ETH', 'option', fd, '2024-03-01', { dayEnd: '2024-03-02' })
        //run, 每次請求時清除「已警告」之紀錄: 其後若再檢測count即會重複警告
        let run = async (dir, dayStart, count) => {
            getOptReader.resetWarned()
            srv.requests.length = 0
            S.dayPlan = () => {
                getOptReader.resetWarned()
                return 'normal'
            }
            let msgs = []
            let r = await wdd.saveTrades('ETH', 'option', dir, dayStart, spy({ dayEnd: '2024-03-02', count, debug: true, funLog: (m) => msgs.push(m) }, []))
            return [r.days, r.skipped, dayQs().map((q) => q.get('count')), msgs]
        }
        for (let bad of [new Error('sec-ret-val'), 0, 'x', 10001]) {
            assert.deepStrictEqual(await run(fd, '2024-03-01', bad), [2, 2, [], [msgCount]], `全部略過 ${bad}`)
            assert.deepStrictEqual(await run(fd, '2024-03-03', bad), [0, 0, [], [msgCount]], `沒有日 ${bad}`)
            assert.deepStrictEqual(await run(fresh('D34b'), '2024-03-01', bad), [2, 0, ['10000', '10000'], [msgCount]], `下載兩日 ${bad}`)
        }

        //對照: 有效之值(含數字字串)與未給者不警告
        for (let [good, want] of [[7000, '7000'], ['7000', '7000'], [undefined, '10000'], [null, '10000']]) {
            assert.deepStrictEqual(await run(fd, '2024-03-01', good), [2, 2, [], []])
            assert.deepStrictEqual(await run(fresh('D34b'), '2024-03-01', good), [2, 0, [want, want], []])
        }
        for (let good of [1, 10000]) { //界線
            assert.deepStrictEqual(await run(fd, '2024-03-01', good), [2, 2, [], []])
        }

        //debug與funLog於建立時所給而呼叫時未給者, 沿用建立時所給
        getOptReader.resetWarned()
        let msgs = []
        await mk({ debug: true, funLog: (m) => msgs.push(m) }).saveTrades('ETH', 'option', fd, '2024-03-01', { dayEnd: '2024-03-02', count: 0 })
        assert.deepStrictEqual(msgs, [msgCount])
    })

    it('D35 downloadTrades之續頁起點: 取該頁各成交時刻之最大者(數字與數字字串皆計入); 滿頁而無新成交且含時刻不可用者為回應格式不符', async function() {
        let wdd = mk()
        let tr = (id, ts) => ({ ...TRADES[0], trade_id: id, timestamp: ts })
        let starts = () => dayQs().map((q) => Number(q.get('start_timestamp')) - D1)
        //byTime, 依時刻(數字或數字字串)供應list, 每頁至多count筆
        let byTime = (list) => (req, res, send, a) => {
            let count = Number(new URL(req.url, 'http://127.0.0.1').searchParams.get('count'))
            let rest = list.filter((t) => Number(t.timestamp) >= a)
            send(200, okBody({ trades: rest.slice(0, count), has_more: rest.length > count }))
            return 'sent'
        }
        //fixed, 依序回各頁, 用完後重複最後一頁
        let fixed = (pages) => (req, res, send) => {
            send(200, okBody(pages.length > 1 ? pages.shift() : pages[0]))
            return 'sent'
        }
        let run = async (planOf, count = 2) => {
            srv.requests.length = 0
            S.dayPlan = planOf
            let r = await wdd.downloadTrades('ETH', 'option', D1, D1 + DAY, { count })
            return [r.trades.map((t) => t.trade_id), starts()]
        }

        //滿頁而較晚者為數字字串: 自該時刻續頁, 其後之成交不漏; 字串時刻者不列入結果
        assert.deepStrictEqual(await run(byTime([tr('a', D1 + 1000), tr('b', String(D1 + 1100)), tr('c', D1 + 1200)])), [['a', 'c'], [0, 1100]])

        //該頁之新成交為0而起點有前進: 續頁
        assert.deepStrictEqual(await run(byTime([tr('z', D1 + 900), tr('a', D1 + 1000), tr('b', String(D1 + 1100)), tr('c', D1 + 1200)])), [['z', 'a', 'c'], [0, 1000, 1100]])
        let page = (trades, more = true) => ({ trades, has_more: more })
        assert.deepStrictEqual(await run(fixed([page([tr('a', D1 + 1000)]), page([tr('a', D1 + 1000), tr('b', String(D1 + 1100))]), page([tr('b', String(D1 + 1100)), tr('c', D1 + 1100)], false)]), 10), [['a', 'c'], [0, 1000, 1100]], '未達單頁上限者亦自該時刻(含)續頁')

        //取最大者, 不是最後一筆
        assert.deepStrictEqual(await run(fixed([page([tr('a', D1 + 1150), tr('b', String(D1 + 1100))]), page([tr('c', D1 + 1200)], false)])), [['a', 'c'], [0, 1150]])
        assert.deepStrictEqual(await run(fixed([page([tr('b', String(D1 + 1150)), tr('a', D1 + 1100)]), page([tr('c', D1 + 1200)], false)])), [['a', 'c'], [0, 1150]])

        //滿頁而無新成交: 含時刻完全不可用者為回應格式不符, 否則為同一時刻之成交過多; 範圍外之時刻不作續頁起點
        for (let bad of [tr('x', 'abc'), tr('x', ''), tr('x', null), tr('x', true), tr('x', [D1 + 1100]), { trade_id: 'x' }, null]) {
            await assert.rejects(run(fixed([page([tr('a', D1 + 1000), bad])])), { kind: 'invalidResponse', httpStatus: 200, attempts: 1 }, JSON.stringify(bad))
            assert.deepStrictEqual(starts(), [0, 1000])
        }
        for (let other of [tr('b', D1 + 1000), tr('b', String(D1 + 1000)), tr('b', String(D1 + 2 * DAY)), tr('b', D1 + 2 * DAY)]) {
            await assert.rejects(run(fixed([page([tr('a', D1 + 1000), other])])), { kind: 'pagingLimit' }, JSON.stringify(other.timestamp))
        }
    })

    it('D36 Object.prototype帶同名唯讀屬性時, 轉交下層之選項照常生效(定義為自有屬性)', async function() {
        let proto = Object.getPrototypeOf({})
        let withProto = (key, f) => {
            Object.defineProperty(proto, key, { value: 7, writable: false, configurable: true })
            try {
                return f()
            }
            finally {
                delete proto[key]
            }
        }
        let wdd = withProto('minGapMs', () => mk({ minGapMs: 30 }))
        let r = await withProto('count', () => wdd.saveTrades('ETH', 'option', fresh('D36'), '2024-03-01', { dayEnd: '2024-03-02', count: 100 }))
        assert.strictEqual(r.saved.length, 2)
        assert.deepStrictEqual(dayQs().map((q) => q.get('count')), ['100', '100'])
        assert.deepStrictEqual(fc.sleeps, [30])
    })

    //runChdir, 於子行程以fdFrom為工作目錄呼叫存檔函數, 呼叫一返回即切換至fdTo(不在本行程內切換工作目錄); 先斷言前提成立: 切換時該呼叫尚未完成
    let runChdir = async (fdFrom, fdTo, fn, args) => {
        let fpWorker = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tools', 'chdirWorker.mjs')
        let out = await new Promise((resolve, reject) => {
            execFile(process.execPath, [fpWorker, JSON.stringify({ host, fn, args, fdTo })], { cwd: fdFrom, timeout: 60000, windowsHide: true }, (err, stdout, stderr) => {
                err ? reject(new Error(`子行程失敗: ${stderr || err.message}`)) : resolve(JSON.parse(stdout))
            })
        })
        assert.deepStrictEqual({ cwd: fs.realpathSync(out.cwd), settled: out.settled }, { cwd: fs.realpathSync(fdTo), settled: false }, '前提: 切換時呼叫尚未完成')
        return out
    }

    //mkPair, 兩個資料夾: a為呼叫時之工作目錄, b為呼叫後所切換至者(放有同名項目)
    let mkPair = (name, files) => {
        let fd = fresh(name)
        let [a, b] = ['a', 'b'].map((v) => path.join(fd, v))
        fs.mkdirSync(a, { recursive: true })
        for (let f of files) {
            fs.mkdirSync(path.dirname(path.join(b, f)), { recursive: true })
            fs.writeFileSync(path.join(b, f), `keep ${f}`)
        }
        return [a, b]
    }
    let textsIn = (fd) => filesIn(fd).map((f) => [f, fs.readFileSync(path.join(fd, f), 'utf8')])

    it('D37 saveVolIndex: 相對路徑以呼叫當下之工作目錄定案, 下載期間切換至有同名檔案之資料夾者仍寫於原處而他處不變; 絕對路徑同', async function() {
        let fps = { rel: () => 'out/v.csv', dot: () => './x/../out/v.csv', abs: (a) => path.join(a, 'out', 'v.csv') }
        if (process.platform === 'win32') {
            fps.drive = (a) => `${a.slice(0, 2)}out/v.csv` //只給磁碟代號者為該磁碟之工作目錄
        }
        let want = ['ts,open,high,low,close', ...DVOL.slice(0, 2).map((p) => p.join(','))].join('\n') + '\n'
        for (let [k, fpOf] of Object.entries(fps)) {
            let [a, b] = mkPair(`D37-${k}`, ['out/v.csv'])
            let keep = textsIn(b)
            let out = await runChdir(a, b, 'saveVolIndex', ['ETH', fpOf(a), D1, D1 + 2 * H])
            assert.deepStrictEqual(out.r, { n: 2, from: '2024-03-01T00:00:00.000Z', to: '2024-03-01T01:00:00.000Z' }, k)
            assert.deepStrictEqual(textsIn(a), [['out/v.csv', want]], k)
            assert.deepStrictEqual(textsIn(b), keep, k)
        }
    })

    it('D38 saveTrades: 每日檔之資料夾以呼叫當下之工作目錄定案, 下載期間切換至有同名檔案之資料夾者, 已有檔之判定與寫入皆及於原處; 絕對路徑同', async function() {
        let f1 = 'data/2024/2024-03-01.csv.gz'
        let f2 = 'data/2024/2024-03-02.csv.gz'
        let fds = { rel: () => './data', abs: (a) => path.join(a, 'data') }
        for (let [k, fdOf] of Object.entries(fds)) {
            let [a, b] = mkPair(`D38-${k}`, [f1, f2])
            let keep = textsIn(b)
            let args = ['ETH', 'option', fdOf(a), '2024-03-01', { dayEnd: '2024-03-02' }]
            let out = await runChdir(a, b, 'saveTrades', args)
            assert.deepStrictEqual([out.r.saved.map((v) => v.day), out.r.skipped, out.r.failed], [['2024-03-01', '2024-03-02'], 0, []], k)
            assert.deepStrictEqual(filesIn(a), [f1, f2], k)
            assert.deepStrictEqual(mk().readTrades(path.join(a, 'data'), D1, D1 + 2 * DAY).trades.map((t) => t.id), idsIn(D1, D1 + 2 * DAY), k)
            assert.deepStrictEqual(textsIn(b), keep, k)

            //原處已有檔者照常略過(他處沒有檔)
            let [, c] = mkPair(`D38-${k}-c`, ['other.txt'])
            let again = await runChdir(a, c, 'saveTrades', args)
            assert.deepStrictEqual([again.r.saved, again.r.skipped], [[], 2], k)
            assert.deepStrictEqual(filesIn(c), ['other.txt'], k)
        }
    })

    it('D39 路徑含不成對之代理碼元(無法以UTF-8表示, 寫入會落到另一個名稱)者拋, 先於任何請求與讀檔; 成對者(如表情符號)照常', async function() {
        let wdd = mk()
        S.volPlan = (send) => send(400, { jsonrpc: '2.0', error: { code: -32602, message: 'x' } }) //未拒絕者亦不會寫檔
        for (let u of ['\u{D800}', '\u{DC00}', 'a\u{D83D}', '\u{DE00}b', '\u{DE00}\u{D83D}']) {
            for (let p of [path.join(FD, 'D39', u), path.join(FD, 'D39', u, 'y')]) {
                let is = (name) => (e) => e.message === `invalid ${name}: must not contain a lone surrogate`
                let k = JSON.stringify(u)
                await assert.rejects(() => wdd.saveVolIndex('ETH', p, D1, D1 + H), is('fp'), `saveVolIndex ${k}`)
                await assert.rejects(() => wdd.saveTrades('ETH', 'bad', p, '2024-03-01'), is('fdTrades'), `saveTrades ${k}`)
                assert.throws(() => wdd.readTrades(p, D1, D1 + DAY), is('fdTrades'), `readTrades ${k}`)
                assert.throws(() => wdd.summarizeRange(p, D1, D1 + DAY), is('fdTrades'), `summarizeRange ${k}`)
            }
        }
        assert.ok(srv.requests.length === 0, '不應送出請求')
        let fd = path.join(fresh('D39'), '\u{1F600}')
        let r = await wdd.saveTrades('ETH', 'option', fd, '2024-03-01', { dayEnd: '2024-03-01' })
        assert.ok(r.saved.length === 1 && wdd.readTrades(fd, D1, D1 + DAY).trades.length === 28, '成對者應照常')
    })
})
