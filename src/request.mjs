import getOptReader from 'wsemi/src/getOptReader.mjs'
import getTrace from 'wsemi/src/getTrace.mjs'
import { createRequester } from 'w-dwdata-source/src/WDwdataSource.mjs'
import runtime from './runtime.mjs'


//request, 請求端: 傳輸、逾時、重試與等待、Retry-After、節流、停抓與本體上限皆由w-dwdata-source之createRequester處理; 本檔只提供選項、查詢字串、回應之分類與結果、事件之對映


//REQUEST_KEYS, 請求端之選項(執行參數), 依讀取次序; 供makeClient與轉交本端選項之WDwdataDeribit共用
const REQUEST_KEYS = ['minGapMs', 'retryTimes', 'timeRetry', 'timeRetryMax', 'timeRequest', 'onTrace']


//底層所收之上限(超出者底層會拋錯): 選項所收之範圍較大, 超過者夾至此值
const RETRY_TIMES_MAX = 2147483647
const TIME_REQUEST_MAX = 300000


//INFLIGHT, 同一主機在途之請求數上限(底層所收之最大值): 本套件只限起始之間隔, 不限並行
const INFLIGHT = 1000


//KINDS, 底層之分類名 → 本套件之分類名(未列者同名):
//'notFound'於此只代表503(底層無維護之分類; 404由classifyStatus歸httpError, 不與之衝突);
//2xx而無result者以'unknownFormat'表示, 不用底層之'invalidResponse'(後者用盡重試即停抓同一主機);
//'blocked'只來自本體中斷之403, 同其他狀態之本體中斷; 'notRequested'為停抓期間而未送出者; 'invalidRequest'為網址無法組成(查詢之值無法編碼)而未送出者
const KINDS = new Map([['notFound', 'maintenance'], ['unknownFormat', 'invalidResponse'], ['blocked', 'network'], ['notRequested', 'rateLimited'], ['invalidRequest', 'network']])
let kindOf = (k) => KINDS.get(k) || k


//statusOf, 某次嘗試之HTTP狀態; 分類為network者一律為null(含本體中斷之403)
let statusOf = (kind, httpStatus) => (kind === 'network' ? null : httpStatus)


//EVENTS, 底層之事件 → 本套件之事件名與欄位(未列者不送出; 其'halt'與saveTrades所送者同名而意義不同)
const EVENTS = {
    wait: (e) => ['throttle', { wait: e.ms }],
    result: (e) => ['attempt', { attempt: e.n, kind: kindOf(e.kind), httpStatus: statusOf(kindOf(e.kind), e.httpStatus) }],
    retry: (e) => ['retry', { attempt: e.n, wait: e.ms, kind: kindOf(e.kind) }],
}


//encodeQuery, 查詢字串之鍵與值之編碼, 與1.0.6(axios)逐字相同: encodeURIComponent後':'、'$'、','還原為原字元, 空白為'+'
//不用URLSearchParams(另會編碼 ! $ ' ( ) , : ~); 唯一之送出差異為單引號: fetch解析網址時固定將查詢字串內之'編為%27
let encodeQuery = (v) => encodeURIComponent(v).replace(/%3A/g, ':').replace(/%24/g, '$').replace(/%2C/g, ',').replace(/%20/g, '+')


//withQuery, 網址(不帶查詢)加上查詢字串; 值為undefined、null者不帶; 無法編碼(孤立之代理碼元)者為null, 底層據以不送出
let withQuery = (url, params) => {
    try {
        let qs = Object.entries(params || {})
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([k, v]) => `${encodeQuery(k)}=${encodeQuery(v)}`)
            .join('&')
        return qs === '' ? url : `${url}?${qs}`
    }
    catch (err) {
        return null
    }
}


//parseBody, 回應本體(位元組)之JSON: 以UTF-8解碼並去BOM, 不看Content-Type; 無法解析者為null
let parseBody = (body) => {
    try {
        return JSON.parse(new TextDecoder().decode(body))
    }
    catch (err) {
        return null
    }
}


