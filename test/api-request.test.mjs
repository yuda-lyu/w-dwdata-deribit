//w-dwdata-deribit: 請求端(Node內建之fetch: 查詢字串、節流、逾時、重試與分類、轉址、本體之讀取、已移除之opt.proxy、觀察回調); 以本機假伺服器(只聽127.0.0.1之系統配發埠)與假時鐘核對, 等待以事件(onTrace)與假時鐘之sleeps核對, 不以實際延時
//逾時之案(Q8、Q15)以事件(伺服器已收到請求、回應標頭已到)為同步點, 再於假時鐘觸發逾時, 只斷言語意(分類為timeout), 不斷言耗時
//環境變數之代理(NODE_USE_ENV_PROXY=1)須另起行程, 以手動工具核對: node test/tools/envProxy.mjs
import assert from 'assert'
import zlib from 'zlib'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import { realTimers } from 'w-dwdata-source/src/WDwdataSource.mjs'
import WDwdataDeribit from '../src/WDwdataDeribit.mjs'
import { makeClient } from '../src/request.mjs'
import runtime from '../src/runtime.mjs'
import { installFakeClock } from './tools/fakeClock.mjs'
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

    //renew, 換上新之假時鐘(節流與停抓之狀態隨之全新)並清空伺服器之腳本與紀錄
    let renew = () => {
        fc.restore()
        fc = installFakeClock()
        S.plan = []
        srv.requests.length = 0
    }

    let plan = (...codes) => {
        for (let c of codes) {
            S.plan.push((req, res) => sendJson(res, c, ERR(13028)))
        }
    }
    let url = () => `${srv.host}/api/v2/public/x`
    let kinds = (evs) => evs.filter((e) => e.type === 'attempt').map((e) => [e.attempt, e.kind, e.httpStatus])
    let waits = (evs) => evs.filter((e) => e.type === 'retry').map((e) => [e.attempt, e.wait, e.kind])

    it('Q1 分類: 各HTTP狀態與回應內容之kind、代碼與是否重試(重試1次, 重試者共2次嘗試); 有result之2xx為成功', async function() {
        for (let v of [{ a: 1 }, 0, false, '']) {
            S.plan.push((req, res) => sendJson(res, 200, { result: v }))
            assert.deepStrictEqual(await makeClient({ minGapMs: 0 }).getResult(url(), {}), { result: v, httpStatus: 200, attempts: 1 }, JSON.stringify(v))
        }

        //各格: [HTTP狀態, 回應本體(undefined為空本體), kind, code, 是否重試]
        let cases = [
            [200, { result: null }, 'invalidResponse', null, true],
            [200, {}, 'invalidResponse', null, true],
            [200, null, 'invalidResponse', null, true],
            [200, ERR(-32000), 'invalidResponse', -32000, true],
            [204, undefined, 'invalidResponse', null, true],
            [299, {}, 'invalidResponse', null, true],
            [429, ERR(-1), 'rateLimited', -1, true],
            [429, undefined, 'rateLimited', null, true],
            [200, ERR(10028), 'rateLimited', 10028, true],
            [200, { ...ERR(10028), result: 1 }, 'rateLimited', 10028, true], //先於result
            [400, ERR(10028), 'rateLimited', 10028, true],
            [503, ERR(10028), 'rateLimited', 10028, true],
            [400, ERR(10029), 'badRequest', 10029, false],
            [400, ERR(10027), 'badRequest', 10027, false],
            [500, ERR('10028'), 'httpError', null, true], //代碼只收數字
            [503, ERR(13028), 'maintenance', 13028, true],
            [503, undefined, 'maintenance', null, true],
            [400, ERR(-32602), 'badRequest', -32602, false],
            [404, ERR(-32601), 'httpError', -32601, false],
            [404, undefined, 'httpError', null, false],
            [401, undefined, 'httpError', null, false],
            [403, ERR(13009), 'httpError', 13009, false],
            [499, undefined, 'httpError', null, false],
            [500, ERR(-32000), 'httpError', -32000, true],
            [500, ERR(1.5), 'httpError', null, true],
            [500, undefined, 'httpError', null, true],
            [500, { result: { v: 1 } }, 'httpError', null, true], //2xx以外者有result亦不為成功
            [502, undefined, 'httpError', null, true],
            [504, undefined, 'httpError', null, true],
        ]
        for (let [st, body, kind, code, retry] of cases) {
            renew()
            let step = (req, res) => (body === undefined ? res.writeHead(st).end() : sendJson(res, st, body))
            S.plan.push(step, step)
            let e = await makeClient({ minGapMs: 0, retryTimes: 1 }).getResult(url(), {}).then(() => null, (err) => err)
            let n = retry ? 2 : 1
            let label = `${st} ${JSON.stringify(body)}`
            assert.deepStrictEqual([e.kind, e.httpStatus, e.code, e.attempts], [kind, st, code, n], label)
            assert.strictEqual(e.message, `request failed: kind[${kind}] status[${st}] attempts[${n}]`)
            assert.deepStrictEqual([srv.requests.length, fc.sleeps], [n, retry ? [1000] : []], label)
        }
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

    it('Q5 節流: 對同一主機相鄰兩次請求之起始至少相隔minGapMs(以throttle事件與sleeps核對); 並行呼叫依呼叫次序起始; 不同請求端共用, 取前後兩者較大之間隔', async function() {
        let evs = []
        let throttles = () => evs.splice(0).filter((e) => e.type === 'throttle').map((e) => e.wait)
        let mk = (o) => makeClient({ ...o, onTrace: (e) => evs.push(e) })

        //預設220毫秒; 依序三次: 第1次不等, 其後各等220
        let c = mk({})
        await c.getResult(url(), {})
        await c.getResult(url(), {})
        await c.getResult(url(), {})
        assert.deepStrictEqual(throttles(), [220, 220])
        assert.deepStrictEqual(fc.sleeps, [220, 220])

        //並行: 依呼叫次序起始, 各等待自輪到時起算(前一次起始之後300)
        renew()
        let c2 = mk({ minGapMs: 300 })
        await Promise.all([0, 1, 2, 3].map((i) => c2.getResult(url(), { i })))
        assert.deepStrictEqual(throttles(), [300, 300, 300])
        assert.deepStrictEqual(srv.requests.map((q) => q.url.slice(-3)), ['i=0', 'i=1', 'i=2', 'i=3'])
        assert.ok(c2.stats.requests === 4, '請求數不符')

        //已過之時間計入; 間隔以單調時鐘計, 牆鐘往回撥不影響
        renew()
        let c3 = mk({})
        await c3.getResult(url(), {})
        fc.set(fc.now() + 120)
        await c3.getResult(url(), {})
        fc.set(5)
        await c3.getResult(url(), {})
        assert.deepStrictEqual(throttles(), [100, 220])

        //minGapMs為0者不節流; 另一請求端對同一主機之間隔較大者, 其前後皆以較大者計; 對他主機(不同埠)不等
        renew()
        let c0 = mk({ minGapMs: 0 })
        await c0.getResult(url(), {})
        await c0.getResult(url(), {})
        assert.deepStrictEqual(throttles(), [])
        await mk({ minGapMs: 50 }).getResult(url(), {})
        await c0.getResult(url(), {})
        await c0.getResult(url(), {})
        assert.deepStrictEqual(throttles(), [50, 50])
        let other = await startServer((req, res) => ok(res))
        try {
            let c4 = mk({ minGapMs: 70 })
            await c4.getResult(url(), {})
            await c4.getResult(`${other.host}/x`, {})
            assert.deepStrictEqual([throttles(), other.requests.length], [[70], 1])
        }
        finally {
            await other.close()
        }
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
        await assert.rejects(() => c.getResult(`${dead}/api/v2/public/x`, { secretParam: 'sec-ret-123' }), (e) => e.kind === 'network' && e.httpStatus === null && e.code === null && e.attempts === 3 && e.message === 'request failed: kind[network] status[null] attempts[3]' && e.cause === undefined)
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

    it('Q11 預設之時鐘為底層之真時鐘(還原假時鐘後): 並行之請求照常完成, 不殘留計時器而使行程不結束', async function() {
        fc.restore()
        assert.ok(runtime.timers === realTimers, '預設應為真時鐘')
        let c = makeClient({ minGapMs: 5 })
        let rs = await Promise.all([1, 2, 3].map((i) => c.getResult(url(), { i })))
        assert.deepStrictEqual(rs.map((r) => r.attempts), [1, 1, 1])
        assert.ok(c.stats.requests === 3 && srv.requests.length === 3, '請求數不符')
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

        //無法編碼之值(孤立之代理碼元): 不送出請求亦不重試, 分類為network
        srv.requests.length = 0
        let c0 = makeClient({ minGapMs: 0, retryTimes: 1 })
        for (let params of [{ a: 'x\u{d800}y' }, { 'x\u{d800}y': 'a' }]) {
            await assert.rejects(() => c0.getResult(url(), params), (e) => e.kind === 'network' && e.httpStatus === null && e.code === null && e.attempts === 0)
        }
        assert.ok(srv.requests.length === 0 && c0.stats.requests === 0 && fc.sleeps.length === 0, '無法編碼時不應送出請求')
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

    it('Q14 回應本體: 本體未收完即斷線者為network且httpStatus為null, 429者仍為rateLimited; BOM與壓縮之JSON照常解析; 非JSON依狀態分類', async function() {
        let truncated = (st) => (req, res) => {
            res.writeHead(st, { 'Content-Type': 'application/json', 'Content-Length': 100 })
            res.write('{"result"', () => res.socket.destroy())
        }
        for (let [st, kind, httpStatus] of [[200, 'network', null], [400, 'network', null], [403, 'network', null], [500, 'network', null], [503, 'network', null], [429, 'rateLimited', 429]]) {
            renew()
            let evs = []
            let c = makeClient({ minGapMs: 0, retryTimes: 1, onTrace: (e) => evs.push(e) })
            S.plan.push(truncated(st), truncated(st))
            await assert.rejects(() => c.getResult(url(), {}), (e) => e.kind === kind && e.httpStatus === httpStatus && e.code === null && e.attempts === 2, `本體中斷(${st})之分類不符`)
            assert.deepStrictEqual(kinds(evs), [[1, kind, httpStatus], [2, kind, httpStatus]])
            assert.deepStrictEqual(waits(evs), [[1, 1000, kind]])
        }

        //BOM、gzip、br
        renew()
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
        fc.restore()
        let realFetch = globalThis.fetch
        fc = installFakeClock()
        assert.ok(origFetch !== realFetch, '假時鐘應包一層fetch')
        fc.mockFetch(async (...args) => {
            let r = await realFetch(...args)
            onHead()
            return r
        })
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
            if (res0) {
                res0.destroy()
            }
        }
    })

    it('Q16 Retry-After: 429與503附之(秒數或HTTP日期)且不超過timeRetryMax者改等其值; 無或無法解析者依timeRetry*3^(i-1); 超過者不再重試, 429並停抓而503不停抓; 錯誤代碼10028者於HTTP 2xx不讀, 於其他狀態同429', async function() {
        let t0 = fc.now()
        let evs = []
        let c = makeClient({ minGapMs: 0, retryTimes: 9, onTrace: (e) => evs.push(e) })
        let step = (st, v) => S.plan.push((req, res) => sendJson(res, st, ERR(13028), v === null ? {} : { 'Retry-After': v }))
        step(429, '7')
        step(503, '60') //恰為上限
        step(429, new Date(t0 + 7000 + 60000 + 5000).toUTCString()) //此時之牆鐘為t0 + 67000
        step(429, null)
        step(503, 'soon')
        step(500, '2') //其餘狀態不看
        assert.deepStrictEqual((await c.getResult(url(), {})).attempts, 7)
        assert.deepStrictEqual(waits(evs), [[1, 7000, 'rateLimited'], [2, 60000, 'maintenance'], [3, 5000, 'rateLimited'], [4, 27000, 'rateLimited'], [5, 60000, 'maintenance'], [6, 60000, 'httpError']])
        assert.deepStrictEqual(fc.sleeps, [7000, 60000, 5000, 27000, 60000, 60000])

        //錯誤代碼10028(流量限制): HTTP 2xx者不讀標頭而依退避, 其他狀態同429
        renew()
        for (let st of [200, 299, 400, 500]) {
            S.plan.push((req, res) => sendJson(res, st, ERR(10028), { 'Retry-After': '7' }))
        }
        let ev2 = []
        await makeClient({ minGapMs: 0, retryTimes: 4, onTrace: (e) => ev2.push(e) }).getResult(url(), {})
        assert.deepStrictEqual(waits(ev2), [[1, 1000, 'rateLimited'], [2, 3000, 'rateLimited'], [3, 7000, 'rateLimited'], [4, 7000, 'rateLimited']])

        //超過上限: 只送1次; 503者其後之呼叫照送
        renew()
        step(503, '61')
        let c1 = makeClient({ minGapMs: 0 })
        await assert.rejects(() => c1.getResult(url(), {}), { kind: 'maintenance', httpStatus: 503, attempts: 1 })
        assert.strictEqual((await c1.getResult(url(), {})).attempts, 1)
        assert.deepStrictEqual([srv.requests.length, fc.sleeps], [2, []])

        //429者停抓: 其後之呼叫不送
        step(429, '61')
        await assert.rejects(() => c1.getResult(url(), {}), { kind: 'rateLimited', httpStatus: 429, attempts: 1 })
        await assert.rejects(() => c1.getResult(url(), {}), { kind: 'rateLimited', httpStatus: null, code: null, attempts: 0 })
        assert.deepStrictEqual([srv.requests.length, c1.stats.requests, fc.sleeps], [3, 3, []])
    })

    it('Q17 逾時類之連線層錯誤(等標頭、等本體、建立連線之逾時)歸timeout, 其他連線層錯誤歸network(以拋出同形錯誤之替身核對; 實際代碼之核對見規則帳本R14)', async function() {
        let fail = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } })
        let broken = (err) => new Response(new ReadableStream({
            start(ctl) {
                ctl.error(err)
            },
        }), { status: 200 })
        let plan17 = [
            () => Promise.reject(fail('UND_ERR_HEADERS_TIMEOUT')),
            () => Promise.resolve(broken(fail('UND_ERR_BODY_TIMEOUT'))),
            () => Promise.reject(fail('UND_ERR_CONNECT_TIMEOUT')),
            () => Promise.reject(fail('ECONNREFUSED')),
            () => Promise.reject(new TypeError('fetch failed')),
        ]
        let evs = []
        fc.mockFetch(() => plan17.shift()())
        let c = makeClient({ minGapMs: 0, retryTimes: 4, timeRetry: 1, onTrace: (e) => evs.push(e) })
        await assert.rejects(() => c.getResult(url(), {}), (e) => e.attempts === 5 && e.kind === 'network' && e.code === null && e.cause === undefined)
        assert.deepStrictEqual(kinds(evs), [[1, 'timeout', null], [2, 'timeout', null], [3, 'timeout', null], [4, 'network', null], [5, 'network', null]])
        assert.ok(plan17.length === 0 && fc.pendingTimeouts() === 0, '各次嘗試皆應呼叫fetch且不殘留計時器')
    })

    it('Q18 查詢字串之單引號: fetch固定編為%27(1.0.6為原字元, 兩者解碼後相同)', async function() {
        await makeClient({ minGapMs: 0 }).getResult(url(), { currency: 'a\'b' })
        assert.strictEqual(srv.requests[0].url, '/api/v2/public/x?currency=a%27b')
        assert.strictEqual(new URL(srv.requests[0].url, srv.host).searchParams.get('currency'), 'a\'b')
    })

    it('Q21 重試等待: 重試逾647次(次方溢位)時仍為有限值: timeRetry為0者一律0, 其餘為timeRetryMax', async function() {
        fc.mockFetch(async () => new Response('{"error":{"code":13028}}', { status: 503 }))
        for (let [timeRetry, first, last] of [[0, 0, 0], [2, 2, 60000]]) {
            let evs = []
            let c = makeClient({ minGapMs: 0, timeRetry, retryTimes: 650, onTrace: (e) => evs.push(e) })
            await assert.rejects(() => c.getResult(url(), {}), (e) => e.attempts === 651)
            let ws = waits(evs).map((x) => x[1])
            assert.ok(ws.length === 650 && ws.every((w) => Number.isFinite(w)) && ws[0] === first && ws[647] === last && ws[649] === last, `timeRetry為${timeRetry}之等待 ${ws.slice(-3)}`)
        }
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

    it('Q26 停抓: 429或10028用盡重試後10分鐘內, 對該主機之他次呼叫(含他請求端)不送出而為rateLimited; 剩餘不超過timeRetryMax者等待後送出; 他主機照送', async function() {
        let other = await startServer((req, res) => ok(res))
        try {
            for (let st of [429, 400]) {
                renew()
                let evs = []
                let c = makeClient({ minGapMs: 0, retryTimes: 1, onTrace: (e) => evs.push(e) })
                S.plan.push((req, res) => sendJson(res, st, ERR(10028)), (req, res) => sendJson(res, st, ERR(10028)))
                await assert.rejects(() => c.getResult(url(), {}), { kind: 'rateLimited', httpStatus: st, code: 10028, attempts: 2 })
                assert.deepStrictEqual(evs.map((e) => e.type), ['attempt', 'retry', 'attempt']) //底層之停抓事件不外送

                //未送出者: 無嘗試之事件, 不計入請求數
                evs.length = 0
                let c2 = makeClient({ minGapMs: 0, onTrace: (e) => evs.push(e) })
                let msg = 'request failed: kind[rateLimited] status[null] attempts[0]'
                await assert.rejects(() => c2.getResult(url(), {}), { message: msg, kind: 'rateLimited', httpStatus: null, code: null, attempts: 0 })
                assert.deepStrictEqual([srv.requests.length, c2.stats.requests, evs], [2, 0, []])
                assert.strictEqual((await c2.getResult(`${other.host}/x`, {})).attempts, 1)

                //剩餘60001毫秒者不送, 60000者等待(以throttle通知)
                evs.length = 0
                fc.set(fc.now() + 600000 - 60001)
                await assert.rejects(() => c2.getResult(url(), {}), { message: msg })
                fc.set(fc.now() + 1)
                assert.strictEqual((await c2.getResult(url(), {})).attempts, 1)
                assert.deepStrictEqual(evs.map((e) => [e.type, e.wait]), [['throttle', 60000], ['attempt', undefined]])
                assert.strictEqual((await c.getResult(url(), {})).attempts, 1)
            }

            //已送出而待重試者, 其間他次呼叫使該主機停抓: 不再送出; 狀態與代碼為null(不帶前一次嘗試之500與-32602), attempts只計已送出者
            renew()
            let hold = null
            let arrived = new Promise((resolve) => {
                S.plan.push((req, res) => {
                    hold = res
                    resolve()
                }, (req, res) => sendJson(res, 429, ERR(10028)))
            })
            let p = assert.rejects(makeClient({ minGapMs: 0 }).getResult(url(), {}), { message: 'request failed: kind[rateLimited] status[null] attempts[1]', kind: 'rateLimited', httpStatus: null, code: null, attempts: 1 })
            await arrived
            await assert.rejects(makeClient({ minGapMs: 0, retryTimes: 0 }).getResult(url(), {}), { kind: 'rateLimited', httpStatus: 429, attempts: 1 })
            sendJson(hold, 500, ERR(-32602))
            await p
            assert.strictEqual(srv.requests.length, 2)
        }
        finally {
            await other.close()
        }
    })

    it('Q27 回應本體超過64 MiB者中止而為tooLarge, 不重試', async function() {
        for (let [n, kind] of [[67108865, 'tooLarge'], [67108864, 'network']]) { //恰為上限者照收(此處只送出一部分即斷線)
            renew()
            S.plan.push((req, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': n })
                res.write('{"result"', () => res.socket.destroy())
            })
            let httpStatus = kind === 'tooLarge' ? 200 : null
            await assert.rejects(() => makeClient({ minGapMs: 0, retryTimes: 0 }).getResult(url(), {}), { kind, httpStatus, code: null, attempts: 1 }, String(n))
        }
        renew()
        S.plan.push((req, res) => {
            res.writeHead(200, { 'Content-Length': 67108865 })
            res.write('x')
        })
        await assert.rejects(() => makeClient({ minGapMs: 0 }).getResult(url(), {}), { kind: 'tooLarge', attempts: 1 })
        assert.strictEqual(srv.requests.length, 1)
    })

    it('Q28 執行參數之極值: 極大值、Infinity、NaN、非數字之字串、負數皆不拋錯而照常請求; 超過底層範圍者以其上限計', async function() {
        for (let k of ['minGapMs', 'retryTimes', 'timeRetry', 'timeRetryMax', 'timeRequest']) {
            for (let v of [Number.MAX_SAFE_INTEGER, Number.MAX_VALUE, 4294967296, 4294967295, 2147483648, 2147483647, 300001, 300000, 1, 0, -0, -1, 1.5, Infinity, -Infinity, NaN, 'x', '', ' ', '4294967295', '9007199254740993', true, null, [], {}, () => {}]) {
                renew()
                let r = await makeClient({ [k]: v }).getResult(url(), {})
                assert.deepStrictEqual([r.attempts, srv.requests.length], [1, 1], `${k} ${String(v)}`)
            }
        }

        //timeRequest: 各值實際登記之逾時毫秒數
        let hung = []
        for (let [v, ms] of [[1, 1], ['299999', 299999], [300000, 300000], [300001, 300000], [2147483647, 300000], [2147483648, 60000], [0, 60000]]) {
            renew()
            let seen = new Promise((resolve) => {
                S.plan.push((req, res) => {
                    hung.push(res)
                    resolve()
                })
            })
            let done = assert.rejects(makeClient({ retryTimes: 0, timeRequest: v }).getResult(url(), {}), { kind: 'timeout' })
            await seen
            assert.deepStrictEqual(fc.pendingDelays(), [ms], String(v))
            fc.fireTimeouts()
            await done
        }

        //同一主機並行1000個(以不回應之替身代替連線; 各請求於逾時才結束, 故皆同時在途)
        renew()
        let n = 0
        let allSent = new Promise((resolve) => {
            fc.mockFetch((u, { signal }) => new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason))
                n++
                if (n === 1000) {
                    resolve()
                }
            }))
        })
        let c = makeClient({ minGapMs: 0, retryTimes: 0 })
        let ps = Array.from({ length: 1000 }, () => assert.rejects(c.getResult(url(), {}), { kind: 'timeout' }))
        await allSent
        fc.fireTimeouts()
        await Promise.all(ps)
    })
})
