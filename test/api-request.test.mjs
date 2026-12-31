//w-dwdata-deribit: 請求端(Node內建之fetch: 查詢字串、節流、逾時、重試與分類、轉址、本體之讀取、已移除之opt.proxy、觀察回調); 以本機假伺服器(只聽127.0.0.1之系統配發埠)與假時鐘核對, 等待以事件(onTrace)與假時鐘之sleeps核對, 不以實際延時
//逾時之案(Q8、Q15)以事件(伺服器已收到請求、回應標頭已到)為同步點, 再於假時鐘觸發逾時, 只斷言語意(分類為timeout), 不斷言耗時
//環境變數之代理(NODE_USE_ENV_PROXY=1)須另起行程, 以手動工具核對: node test/tools/envProxy.mjs
import assert from 'assert'
import zlib from 'zlib'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import WDwdataDeribit from '../src/WDwdataDeribit.mjs'
import { makeClient, classifyResult } from '../src/request.mjs'
import timers from '../src/timers.mjs'
import { installFakeClock, limitReads } from './tools/fakeClock.mjs'
import { startServer, sendJson, withNoProxy } from './tools/fakeServer.mjs'


describe('api-request', function() {

    let srv = null
    let S = { plan: [] }
    let restoreProxy = null
    let fc = null
    let ok = (res) => sendJson(res, 200, { jsonrpc: '2.0', result: { v: 1 } })
    let ERR = (code) => ({ jsonrpc: '2.0', error: { code, message: 'x' } })

    before(async function() {
        restoreProxy = withNoProxy()
        srv = await startServer((req, res) => {
            let step = S.plan.length ? S.plan.shift() : null
            if (step === null) {
                return ok(res)
            }
            return step(req, res)
        })
    })

    after(async function() {
        await srv.close()
        restoreProxy()
    })

    beforeEach(function() {
        S.plan = []
        srv.requests.length = 0
        fc = installFakeClock()
        getOptReader.resetWarned()
    })

    afterEach(function() {
        fc.restore()
    })

    let plan = (...codes) => {
        for (let c of codes) {
            S.plan.push((req, res) => sendJson(res, c, ERR(13028)))
        }
    }
    let url = () => `${srv.host}/api/v2/public/x`
    let kinds = (evs) => evs.filter((e) => e.type === 'attempt').map((e) => [e.attempt, e.kind, e.httpStatus])
    let waits = (evs) => evs.filter((e) => e.type === 'retry').map((e) => [e.attempt, e.wait, e.kind])

    it('Q1 classifyResult: 各種結果之分類與是否重試', function() {
        let c = (status, json, extra = {}) => classifyResult({ status, json, err: null, aborted: false, ...extra })
        let want = (r, kind, retry) => assert.ok(r.kind === kind && r.retry === retry, `分類不符 ${JSON.stringify(r)} 應為 ${kind} ${retry}`)
        want(c(200, { result: { a: 1 } }), 'ok', false)
        want(c(200, { result: 0 }), 'ok', false)
        want(c(200, { result: false }), 'ok', false)
        want(c(200, { result: null }), 'invalidResponse', true)
        want(c(200, {}), 'invalidResponse', true)
        want(c(200, null), 'invalidResponse', true)
        want(c(204, null), 'invalidResponse', true)
        want(c(429, ERR(-1)), 'rateLimited', true)
        want(c(200, ERR(10028)), 'rateLimited', true)
        want(c(400, ERR(10028)), 'rateLimited', true)
        assert.ok(c(200, ERR(10028)).code === 10028 && c(500, ERR(-32000)).code === -32000 && c(500, null).code === null && c(500, ERR(1.5)).code === null, '錯誤代碼之取值不符')
        want(c(503, ERR(13028)), 'maintenance', true)
        want(c(400, ERR(-32602)), 'badRequest', false)
        want(c(404, null), 'httpError', false)
        want(c(401, null), 'httpError', false)
        want(c(301, null), 'httpError', false)
        want(c(500, null), 'httpError', true)
        want(c(502, null), 'httpError', true)
        want(c(504, null), 'httpError', true)
        let net = classifyResult({ status: null, json: null, err: new Error('x'), aborted: false })
        want(net, 'network', true)
        let to = classifyResult({ status: null, json: null, err: new Error('x'), aborted: true })
        want(to, 'timeout', true)
        assert.ok(net.httpStatus === null && to.httpStatus === null, '無回應者HTTP狀態應為null')
    })

    it('Q2 重試: 503兩次後成功, 事件為三次嘗試與兩次等待(1、3秒), 以假時鐘之sleeps核對, 不實際等待', async function() {
        let evs = []
        let c = makeClient({ minGapMs: 0, onTrace: (e) => evs.push(e) })
        plan(503, 503)
        let r = await c.getResult(url(), { a: 1 })
        assert.deepStrictEqual(r, { result: { v: 1 }, httpStatus: 200, attempts: 3 })
        assert.deepStrictEqual(kinds(evs), [[1, 'maintenance', 503], [2, 'maintenance', 503], [3, 'ok', 200]])
        assert.deepStrictEqual(waits(evs), [[1, 1000, 'maintenance'], [2, 3000, 'maintenance']])
        assert.deepStrictEqual(fc.sleeps, [1000, 3000])
        assert.ok(c.stats.requests === 3 && srv.requests.length === 3, `請求數不符 ${c.stats.requests} ${srv.requests.length}`)

        //查詢參數與標頭
        assert.ok(srv.requests[0].url === '/api/v2/public/x?a=1' && srv.requests[0].headers.accept === 'application/json', `請求不符 ${srv.requests[0].url}`)
    })

    it('Q3 重試用盡: 預設重試3次(共4次嘗試, 等待1、3、9秒), 失敗物件帶kind、狀態、代碼、嘗試次數, 訊息不帶網址與參數', async function() {
        let evs = []
        let c = makeClient({ minGapMs: 0, onTrace: (e) => evs.push(e) })
        plan(503, 503, 503, 503, 503)
        await assert.rejects(() => c.getResult(url(), { secretParam: 'sec-ret-123' }), (e) => {
            return e.kind === 'maintenance' && e.httpStatus === 503 && e.code === 13028 && e.attempts === 4 && e.message === 'request failed: kind[maintenance] status[503] attempts[4]' && !/127\.0\.0\.1|sec-ret/.test(e.message)
        })
        assert.deepStrictEqual(waits(evs).map((x) => x[1]), [1000, 3000, 9000])
        assert.deepStrictEqual(fc.sleeps, [1000, 3000, 9000])
        assert.ok(srv.requests.length === 4, '應送出4次請求')

        //retryTimes為0 ⇒ 不重試; 等待之上限timeRetryMax
        S.plan = []
        plan(503, 503, 503, 503)
        let c0 = makeClient({ minGapMs: 0, retryTimes: 0 })
        await assert.rejects(() => c0.getResult(url(), {}), (e) => e.attempts === 1)
        S.plan = []
        plan(503, 503, 503, 503)
        let evs2 = []
        fc.sleeps.length = 0
        let c1 = makeClient({ minGapMs: 0, timeRetryMax: 2500, onTrace: (e) => evs2.push(e) })
        await assert.rejects(() => c1.getResult(url(), {}), (e) => e.attempts === 4)
        assert.deepStrictEqual(waits(evs2).map((x) => x[1]), [1000, 2500, 2500])
    })

    it('Q4 分類: 400與404與3xx不重試(3xx不跟隨), 429與流量限制代碼(含HTTP 200)與5xx與非JSON之2xx重試', async function() {

        //400: 不重試
        let c = makeClient({ minGapMs: 0 })
        plan(400)
        await assert.rejects(() => c.getResult(url(), {}), (e) => e.kind === 'badRequest' && e.attempts === 1)
        assert.ok(srv.requests.length === 1, '400不應重試')

        //404、301: 不重試; 301不跟隨(只送一次請求)
        S.plan.push((req, res) => sendJson(res, 404, ERR(-32601)))
        await assert.rejects(() => c.getResult(url(), {}), (e) => e.kind === 'httpError' && e.httpStatus === 404 && e.attempts === 1)
        S.plan.push((req, res) => {
            res.writeHead(301, { Location: `${srv.host}/other` })
            res.end()
        })
        await assert.rejects(() => c.getResult(url(), {}), (e) => e.kind === 'httpError' && e.httpStatus === 301 && e.attempts === 1)
        assert.ok(srv.requests.length === 3 && srv.requests.every((q) => q.url.startsWith('/api/')), '3xx不應被跟隨')

        //429: 重試後成功
        let evs = []
        let c2 = makeClient({ minGapMs: 0, onTrace: (e) => evs.push(e) })
        plan(429)
        assert.deepStrictEqual((await c2.getResult(url(), {})).result, { v: 1 })
        assert.deepStrictEqual(kinds(evs), [[1, 'rateLimited', 429], [2, 'ok', 200]])

        //HTTP 200而為流量限制之錯誤代碼10028: 視為rateLimited並重試
        evs.length = 0
        S.plan.push((req, res) => sendJson(res, 200, ERR(10028)))
        assert.deepStrictEqual((await c2.getResult(url(), {})).result, { v: 1 })
        assert.deepStrictEqual(kinds(evs), [[1, 'rateLimited', 200], [2, 'ok', 200]])

        //500: 重試; HTTP 200之HTML頁面(如代理之頁面): 重試
        evs.length = 0
        plan(500)
        S.plan.push((req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/html' })
            res.end('<html>proxy page</html>')
        })
        assert.deepStrictEqual((await c2.getResult(url(), {})).result, { v: 1 })
        assert.deepStrictEqual(kinds(evs), [[1, 'httpError', 500], [2, 'invalidResponse', 200], [3, 'ok', 200]])

        //重試用盡之invalidResponse: 失敗物件之kind
        let c3 = makeClient({ minGapMs: 0, retryTimes: 1 })
        for (let i = 0; i < 2; i++) {
            S.plan.push((req, res) => sendJson(res, 200, { jsonrpc: '2.0' }))
        }
        await assert.rejects(() => c3.getResult(url(), {}), (e) => e.kind === 'invalidResponse' && e.httpStatus === 200 && e.attempts === 2)
    })

    it('Q5 節流: 相鄰兩次請求之起始至少相隔minGapMs; 並行呼叫共用同一節流(以throttle事件與sleeps核對)', async function() {
        let evs = []
        let c = makeClient({ onTrace: (e) => evs.push(e) })

        //預設220毫秒; 依序三次: 第1次不等, 其後各等220
        await c.getResult(url(), {})
        await c.getResult(url(), {})
        await c.getResult(url(), {})
        assert.deepStrictEqual(evs.filter((e) => e.type === 'throttle').map((e) => e.wait), [220, 220])
        assert.deepStrictEqual(fc.sleeps, [220, 220])

        //並行三次(同一請求端): 起始時刻依序為0、220、440之後
        evs.length = 0
        fc.sleeps.length = 0
        let c2 = makeClient({ minGapMs: 300, onTrace: (e) => evs.push(e) })
        await Promise.all([c2.getResult(url(), {}), c2.getResult(url(), {}), c2.getResult(url(), {})])
        assert.deepStrictEqual(evs.filter((e) => e.type === 'throttle').map((e) => e.wait).sort((a, b) => a - b), [300, 600])
        assert.ok(c2.stats.requests === 3, '請求數不符')

        //其後再並行兩次: 事件之wait為各呼叫自呼叫時起之等待量(後一個含等前一個之時間), 不是輪到時才起算
        evs.length = 0
        await Promise.all([c2.getResult(url(), {}), c2.getResult(url(), {})])
        assert.deepStrictEqual(evs.filter((e) => e.type === 'throttle').map((e) => e.wait).sort((a, b) => a - b), [300, 600])

        //minGapMs為0 ⇒ 不節流; 各請求端獨立
        evs.length = 0
        let c3 = makeClient({ minGapMs: 0, onTrace: (e) => evs.push(e) })
        await c3.getResult(url(), {})
        await c3.getResult(url(), {})
        assert.ok(evs.filter((e) => e.type === 'throttle').length === 0, 'minGapMs為0不應節流')

        //節流之間隔以單調時鐘計, 不受牆上時鐘被往回撥之影響
        evs.length = 0
        let c4 = makeClient({ minGapMs: 220, onTrace: (e) => evs.push(e) })
        await c4.getResult(url(), {})
        timers.now = () => 5
        await c4.getResult(url(), {})
        assert.deepStrictEqual(evs.filter((e) => e.type === 'throttle').map((e) => e.wait), [220])
    })

    it('Q6 選項: 給了而無效、讀取拋錯改用預設(不拋), opt非一般物件時各鍵視為未給, 數字字串轉為數值, debug時警告且不含輸入值', async function() {
        let msgs = []
        let evs = []
        let secret = 'sec-ret-xyz'

        //retryTimes、timeRetry無效 ⇒ 預設3次、1000; 警告帶程式常數而不帶值
        let c = makeClient({ minGapMs: 0, retryTimes: secret, timeRetry: Infinity, timeRetryMax: -1, timeRequest: 0, debug: true, funLog: (m) => msgs.push(m), onTrace: (e) => evs.push(e) })
        plan(503, 503, 503, 503)
        await assert.rejects(() => c.getResult(url(), {}), (e) => e.attempts === 4)
        assert.deepStrictEqual(waits(evs).map((x) => x[1]), [1000, 3000, 9000])
        assert.ok(msgs.length === 4 && msgs.every((m) => m.startsWith('[w-dwdata-deribit request] invalid opt.') && !m.includes(secret)), `警告不符 ${JSON.stringify(msgs)}`)
        assert.ok(msgs.some((m) => m.includes('invalid opt.retryTimes: must be an integer between 0 and 4294967295, using default 3')), '警告之內容不符')

        //數字字串(含頭尾空白)轉為數值: retryTimes '1' ⇒ 共2次嘗試; timeRetry ' 5 ' ⇒ 等待5
        let evs2 = []
        let c2 = makeClient({ minGapMs: '0', retryTimes: '1', timeRetry: ' 5 ', onTrace: (e) => evs2.push(e) })
        S.plan = []
        plan(503, 503, 503)
        await assert.rejects(() => c2.getResult(url(), {}), (e) => e.attempts === 2)
        assert.deepStrictEqual(waits(evs2).map((x) => x[1]), [5])

        //'-0'為有效整數, 轉為0(不為-0): 重試等待之事件為0
        let evs3 = []
        let c3 = makeClient({ minGapMs: 0, retryTimes: 1, timeRetry: '-0', onTrace: (e) => evs3.push(e) })
        S.plan = []
        plan(503, 503)
        await assert.rejects(() => c3.getResult(url(), {}), (e) => e.attempts === 2)
        assert.ok(waits(evs3).length === 1 && Object.is(waits(evs3)[0][1], 0), `等待應為0 ${JSON.stringify(waits(evs3))}`)

        //未開debug: 不警告; undefined與null視為未給; opt為null、不可讀之Proxy皆不拋
        msgs.length = 0
        makeClient({ retryTimes: 'x', funLog: (m) => msgs.push(m) })
        assert.ok(msgs.length === 0, '未開debug不應警告')
        assert.ok(makeClient({ retryTimes: undefined, timeRetry: null }) && makeClient(null) && makeClient(), 'undefined、null應視為未給')
        let pr = Proxy.revocable({}, {})
        pr.revoke()
        assert.ok(makeClient(pr.proxy), '不可讀之opt應視為未給')

        //V4(dspec 輸入參數之檢測機制 §4): 請求端只有執行參數(無K3例外之鍵), opt非一般物件(類別實例)時各鍵視為未給而用預設, 不拋; 其debug、funLog、onTrace亦不讀
        msgs.length = 0
        let evs4 = []
        class Cfg {
            constructor() {
                this.retryTimes = 0
                this.debug = true
                this.funLog = (m) => msgs.push(m)
                this.onTrace = (e) => evs4.push(e)
            }
        }
        let c4 = makeClient(new Cfg())
        S.plan = []
        plan(503, 503, 503, 503)
        await assert.rejects(() => c4.getResult(url(), {}), (e) => e.attempts === 4)
        assert.ok(evs4.length === 0 && msgs.length === 0, `類別實例之opt不應被讀 ${evs4.length} ${msgs.length}`)

        //V4鍵層: 讀取拋錯之鍵改用預設(retryTimes預設3 ⇒ 共4次嘗試), debug時警告(reason為unreadable), 不含拋出之內容
        getOptReader.resetWarned()
        let info = []
        let c5 = makeClient({
            minGapMs: 0,
            timeRetry: 5,
            get retryTimes() {
                throw new Error(secret)
            },
            debug: true,
            funLog: (m, o) => info.push([m, o.reason]),
        })
        S.plan = []
        plan(503, 503, 503, 503)
        await assert.rejects(() => c5.getResult(url(), {}), (e) => e.attempts === 4)
        assert.deepStrictEqual(info, [['[w-dwdata-deribit request] invalid opt.retryTimes: must be an integer between 0 and 4294967295, using default 3', 'unreadable']])
    })

    it('Q7 onTrace: 事件凍結、回調拋錯或回傳rejection皆不影響請求、未給或非函數時照常運作', async function() {
        let evs = []
        let c = makeClient({ minGapMs: 0, onTrace: (e) => evs.push(e) })
        await c.getResult(url(), {})
        assert.ok(evs.length === 1 && evs[0].type === 'attempt' && Object.isFrozen(evs[0]), '事件應為凍結之物件')
        assert.throws(() => {
            evs[0].kind = 'x' //ES模組為嚴格模式, 改寫凍結之物件即拋TypeError
        }, TypeError)

        //回調拋錯
        let thrower = () => {
            throw new Error('x')
        }
        let c2 = makeClient({ minGapMs: 0, onTrace: thrower })
        plan(503)
        assert.deepStrictEqual((await c2.getResult(url(), {})).result, { v: 1 })

        //回調回傳rejection: 不產生未處理之rejection
        let un = []
        let h = (err) => un.push(err)
        process.on('unhandledRejection', h)
        let c3 = makeClient({ minGapMs: 0, onTrace: () => Promise.reject(new Error('x')) })
        assert.deepStrictEqual((await c3.getResult(url(), {})).result, { v: 1 })
        await new Promise((resolve) => setImmediate(resolve))
        process.off('unhandledRejection', h)
        assert.ok(un.length === 0, '回調之rejection應被忽略')

        //未給或非函數
        assert.deepStrictEqual((await makeClient({ minGapMs: 0 }).getResult(url(), {})).result, { v: 1 })
        assert.deepStrictEqual((await makeClient({ minGapMs: 0, onTrace: 'x' }).getResult(url(), {})).result, { v: 1 })
    })

    it('Q8 逾時: 單一請求超過timeRequest即中止並分類為timeout(重試); 以伺服器已收到請求為同步點, 於假時鐘觸發逾時, 不以實際延時', async function() {

        //伺服器收到請求後不回應(hang); nSeen為已收到之請求數, waitSeen(n)等到至少收到n個請求
        let closed = []
        let nSeen = 0
        let waiters = []
        let hang = (req, res) => {
            closed.push(new Promise((resolve) => {
                req.on('close', resolve)
            }))
            nSeen++
            for (let w of waiters.splice(0)) {
                w()
            }
        }
        let waitSeen = (n) => new Promise((resolve) => {
            let chk = () => {
                if (nSeen >= n) {
                    resolve()
                }
                else {
                    waiters.push(chk)
                }
            }
            chk()
        })
        S.plan.push(hang, hang)
        let evs = []
        let c = makeClient({ minGapMs: 0, timeRequest: 30, retryTimes: 1, timeRetry: 7, onTrace: (e) => evs.push(e) })
        let done = assert.rejects(c.getResult(url(), {}), (e) => e.kind === 'timeout' && e.httpStatus === null && e.attempts === 2)

        //第1次請求: 已送出且逾時之計時器已登記, 於(虛擬)時鐘觸發逾時
        await waitSeen(1)
        assert.deepStrictEqual(fc.pendingDelays(), [30], '送出之請求應登記一個逾時之計時器(timeRequest毫秒)')
        fc.fireTimeouts()

        //重試之等待後第2次請求
        await waitSeen(2)
        assert.deepStrictEqual(fc.pendingDelays(), [30], '重試之請求應登記一個逾時之計時器(timeRequest毫秒)')
        fc.fireTimeouts()
        await done
        assert.deepStrictEqual(kinds(evs), [[1, 'timeout', null], [2, 'timeout', null]])
        assert.deepStrictEqual(waits(evs), [[1, 7, 'timeout']])
        assert.ok(fc.pendingTimeouts() === 0, '結束後不應殘留逾時之計時器')

        //伺服器端確實觀察到連線被中止(防懸置上限用真實計時器)
        let guard = new Promise((resolve, reject) => {
            setTimeout(() => reject(new Error('server did not observe the abort')), 10000).unref()
        })
        await Promise.race([Promise.all(closed), guard])
        assert.ok(closed.length === 2, '應有2次請求被中止')

        //請求成功時取消逾時之計時器
        let c2 = makeClient({ minGapMs: 0 })
        assert.deepStrictEqual((await c2.getResult(url(), {})).result, { v: 1 })
        assert.ok(fc.pendingTimeouts() === 0, '成功後不應殘留逾時之計時器')
    })

    it('Q9 連線錯誤: 無回應者分類為network(重試)', async function() {
        let s2 = await startServer(() => {})
        let dead = s2.host
        await s2.close()
        let evs = []
        let c = makeClient({ minGapMs: 0, retryTimes: 2, timeRetry: 1, onTrace: (e) => evs.push(e) })
        await assert.rejects(() => c.getResult(`${dead}/api/v2/public/x`, { secretParam: 'sec-ret-123' }), (e) => e.kind === 'network' && e.httpStatus === null && e.attempts === 3 && e.message === 'request failed: kind[network] status[null] attempts[3]' && e.cause === undefined)
        assert.deepStrictEqual(kinds(evs).map((x) => x[1]), ['network', 'network', 'network'])
        assert.deepStrictEqual(waits(evs).map((x) => x[1]), [1, 3])
    })

    it('Q10 opt.proxy已移除: 給了(非undefined、null)或讀取拋錯即拋固定訊息(不帶值)且不送任何請求; undefined、null、未給照常直連', async function() {
        let msg = 'invalid opt.proxy: not supported, use NODE_USE_ENV_PROXY=1 with HTTPS_PROXY'
        let seen = []
        let px = await startServer((req, res) => {
            seen.push(req.url)
            sendJson(res, 200, { jsonrpc: '2.0', result: { via: 'proxy' } })
        })
        try {
            let secret = 'sec-ret-proxy'
            let bads = [
                { protocol: 'http', host: '127.0.0.1', port: px.port, auth: { username: 'u', password: secret } }, //1.0.6之有效格式
                { host: '127.0.0.1', port: px.port },
                `http://u:${secret}@127.0.0.1:${px.port}`, //字串
                {}, //無效物件
                { host: secret },
                [], [secret], false, true, 0, 1, '', NaN, () => {}, Symbol(secret),
            ]
            for (let i = 0; i < bads.length; i++) {
                let o = { minGapMs: 0, hostHistory: srv.host, hostLive: srv.host, proxy: bads[i] }
                assert.throws(() => WDwdataDeribit(o), (e) => e.message === msg && e.cause === undefined, `第${i}種proxy應拒`)
            }
            //讀取拋錯之存取器: 無從得知是否給了代理, 同給了即拋(不靜默直連; dspec 輸入參數之檢測機制 §4 V4鍵層、V11), 訊息不帶拋出之內容
            let unreadable = {
                minGapMs: 0,
                hostHistory: srv.host,
                get proxy() {
                    throw new Error(secret)
                },
            }
            assert.throws(() => WDwdataDeribit(unreadable), (e) => e.message === msg && e.cause === undefined, '讀取拋錯之proxy應拒')
            assert.ok(srv.requests.length === 0 && seen.length === 0, `拒絕時不應送出任何請求 ${srv.requests.length} ${seen.length}`)

            //undefined、null、未給: 照常(直連目標)
            let goods = [{ minGapMs: 0, hostHistory: srv.host, proxy: undefined }, { minGapMs: 0, hostHistory: srv.host, proxy: null }, { minGapMs: 0, hostHistory: srv.host }]
            for (let o of goods) {
                //首筆成交在tStart當日, 不另查最早之成交(本案驗代理之給法, 只送1個請求)
                S.plan.push((req, res) => sendJson(res, 200, { jsonrpc: '2.0', result: { trades: [{ timestamp: 1500, trade_id: 'q10' }], has_more: false } }))
                assert.deepStrictEqual(await WDwdataDeribit(o).downloadTrades('ETH', 'option', 1000, 2000), { trades: [{ timestamp: 1500, trade_id: 'q10' }], pages: 1 })
            }
            assert.ok(srv.requests.length === goods.length && seen.length === 0, '未給proxy應直連')
        }
        finally {
            await px.close()
        }
    })

    it('Q11 預設之時鐘: now為牆上時鐘、mono為單調時鐘、sleep為真實之計時器(還原假時鐘後)', async function() {
        fc.restore()
        assert.ok(Math.abs(timers.now() - Date.now()) < 1000, 'now應為牆上時鐘')
        let m1 = timers.mono()
        let m2 = timers.mono()
        assert.ok(Number.isFinite(m1) && m2 >= m1, 'mono應為單調')
        let t0 = timers.mono()
        await timers.sleep(5)
        assert.ok(timers.mono() - t0 >= 4, 'sleep應真的等待')

        //timeout與cancel: 到期呼叫fn, 取消者不呼叫(以事件為同步點, 不斷言耗時)
        let fired = await new Promise((resolve) => {
            timers.timeout(() => resolve('fired'), 1)
        })
        assert.ok(fired === 'fired', 'timeout到期應呼叫fn')
        let called = 0
        let h = timers.timeout(() => {
            called++
        }, 1)
        timers.cancel(h)
        await timers.sleep(10)
        assert.ok(called === 0, '取消之計時器不應呼叫fn')
    })

    it('Q12 查詢字串與標頭: 逐字同1.0.6(: $ , 與 ! ( ) * ~ 不編碼, 空白為+, 其餘編碼); undefined與null之參數不帶; Accept為application/json', async function() {
        let wdd = WDwdataDeribit({ minGapMs: 0, hostHistory: srv.host, hostLive: srv.host })
        let a = Date.UTC(2024, 2, 1)
        let b = a + 86400000
        //成交回應含起點當日之1筆(回空之首頁會另查最早之成交, 本案只驗各請求之網址)
        let T = () => S.plan.push((req, res) => sendJson(res, 200, { jsonrpc: '2.0', result: { trades: [{ timestamp: a, trade_id: 'q12' }], has_more: false } }))
        let V = () => S.plan.push((req, res) => sendJson(res, 200, { jsonrpc: '2.0', result: { data: [], continuation: null } }))

        //各入口之合法請求: 整個路徑與查詢字串
        T()
        await wdd.downloadTrades('ETH', 'option', a, b)
        V()
        await wdd.downloadVolIndex('BTC', a, b)
        V()
        await wdd.downloadVolIndex('ETH', a, b, { resolution: '1D' })
        assert.deepStrictEqual(srv.requests.map((q) => q.url), [
            '/api/v2/public/get_last_trades_by_currency_and_time?currency=ETH&kind=option&start_timestamp=1709251200000&end_timestamp=1709337599999&count=10000&sorting=asc',
            '/api/v2/public/get_volatility_index_data?currency=BTC&start_timestamp=1709251200000&end_timestamp=1709337600000&resolution=3600',
            '/api/v2/public/get_volatility_index_data?currency=ETH&start_timestamp=1709251200000&end_timestamp=1709337600000&resolution=1D',
        ])
        assert.ok(srv.requests.every((q) => q.method === 'GET' && q.headers.accept === 'application/json'), '方法與Accept標頭不符')

        //特殊字元之幣別與種類(各字元之編碼逐一可見; 單引號見Q18)
        srv.requests.length = 0
        T()
        await wdd.downloadTrades(' !"#$%&()*+,-./:;<=>?@[\\]^_`{|}~中😀', 'a b+c%20d\n', a, b)
        assert.strictEqual(srv.requests[0].url, '/api/v2/public/get_last_trades_by_currency_and_time?currency=+!%22%23$%25%26()*%2B,-.%2F:%3B%3C%3D%3E%3F%40%5B%5C%5D%5E_%60%7B%7C%7D~%E4%B8%AD%F0%9F%98%80&kind=a+b%2Bc%2520d%0A&start_timestamp=1709251200000&end_timestamp=1709337599999&count=10000&sorting=asc')

        //鍵亦編碼; undefined、null不帶, false、0、空字串照帶; 全部不帶或未給時網址不加?
        let c = makeClient({ minGapMs: 0 })
        srv.requests.length = 0
        await c.getResult(url(), { 'k y': ':,$', 'u': undefined, 'n': null, 't': true, 'f': false, 'z': -0, 'e': '' })
        await c.getResult(url(), { u: undefined, n: null })
        await c.getResult(url(), {})
        await c.getResult(url())
        assert.deepStrictEqual(srv.requests.map((q) => q.url), ['/api/v2/public/x?k+y=:,$&t=true&f=false&z=0&e=', '/api/v2/public/x', '/api/v2/public/x', '/api/v2/public/x'])

        //無法編碼之值(孤立之代理碼元): 不送出請求, 分類為network(同1.0.6)
        srv.requests.length = 0
        let c0 = makeClient({ minGapMs: 0, retryTimes: 1 })
        await assert.rejects(() => c0.getResult(url(), { a: 'x\u{d800}y' }), (e) => e.kind === 'network' && e.httpStatus === null && e.attempts === 2)
        assert.ok(srv.requests.length === 0, '無法編碼時不應送出請求')
    })

    it('Q13 轉址與狀態碼: 301/302/303/307/308帶Location皆不跟隨(目標0請求); 401、403、408、304、501依HTTP狀態分類', async function() {
        let other = await startServer((req, res) => sendJson(res, 200, { jsonrpc: '2.0', result: { via: 'redirect' } }))
        try {
            let c = makeClient({ minGapMs: 0, retryTimes: 0 })
            for (let st of [300, 301, 302, 303, 307, 308]) {
                S.plan.push((req, res) => {
                    res.writeHead(st, { Location: `${other.host}/other` })
                    res.end()
                })
                await assert.rejects(() => c.getResult(url(), {}), (e) => e.kind === 'httpError' && e.httpStatus === st && e.attempts === 1, `轉址${st}之分類不符`)
            }
            assert.ok(other.requests.length === 0, '轉址不應被跟隨')

            //本體為result之轉址仍不視為成功
            S.plan.push((req, res) => sendJson(res, 307, { jsonrpc: '2.0', result: { v: 9 } }, { Location: `${other.host}/other` }))
            await assert.rejects(() => c.getResult(url(), {}), (e) => e.kind === 'httpError' && e.httpStatus === 307)
        }
        finally {
            await other.close()
        }

        let c = makeClient({ minGapMs: 0, retryTimes: 0 })
        for (let [st, kind] of [[304, 'httpError'], [401, 'httpError'], [403, 'httpError'], [408, 'httpError'], [501, 'httpError'], [503, 'maintenance']]) {
            srv.requests.length = 0
            S.plan.push((req, res) => {
                res.writeHead(st, st === 401 ? { 'WWW-Authenticate': 'Basic realm="x"' } : {})
                res.end()
            })
            await assert.rejects(() => c.getResult(url(), {}), (e) => e.kind === kind && e.httpStatus === st && e.attempts === 1, `狀態${st}之分類不符`)
            assert.ok(srv.requests.length === 1, `狀態${st}應只送一次請求`)
        }
    })

    it('Q14 回應本體: 本體未收完即斷線(任何狀態)為network且httpStatus為null; BOM與壓縮之JSON照常解析; 非JSON依狀態分類', async function() {
        let truncated = (st) => (req, res) => {
            res.writeHead(st, { 'Content-Type': 'application/json', 'Content-Length': 100 })
            res.write('{"result"', () => res.socket.destroy())
        }
        for (let st of [200, 429, 500]) {
            let evs = []
            let c = makeClient({ minGapMs: 0, retryTimes: 1, onTrace: (e) => evs.push(e) })
            S.plan.push(truncated(st), truncated(st))
            await assert.rejects(() => c.getResult(url(), {}), (e) => e.kind === 'network' && e.httpStatus === null && e.code === null && e.attempts === 2, `本體中斷(${st})之分類不符`)
            assert.deepStrictEqual(kinds(evs), [[1, 'network', null], [2, 'network', null]])
        }

        //BOM、gzip、br
        let c = makeClient({ minGapMs: 0, retryTimes: 0 })
        let body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', result: { s: '中' } }))
        let raw = (buf, hd = {}) => (req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json', ...hd })
            res.end(buf)
        }
        for (let [label, step] of [['bom', raw(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]))], ['gzip', raw(zlib.gzipSync(body), { 'Content-Encoding': 'gzip' })], ['br', raw(zlib.brotliCompressSync(body), { 'Content-Encoding': 'br' })]]) {
            S.plan.push(step)
            assert.deepStrictEqual((await c.getResult(url(), {})).result, { s: '中' }, `${label}之解析不符`)
        }

        //非JSON或空本體: 2xx為invalidResponse, 其餘依狀態
        for (let [st, text, kind] of [[200, '<html></html>', 'invalidResponse'], [200, '', 'invalidResponse'], [201, '{"result":', 'invalidResponse'], [500, '<html></html>', 'httpError'], [400, '<html></html>', 'badRequest'], [429, '', 'rateLimited']]) {
            S.plan.push((req, res) => {
                res.writeHead(st, { 'Content-Type': 'text/html' })
                res.end(text)
            })
            await assert.rejects(() => c.getResult(url(), {}), (e) => e.kind === kind && e.httpStatus === st, `非JSON(${st})之分類不符`)
        }
    })

    it('Q15 逾時涵蓋本體: 回應標頭已到而本體未收完時, 逾時之計時器仍在, 觸發後分類為timeout', async function() {
        let origFetch = globalThis.fetch
        let onHead = null
        let headSeen = new Promise((resolve) => {
            onHead = resolve
        })

        //只觀察: 原樣呼叫內建之fetch, 回應標頭到時通知
        globalThis.fetch = async (...args) => {
            let r = await origFetch(...args)
            onHead()
            return r
        }
        let res0 = null
        try {
            S.plan.push((req, res) => {
                res0 = res
                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 100 })
                res.write('{"result"')
            })
            let c = makeClient({ minGapMs: 0, retryTimes: 0, timeRequest: 30 })
            let done = c.getResult(url(), {}).then(() => 'resolved', (e) => e)

            //防懸置上限用真實計時器
            await Promise.race([headSeen, new Promise((resolve, reject) => {
                setTimeout(() => reject(new Error('response headers not observed')), 10000).unref()
            })])
            await new Promise((resolve) => setImmediate(resolve))
            assert.deepStrictEqual(fc.pendingDelays(), [30], '讀取本體期間逾時之計時器應仍在')
            fc.fireTimeouts()
            let e = await done
            assert.ok(e.kind === 'timeout' && e.httpStatus === null && e.attempts === 1, `分類不符 ${e.message}`)
            assert.ok(fc.pendingTimeouts() === 0, '結束後不應殘留逾時之計時器')
        }
        finally {
            globalThis.fetch = origFetch
            if (res0) {
                res0.destroy()
            }
        }
    })

    it('Q16 Retry-After不讀: 429與503帶Retry-After時, 等待仍為timeRetry*3^(i-1)(同1.0.6)', async function() {
        let evs = []
        let c = makeClient({ minGapMs: 0, onTrace: (e) => evs.push(e) })
        S.plan.push((req, res) => sendJson(res, 429, ERR(10028), { 'Retry-After': '120' }))
        S.plan.push((req, res) => sendJson(res, 503, ERR(13028), { 'Retry-After': '30' }))
        S.plan.push((req, res) => sendJson(res, 429, ERR(10028), { 'Retry-After': 'Wed, 21 Oct 2099 07:28:00 GMT' }))
        assert.deepStrictEqual((await c.getResult(url(), {})).result, { v: 1 })
        assert.deepStrictEqual(waits(evs), [[1, 1000, 'rateLimited'], [2, 3000, 'maintenance'], [3, 9000, 'rateLimited']])
        assert.deepStrictEqual(fc.sleeps, [1000, 3000, 9000])
    })

    it('Q17 fetch內建之閒置逾時(標頭、本體)歸timeout, 連線建立逾時與其他連線層錯誤歸network(以拋出同形錯誤之替身核對; 實際代碼之核對見規則帳本R14)', async function() {
        let origFetch = globalThis.fetch
        let fail = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } })
        let plan17 = [
            () => Promise.reject(fail('UND_ERR_HEADERS_TIMEOUT')),
            () => Promise.resolve({ status: 200, text: () => Promise.reject(fail('UND_ERR_BODY_TIMEOUT')) }),
            () => Promise.reject(fail('UND_ERR_CONNECT_TIMEOUT')),
            () => Promise.reject(fail('ECONNREFUSED')),
            () => Promise.reject(new TypeError('fetch failed')),
        ]
        let evs = []
        try {
            globalThis.fetch = () => plan17.shift()()
            let c = makeClient({ minGapMs: 0, retryTimes: 4, timeRetry: 1, onTrace: (e) => evs.push(e) })
            await assert.rejects(() => c.getResult(url(), {}), (e) => e.attempts === 5 && e.kind === 'network' && e.cause === undefined)
        }
        finally {
            globalThis.fetch = origFetch
        }
        assert.deepStrictEqual(kinds(evs).map((x) => x[1]), ['timeout', 'timeout', 'network', 'network', 'network'])
        assert.ok(plan17.length === 0 && fc.pendingTimeouts() === 0, '各次嘗試皆應呼叫fetch且不殘留計時器')
    })

    it('Q18 查詢字串之單引號: fetch固定編為%27(1.0.6為原字元, 兩者解碼後相同)', async function() {
        await makeClient({ minGapMs: 0 }).getResult(url(), { currency: 'a\'b' })
        assert.strictEqual(srv.requests[0].url, '/api/v2/public/x?currency=a%27b')
        assert.strictEqual(new URL(srv.requests[0].url, srv.host).searchParams.get('currency'), 'a\'b')
    })

    //stall, 會停頓之時鐘(替換假時鐘之mono與sleep): 每次推進至最早到期者之後另停頓late()毫秒, 其間到期者一併喚醒(真實之計時器於事件迴圈停頓後即如此)
    //fetch以替身記錄各次請求實際起始之時刻與編號; 回傳 { now, starts, wait(ms), restore }
    let stall = (late) => {
        let t = 0
        let seq = 0
        let list = []
        let running = false
        let origFetch = globalThis.fetch
        let starts = []
        let mono = limitReads(() => t)
        let pump = () => {
            if (running || list.length === 0) {
                return
            }
            running = true
            setImmediate(() => {
                running = false
                mono.reset()
                list.sort((a, b) => a.at - b.at || a.seq - b.seq)
                t = Math.max(t, list[0].at) + late()
                for (let x of list.filter((v) => v.at <= t)) {
                    x.resolve()
                }
                list = list.filter((v) => v.at > t)
                pump()
            })
        }
        let wait = (ms) => new Promise((resolve) => {
            list.push({ at: t + ms, seq: seq++, resolve })
            pump()
        })
        timers.mono = mono
        timers.sleep = wait
        globalThis.fetch = async (u) => {
            starts.push([Number(new URL(u).searchParams.get('i')), t])
            return { status: 200, text: async () => '{"result":1}' }
        }
        return {
            now: () => t,
            starts,
            wait,
            restore: () => {
                globalThis.fetch = origFetch
            },
        }
    }

    it('Q19 節流: 事件迴圈停頓使多個等待同時到期, 或計時器晚醒時, 任兩次相鄰起始仍至少相隔minGapMs; 依呼叫次序起始; 不足而再等者另送throttle', async function() {

        //3個並行呼叫, 等待期間停頓至1000: 第2個即起始, 第3個須再等220(依各自到期即送者為 [0, 1000, 1000])
        let first = true
        let ck = stall(() => {
            let ms = first ? 780 : 0
            first = false
            return ms
        })
        try {
            let evs = []
            let c = makeClient({ onTrace: (e) => evs.push(e) })
            await Promise.all([0, 1, 2].map((i) => c.getResult(url(), { i })))
            assert.deepStrictEqual(ck.starts, [[0, 0], [1, 1000], [2, 1220]])
            assert.deepStrictEqual(evs.filter((e) => e.type === 'throttle').map((e) => e.wait), [220, 440, 220])
        }
        finally {
            ck.restore()
        }

        //依序呼叫而前一次晚醒30毫秒: 下一次自實際起始(250)算起, 只等1次170, 不是先等到預約之時刻再補等
        let lates = [0, 30, 0, 0]
        ck = stall(() => lates.shift())
        try {
            let evs = []
            let c = makeClient({ onTrace: (e) => evs.push(e) })
            await c.getResult(url(), { i: 0 })
            await ck.wait(100)
            await c.getResult(url(), { i: 1 })
            await ck.wait(50)
            await c.getResult(url(), { i: 2 })
            assert.deepStrictEqual(ck.starts, [[0, 0], [1, 250], [2, 470]])
            assert.deepStrictEqual(evs.filter((e) => e.type === 'throttle').map((e) => e.wait), [120, 170])
        }
        finally {
            ck.restore()
        }

        //隨機停頓(固定種子) × 並行數 × 間隔 × 呼叫時刻
        let seed = 1793
        let rnd = () => {
            seed = (seed * 48271) % 2147483647
            return seed / 2147483647
        }
        for (let gap of [1, 7, 220]) {
            for (let num of [2, 5, 12]) {
                for (let k = 0; k < 15; k++) {
                    ck = stall(() => (rnd() < 0.5 ? 0 : Math.floor(rnd() * gap * 6)))
                    try {
                        let c = makeClient({ minGapMs: gap })
                        let order = []
                        await Promise.all(Array.from({ length: num }, async (_, i) => {
                            if (rnd() < 0.5) {
                                await ck.wait(Math.floor(rnd() * gap * 4))
                            }
                            order.push(i)
                            await c.getResult(url(), { i })
                        }))
                        let label = `間隔${gap} 並行${num} 第${k}組 ${JSON.stringify(ck.starts)}`
                        assert.deepStrictEqual(ck.starts.map((x) => x[0]), order, `應依呼叫次序起始: ${label}`)
                        for (let i = 1; i < num; i++) {
                            assert.ok(ck.starts[i][1] - ck.starts[i - 1][1] >= gap, `相鄰起始之間隔不足: ${label}`)
                        }
                    }
                    finally {
                        ck.restore()
                    }
                }
            }
        }
    })

    it('Q20 節流: 單調時鐘帶小數時, 事件之wait為實際之差, 交計時器者進位為整數毫秒(計時器捨去小數, 不進位即早醒)', async function() {
        let evs = []
        let c = makeClient({ onTrace: (e) => evs.push(e) })
        let t = 0
        let sleeps = []
        timers.mono = limitReads(() => t)
        timers.sleep = async (ms) => {
            sleeps.push(ms)
            t += ms
        }
        await c.getResult(url(), {})
        t = 0.25
        await c.getResult(url(), {})
        assert.deepStrictEqual(sleeps, [220])
        assert.deepStrictEqual(evs.filter((e) => e.type === 'throttle').map((e) => e.wait), [219.75])
    })

    it('Q21 重試等待: 重試逾647次(次方溢位)時仍為有限值: timeRetry為0者一律0, 其餘為timeRetryMax', async function() {
        let origFetch = globalThis.fetch
        try {
            globalThis.fetch = async () => ({ status: 503, text: async () => '{"error":{"code":13028}}' })
            for (let [timeRetry, first, last] of [[0, 0, 0], [2, 2, 60000]]) {
                let evs = []
                let c = makeClient({ minGapMs: 0, timeRetry, retryTimes: 650, onTrace: (e) => evs.push(e) })
                await assert.rejects(() => c.getResult(url(), {}), (e) => e.attempts === 651)
                let ws = waits(evs).map((x) => x[1])
                assert.ok(ws.length === 650 && ws.every((w) => Number.isFinite(w)) && ws[0] === first && ws[647] === last && ws[649] === last, `timeRetry為${timeRetry}之等待 ${ws.slice(-3)}`)
            }
        }
        finally {
            globalThis.fetch = origFetch
        }
    })

    it('Q22 節流: 時鐘被換掉而讀值早於上次起始時(單調時鐘不會發生; 測試中途還原假時鐘時會)不反覆等待, 請求照常送出', async function() {
        let c = makeClient({})
        let t = 5e12
        let n = 0
        timers.mono = limitReads(() => t)
        timers.sleep = async (ms) => { //逾計時器上限之等待約1毫秒即醒
            n++
            if (n > 3) {
                throw new Error('反覆等待')
            }
            t += ms > 2147483647 ? 1 : ms
        }
        await c.getResult(url(), {})
        t = 7
        await c.getResult(url(), {})
        await c.getResult(url(), {})
        assert.strictEqual(srv.requests.length, 3)
    })

    it('Q23 選項: 請求端直接收到之選項亦每鍵只讀一次, 業務鍵依序而debug、funLog最後(有無效之鍵而須警告時亦同)', function() {
        let order = []
        let msgs = []
        let opt = {}
        for (let [k, v] of Object.entries({ funLog: (msg) => msgs.push(msg), debug: true, onTrace: () => {}, timeRequest: 5000, timeRetryMax: 5, timeRetry: 5, retryTimes: 1, minGapMs: -1 })) {
            Object.defineProperty(opt, k, {
                enumerable: true,
                get() {
                    order.push(k)
                    return v
                },
            })
        }
        getOptReader.resetWarned()
        makeClient(opt)
        assert.deepStrictEqual(order, ['minGapMs', 'retryTimes', 'timeRetry', 'timeRetryMax', 'timeRequest', 'onTrace', 'debug', 'funLog'])
        assert.strictEqual(msgs.length, 1)
    })

    //ticks, 等事件迴圈空轉n輪(供「應已結束」之判定, 免等不到時整案逾時)
    let ticks = async (n) => {
        for (let i = 0; i < n; i++) {
            await new Promise((resolve) => {
                setImmediate(resolve)
            })
        }
        return 'pending'
    }

    it('Q24 節流: 某次送出之函數同步拋錯時, 該次照原樣拒絕而其後各次照間隔起始', async function() {
        let first = true
        let ck = stall(() => {
            let ms = first ? 780 : 0
            first = false
            return ms
        })
        try {
            let c = makeClient({})
            let err = new TypeError('mock')
            let n = 0
            Object.defineProperty(c.stats, 'requests', {
                get: () => n,
                set: (v) => {
                    n = v
                    if (v === 2) {
                        throw err
                    }
                },
            })
            let ps = [0, 1, 2, 3].map((i) => c.getResult(url(), { i }).then(() => 'ok', (e) => e))
            let r = await Promise.race([Promise.all(ps), ticks(200)])
            assert.ok(Array.isArray(r), '其後各次應起始')
            assert.ok(r[1] === err && r.filter((x) => x === 'ok').length === 3, '只有該次拒絕, 錯誤照原樣')
            assert.deepStrictEqual(ck.starts, [[0, 0], [2, 1220], [3, 1440]], '自該次送出之時刻(1000)起算間隔')
        }
        finally {
            ck.restore()
        }
    })

    it('Q25 節流: 某次之等待被拒絕時, 該次照原樣拒絕而起始權交給下一個; 其前者尚未起始時, 其後者不得越過', async function() {
        let origFetch = globalThis.fetch
        let t = 0
        let ws = []
        let starts = []
        timers.mono = limitReads(() => t)
        timers.sleep = (ms) => new Promise((resolve, reject) => {
            ws.push({ ms, resolve, reject })
        })
        globalThis.fetch = async (u) => {
            starts.push([Number(new URL(u).searchParams.get('i')), t])
            return { status: 200, text: async () => '{"result":1}' }
        }
        try {
            let c = makeClient({})
            let call = (i) => c.getResult(url(), { i }).then(() => 'ok', (e) => e)
            await call(0)

            //依預約之等待被拒絕, 其後者先醒: 仍待其前者起始, 再照間隔起始
            let ps = [1, 2, 3].map(call)
            assert.deepStrictEqual(ws.map((w) => w.ms), [220, 440, 660])
            let err = new Error('mock')
            ws[1].reject(err)
            t = 660
            ws[2].resolve()
            assert.ok(await Promise.race([ps[1], ticks(20)]) === err, '該次應照原樣拒絕')
            await ticks(20)
            assert.deepStrictEqual(starts, [[0, 0]], '其後者不得越過尚未起始者')
            ws[0].resolve()
            assert.strictEqual(await Promise.race([ps[0], ticks(20)]), 'ok')
            await ticks(20)
            assert.deepStrictEqual([ws.length, ws[3] && ws[3].ms], [4, 220], '下一個應輪到並照間隔等待')

            //重查間隔之等待被拒絕: 亦交給下一個, 間隔自上次實際起始算起
            let last = call(4)
            ws[3].reject(err)
            assert.ok(await Promise.race([ps[2], ticks(20)]) === err, '該次應照原樣拒絕')
            t = 1100
            ws[4].resolve()
            assert.strictEqual(await Promise.race([last, ticks(20)]), 'ok')
            assert.deepStrictEqual(starts, [[0, 0], [1, 660], [4, 1100]])
        }
        finally {
            globalThis.fetch = origFetch
        }
    })
})