//classifyResponse, 依HTTP狀態與回應本體之分類(本體收完者); 回傳底層之分類, code為回應內錯誤物件之數字代碼(底層只收字串, 於回傳前轉回數字)
let classifyResponse = (status, body) => {
    let j = parseBody(body)
    let code = j && j.error && Number.isSafeInteger(j.error.code) ? String(j.error.code) : null
    if (status === 429 || code === '10028') {
        return { kind: 'rateLimited', code, retry: true }
    }
    if (status >= 200 && status < 300) {
        if (j && j.result !== undefined && j.result !== null) {
            return { kind: 'ok', result: j.result }
        }
        return { kind: 'unknownFormat', code, retry: true }
    }
    if (status === 503) {
        return { kind: 'notFound', code, retry: true }
    }
    if (status === 400) {
        return { kind: 'badRequest', code }
    }
    return { kind: 'httpError', code, retry: status >= 500 }
}


//classifyStatus, classify: 底層之兩個分類接縫(2xx以外、2xx), 同一規則
let classifyStatus = (status, headers, body) => (status >= 200 && status < 300 ? null : classifyResponse(status, body))
let classify = (body, response) => classifyResponse(response.status, body)


//requestError, 請求失敗之錯誤物件(單一組成處: 請求端之失敗, 與下載端判定回應格式不符者共用); 訊息不帶網址與參數
let requestError = ({ kind, httpStatus, code, attempts }) => {
    return Object.assign(new Error(`request failed: kind[${kind}] status[${httpStatus}] attempts[${attempts}]`), { kind, httpStatus, code, attempts })
}


//invalidResponse, 回應之格式不符之錯誤; r為getResult之回傳, 帶該次回應實際之HTTP狀態與嘗試次數
let invalidResponse = (r) => requestError({ kind: 'invalidResponse', httpStatus: r.httpStatus, code: null, attempts: r.attempts })


/**
 * 建立請求端(內部使用)：以Node內建之fetch送GET(帶Accept: application/json，不跟隨轉址；是否經代理依Node之設定，須設環境變數NODE_USE_ENV_PROXY=1或啟動參數--use-env-proxy才讀HTTPS_PROXY等)。
 * 對同一主機相鄰兩次請求之起始至少相隔minGapMs(同一行程之同一執行緒內共用此節流，不分請求端，前後兩者取較大之間隔；依呼叫次序起始，以單調時鐘計)；失敗時重試retryTimes次，第i次前等待timeRetry*3^(i-1)毫秒(不超過timeRetryMax)，429或503附Retry-After者改等其值，超過timeRetryMax則不再重試。
 * 429或錯誤代碼10028用盡重試、或429之Retry-After超過上限時，於Retry-After所示之時間(無則10分鐘，至多24小時)內停抓該主機：其間之呼叫(含他次呼叫)剩餘時間不超過timeRetryMax者等待，超過者不送出而以kind為'rateLimited'、httpStatus與code為null拒絕(attempts只計已送出者)。
 * kind：'ok'(HTTP 2xx且回應有result)、'invalidResponse'(HTTP 2xx而無result，例如代理之HTML頁面；重試)、'rateLimited'(429或錯誤代碼10028，重試；或停抓期間而未送出)、'maintenance'(503，交易所維護；重試)、'badRequest'(400，參數有誤；不重試)、'httpError'(其餘之HTTP狀態，5xx重試，其餘不重試)、'timeout'(逾時或連線建立逾時，重試)、'network'(連線錯誤等無回應，或本體中斷，重試；429之本體中斷者仍為rateLimited)、'tooLarge'(本體超過64 MiB，不重試)。
 * 選項為執行參數(經wsemi之getOptReader之rd.int讀取)：undefined與null視為未給(用預設)，給了而無效(非整數、Infinity、'0x10'、負數、超出範圍等)或讀取拋錯改用預設，不拋錯；整數類接受數字字串並轉為數值；opt須為一般物件，否則各鍵視為未給(不拋錯)。opt.debug為true時另輸出警告(不含輸入值)。
 * 觀察回調opt.onTrace(同步、凍結之事件、拋錯忽略)之事件：{ type: 'throttle', wait }(起始前之等待：節流或停抓之剩餘時間，每次等待各一)、{ type: 'attempt', attempt, kind, httpStatus }(每次請求後)、{ type: 'retry', attempt, wait, kind }(重試前之等待)。
 *
 * @function makeClient
 * @param {Object} [opt={}] - 設定參數
 * @param {Integer} [opt.minGapMs=220] - 對同一主機相鄰兩次請求之起始最小間隔毫秒數(非負整數，上限2147483647)
 * @param {Integer} [opt.retryTimes=3] - 請求失敗後之重試次數(0~4294967295之整數，超過2147483647者以其計)，0代表不重試
 * @param {Integer} [opt.timeRetry=1000] - 重試之等待基數毫秒數(非負整數，上限2147483647)
 * @param {Integer} [opt.timeRetryMax=60000] - 每次等待之上限毫秒數(非負整數，上限2147483647)；429或503之Retry-After超過此值時不再重試
 * @param {Integer} [opt.timeRequest=60000] - 單一請求之逾時毫秒數(正整數，上限2147483647，超過300000者以其計；自送出至收完回應)
 * @param {Function} [opt.onTrace] - 觀察回調
 * @returns {Object} 回傳物件 { getResult(url, params), stats, trace, log }，getResult resolve { result(回應之result), httpStatus, attempts(該次回應之HTTP狀態與嘗試次數) }，失敗時reject Error(帶kind、httpStatus、code、attempts；訊息不帶網址與參數)，stats為 { requests }(累計送出之請求數)，trace為getTrace之通知函數(未給onTrace時為null，供同套件內其他模組送出事件)，log為 { debug, funLog }(建立時所給之原值，供各函數於呼叫時未給者沿用)
 */
