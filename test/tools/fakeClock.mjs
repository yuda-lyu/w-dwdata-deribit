//假時鐘(測試輔助): 以全新之時鐘物件取代src/runtime.mjs之timers; 節流與停抓之狀態依時鐘物件分開, 故每次installFakeClock即為全新之狀態(前一案之停抓不影響後一案)
//等待(節流、停抓、重試)不真的等待, 而是登記一個虛擬之到期時刻, 由事件迴圈之空檔(setImmediate)依到期先後逐一推進虛擬時鐘並喚醒, 故並行之多個等待各依其到期時刻先後結束, 並記錄各次等待之毫秒數(sleeps)
//請求逾時之計時器不自動到期, 只在測試呼叫fireTimeouts()時依到期先後觸發: 逾時以事件(伺服器已收到請求)為同步點再觸發, 不以實際延時
//兩者皆經timers.timeout登記(底層不用sleep), 以「登記後同步呼叫fetch」者為請求之逾時: 故本檔包一層globalThis.fetch, 測試須替換fetch者一律用mockFetch, 不得自行指定globalThis.fetch
import { realTimers } from 'w-dwdata-source/src/WDwdataSource.mjs'
import runtime from '../../src/runtime.mjs'


/**
 * 安裝假時鐘
 *
 * @param {Number} [t0=Date.UTC(2024, 0, 1)] - 虛擬時鐘之起點(毫秒)
 * @returns {Object} { sleeps(各次等待之毫秒數，依登記之次序), now(), set(ms), fireTimeouts(), pendingTimeouts(), pendingDelays(), mockFetch(f), restore() }；set之時刻晚於現在者單調時鐘一併前進(時間經過)，早於現在者只撥牆鐘
 */
let installFakeClock = (t0 = Date.UTC(2024, 0, 1)) => {
    let origFetch = globalThis.fetch
    let inner = origFetch
    let t = t0 //牆鐘
    let m = 0 //單調時鐘
    let seq = 0
    let sleeps = []
    let waits = [] //等待中者
    let tos = [] //請求之逾時
    let scheduled = false
    let byDue = (a, b) => a.at - b.at || a.seq - b.seq
    let advance = (ms) => {
        t += ms
        m += ms
    }
    let pump = () => {
        if (scheduled || waits.length === 0) {
            return
        }
        scheduled = true
        setImmediate(() => {
            scheduled = false
            waits.sort(byDue)
            let h = waits.shift()
            if (h !== undefined) { //其間已取消者
                advance(Math.max(0, h.at - m))
                h.fn()
            }
            pump()
        })
    }
    runtime.timers = {
        now: () => t,
        mono: () => m,
        sleep: () => {
            throw new Error('本套件與底層之等待皆經timers.timeout')
        },
        timeout: (fn, ms) => {
            let h = { at: m + ms, seq: seq++, fn, ms }
            waits.push(h)
            sleeps.push(ms)
            pump()
            return h
        },
        cancel: (h) => {
            waits = waits.filter((x) => x !== h)
            tos = tos.filter((x) => x !== h)
        },
    }
    globalThis.fetch = (...args) => {
        let h = waits[waits.length - 1]
        if (h === undefined || h.seq !== seq - 1) {
            throw new Error('fetch之前應剛登記逾時之計時器')
        }
        waits.pop()
        sleeps.pop()
        tos.push(h)
        return inner(...args)
    }
    return {
        sleeps,
        now: () => t,
        set: (ms) => {
            if (ms > t) {
                advance(ms - t)
            }
            t = ms
        },
        fireTimeouts: () => {
            let list = tos.sort(byDue)
            tos = []
            for (let h of list) {
                advance(Math.max(0, h.at - m))
                h.fn()
            }
            return list.length
        },
        pendingTimeouts: () => tos.length,
        pendingDelays: () => tos.map((h) => h.ms),
        mockFetch: (f) => {
            inner = f
        },
        restore: () => {
            globalThis.fetch = origFetch
            runtime.timers = realTimers
        },
    }
}


export { installFakeClock }
