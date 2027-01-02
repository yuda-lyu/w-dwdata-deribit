import getOptReader from 'wsemi/src/getOptReader.mjs'
import { readHost, rejectProxy, needPath, needRange } from './opts.mjs'
import { REQUEST_KEYS, makeClient } from './request.mjs'
import { parseInstrument, downloadTrades, getTradesStart, saveTrades, readTrades } from './trades.mjs'
import { readCfg, aggregateTrades, aggregateWith, summarizeCells } from './aggregate.mjs'
import { downloadVolIndex, saveVolIndex } from './volIndex.mjs'


/**
 * 建立Deribit公開行情之下載器(不需金鑰，只送公開之查詢參數)：選擇權逐筆成交之每日檔、彙整為格與每日基本量、隱含波動指數。
 * 對同一主機相鄰兩次請求之起始至少相隔opt.minGapMs：同一行程之同一執行緒內之全部呼叫共用此節流(不分下載器，前後兩者取較大之間隔)，故可同時對不同日期範圍呼叫saveTrades。
 * 429(或錯誤代碼10028)用盡重試、或其Retry-After超過opt.timeRetryMax時，於Retry-After所示之時間(無則10分鐘，至多24小時)內停抓該主機：其間同一行程之全部呼叫皆不送出而以kind為'rateLimited'拒絕(剩餘時間不超過opt.timeRetryMax者等待後送出)。
 *
 * 選項檢測：opt須為一般物件(原型為Object.prototype或null)，只讀其自有屬性，每鍵只讀一次；opt為undefined、null視為未給，非一般物件(陣列、函數、類別實例、Map、已撤銷之Proxy等)即拋'invalid opt: must be a readable object'(因含決定下載來源之選項)。
 * 決定下載來源者(hostHistory、hostLive)給了而無效或讀取拋錯即拋(訊息為'invalid opt.<名稱>: must be <種類>'，不帶輸入值)，不改用預設；
 * opt.proxy已移除：給了(非undefined、null)或讀取拋錯即拋'invalid opt.proxy: not supported, use NODE_USE_ENV_PROXY=1 with HTTPS_PROXY'(先於任何連網)。
 * 以Node內建之fetch送出請求；經代理時須設環境變數NODE_USE_ENV_PROXY=1(或啟動參數--use-env-proxy，Node 24)並設HTTPS_PROXY，否則直連。
 * 其餘為執行參數(minGapMs、retryTimes、timeRetry、timeRetryMax、timeRequest)，undefined與null視為未給(用預設)，給了而無效或讀取拋錯改用預設，不拋錯，opt.debug為true時另輸出警告(不含輸入值)，整數類接受數字字串並轉為數值。
 *
 * @function WDwdataDeribit
 * @param {Object} [opt={}] - 設定參數
 * @param {String} [opt.hostHistory='https://history.deribit.com'] - 歷史成交之主機(含最近2小時；交易所只供應最近約2年，見getTradesStart)，須為http(s)網址且不帶帳密、查詢與片段
 * @param {String} [opt.hostLive='https://www.deribit.com'] - 波動指數之主機(歷史主機無此端點)，限制同hostHistory
 * @param {Integer} [opt.minGapMs=220] - 對同一主機相鄰兩次請求之起始最小間隔毫秒數(非負整數，上限2147483647)
 * @param {Integer} [opt.retryTimes=3] - 請求失敗後之重試次數(0~4294967295之整數，超過2147483647者以其計)，0代表不重試
 * @param {Integer} [opt.timeRetry=1000] - 第i次重試前等待timeRetry*3^(i-1)毫秒(預設1、3、9秒；非負整數，上限2147483647)，每次等待不超過timeRetryMax；429或503附Retry-After者改等其值
 * @param {Integer} [opt.timeRetryMax=60000] - 每次等待之上限毫秒數(非負整數，上限2147483647)；429或503之Retry-After超過此值時不再重試
 * @param {Integer} [opt.timeRequest=60000] - 單一請求之逾時毫秒數(正整數，上限2147483647，超過300000者以其計；自送出至收完回應)
 * @param {Function} [opt.onTrace] - 觀察回調(同步、凍結之事件、拋錯與回傳之rejection皆忽略)，事件：{ type: 'throttle', wait }(節流或停抓而等待)、{ type: 'attempt', attempt, kind, httpStatus }(每次請求後)、{ type: 'retry', attempt, wait, kind }(重試前之等待)、{ type: 'day', day, state, n, kind }(saveTrades處理完一日，state為'skipped'、'saved'、'failed'、'notRequested')、{ type: 'halt', day, reason }(saveTrades停止本次執行之後續請求)
 * @param {Boolean} [opt.debug=false] - 是否於非預期之選項改用預設時輸出警告(每個行程對每個函數與鍵警告一次)；downloadTrades、saveTrades於呼叫時未給者沿用此值
 * @param {Function} [opt.funLog] - 警告之輸出函數，未給則為console.warn；downloadTrades、saveTrades於呼叫時未給者沿用此值
 * @returns {Object} 回傳物件 { downloadTrades, getTradesStart, saveTrades, readTrades, summarizeRange, aggregateTrades, summarizeCells, parseInstrument, downloadVolIndex, saveVolIndex, stats }，stats為 { requests }(本下載器累計送出之請求數)
 * @example
 *
 * import WDwdataDeribit from 'w-dwdata-deribit'
 *
 * async function test() {
 *
 *     //wdd
 *     let wdd = WDwdataDeribit()
 *
 *     //下載ETH選擇權之逐筆成交至每日檔(UTC日, 已有檔之日不重抓); 歷史主機只供應最近約2年, 故取近期之日
 *     let day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10) //現在之前第n日(UTC)
 *     let r = await wdd.saveTrades('ETH', 'option', './data/ETH/option', day(3), { dayEnd: day(2) })
 *     console.log(r.saved.map((v) => [v.day, v.n]))
 *
 *     //以使用端之日界(此例為台北時間之一日 = [前一UTC日16:00Z, 當日16:00Z))取用: 讀檔 → 格 → 基本量
 *     let tStart = Date.parse(`${day(3)}T16:00:00Z`)
 *     let s = wdd.summarizeRange('./data/ETH/option', tStart, tStart + 86400000)
 *     console.log(s.complete, s.n, s.summary.pcr)
 *
 * }
 * test()
 * // => [ [ <現在之前第3日>, <筆數> ], [ <現在之前第2日>, <筆數> ] ]
 * // => true <入格之筆數> <賣權口數比>
 *
 */