let makeClient = (opt = {}) => {
    let rd = getOptReader('w-dwdata-deribit request', opt, { keys: [...REQUEST_KEYS, 'debug', 'funLog'] })
    let minGapMs = rd.int('minGapMs', 220, { use: 'timer' }, 'an integer between 0 and 2147483647')
    let retryTimes = rd.int('retryTimes', 3, { use: 'count' }, 'an integer between 0 and 4294967295')
    let timeRetry = rd.int('timeRetry', 1000, { use: 'timer' }, 'an integer between 0 and 2147483647')
    let timeRetryMax = rd.int('timeRetryMax', 60000, { use: 'timer' }, 'an integer between 0 and 2147483647')
    let timeRequest = rd.int('timeRequest', 60000, { use: 'timer', min: 1 }, 'an integer between 1 and 2147483647')
    let trace = getTrace({ onTrace: rd.read('onTrace') })
    let log = { debug: rd.read('debug'), funLog: rd.read('funLog') }
    let stats = { requests: 0 }
    let rq = createRequester({
        source: 'w-dwdata-deribit',
        timers: runtime.timers,
        timeRequest: Math.min(timeRequest, TIME_REQUEST_MAX),
        classifyStatus,
        retry: { retryTimes: Math.min(retryTimes, RETRY_TIMES_MAX), timeRetry, timeRetryMax },
        timeRequestGap: minGapMs,
        inflight: INFLIGHT,
        onTrace: (e) => {
            if (e.type === 'attempt') { //送出之前
                stats.requests++
            }
            else if (trace && EVENTS[e.type]) {
                trace(...EVENTS[e.type](e))
            }
        },
    })

    let getResult = async (url, params) => {
        let r = await rq.fetch({ url: withQuery(url, params), headers: { Accept: 'application/json' } }, classify)
        if (r.kind === 'ok') {
            return { result: r.result, httpStatus: r.httpStatus, attempts: r.attempts }
        }
        let kind = kindOf(r.kind)
        let sent = r.kind !== 'notRequested' //停抓期間而未送出者: 前一次嘗試之狀態與代碼不代表本次之結果
        throw requestError({
            kind,
            httpStatus: sent ? statusOf(kind, r.httpStatus) : null,
            code: sent && /^-?\d+$/.test(r.code) ? Number(r.code) : null, //底層之代碼(如'ECONNRESET')不是回應內之代碼
            attempts: r.attempts,
        })
    }

    return { getResult, stats, trace, log }
}


export { REQUEST_KEYS, requestError, invalidResponse, makeClient }
export default makeClient