let WDwdataDeribit = (opt = {}) => {
    let keys = [...REQUEST_KEYS, 'debug', 'funLog'] //交請求端者
    let rd = getOptReader('w-dwdata-deribit', opt, { keys: ['hostHistory', 'hostLive', 'proxy', ...keys] })
    let hostHistory = readHost(rd, 'hostHistory', 'https://history.deribit.com')
    let hostLive = readHost(rd, 'hostLive', 'https://www.deribit.com')
    rejectProxy(rd)
    let client = makeClient(rd.pick(keys))

    /**
     * 以使用端之日界取用：[tStart, tEnd)內之成交(自每日檔) → 格 → 基本量；範圍內有尚未下載之UTC日者complete為false。口徑選項先於讀檔檢查。
     *
     * @function summarizeRange
     * @param {String} fdTrades - 每日檔之資料夾
     * @param {Integer} tStart - 起(含)毫秒時間戳
     * @param {Integer} tEnd - 迄(不含)毫秒時間戳，須大於起
     * @param {Object} [optAgg={}] - 彙整之口徑選項，見aggregateTrades
     * @returns {Object} 回傳物件 { complete, missingDays, n, skipped, cells, summary }，n、skipped、cells見aggregateTrades，summary見summarizeCells
     */
    let summarizeRange = (fdTrades, tStart, tEnd, optAgg = {}) => {
        needPath('fdTrades', fdTrades)
        needRange('tStart', tStart, 'tEnd', tEnd)
        let cfg = readCfg(optAgg)
        let r = readTrades(fdTrades, tStart, tEnd)
        let g = aggregateWith(r.trades, cfg)
        return { complete: r.missingDays.length === 0, missingDays: r.missingDays, n: g.n, skipped: g.skipped, cells: g.cells, summary: summarizeCells(g.cells) }
    }

    return {
        downloadTrades: (currency, kind, tStart, tEnd, opt) => downloadTrades(client, hostHistory, currency, kind, tStart, tEnd, opt),
        getTradesStart: (currency, kind) => getTradesStart(client, hostHistory, currency, kind),
        saveTrades: (currency, kind, fdTrades, dayStart, opt) => saveTrades(client, hostHistory, currency, kind, fdTrades, dayStart, opt),
        readTrades,
        summarizeRange,
        aggregateTrades,
        summarizeCells,
        parseInstrument,
        downloadVolIndex: (currency, tStart, tEnd, opt) => downloadVolIndex(client, hostLive, currency, tStart, tEnd, opt),
        saveVolIndex: (currency, fp, tStart, tEnd, opt) => saveVolIndex(client, hostLive, currency, fp, tStart, tEnd, opt),
        stats: client.stats,
    }
}


export default WDwdataDeribit
