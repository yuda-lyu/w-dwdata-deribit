import getOptReader from 'wsemi/src/getOptReader.mjs'
import iseint from 'wsemi/src/iseint.mjs'
import isenum from 'wsemi/src/isenum.mjs'
import fsWriteTextAtomic from 'wsemi/src/fsWriteTextAtomic.mjs'
import chkFsResult from 'wsemi/src/chkFsResult.mjs'
import { needStr, needPath, needRange, toNum } from './opts.mjs'
import { invalidResponse } from './request.mjs'
import { chkTarget } from './files.mjs'
import toAbsPath from './toAbsPath.mjs'


const API_VOL = '/api/v2/public/get_volatility_index_data'

//寫檔失敗之固定訊息(不帶路徑)
const MSG_WRITE = 'failed to write the volatility index file'


//isResolution, 解析度: 秒數(正整數, 數字或數字字串)或'1D'(交易所實際支援之值以其回應為準, 不支援者回400)
let isResolution = (v) => v === '1D' || iseint(v, { use: 'safe', min: 1 })


//readResolution, opt.resolution: 決定資料之取樣間隔, 以rd.strict讀(給了而無效或讀取拋錯即拋, opt非一般物件即拋)
let readResolution = (opt) => {
    let rd = getOptReader('w-dwdata-deribit downloadVolIndex', opt, { keys: ['resolution'] })
    let v = rd.strict('resolution', 3600, isResolution, 'a positive integer in seconds or 1D')
    return v === '1D' ? v : String(toNum(v))
}


//fetchPts, 以已檢測之起訖[a, b)與解析度下載(downloadVolIndex與saveVolIndex共用)
let fetchPts = async (client, host, currency, a, b, resolution) => {
    let pts = new Map()
    let end = b
    while (true) {
        let r = await client.getResult(`${host}${API_VOL}`, { currency, start_timestamp: a, end_timestamp: end, resolution })
        let { data, continuation } = r.result
        if (!Array.isArray(data)) {
            throw invalidResponse(r)
        }
        if (data.length > 0 && !data.some((p) => Array.isArray(p) && Number.isFinite(p[0]))) { //有回點而沒有一點之時刻可用: 來源之格式不符, 不得當成無資料(saveVolIndex會以只有欄名之檔取代既有檔)
            throw invalidResponse(r)
        }
        for (let p of data) {
            if (Array.isArray(p) && Number.isFinite(p[0]) && p[0] >= a && p[0] < b) { //時刻非有限數字(含數字字串)者略過, 同逐筆成交之正規化
                pts.set(p[0], p)
            }
        }
        if (continuation === undefined || continuation === null) {
            break
        }
        if (!isenum(continuation)) { //先於資料是否為空: 給了而不是數字者, 資料為空亦是格式不符
            throw invalidResponse(r)
        }
        let next = toNum(continuation) //轉為數字才比較: 兩個數字字串之比較為字典序
        if (data.length === 0 || next === 0 || next >= end) {
            break
        }
        end = next
    }
    return [...pts.values()].sort((p, q) => p[0] - q[0])
}


/**
 * 下載[tStart, tEnd)(毫秒，半開區間，同downloadTrades與readTrades)之隱含波動指數(DVOL)：每次回應之continuation為其前仍有資料之時刻，以之為下一次之迄，直到無continuation；依時刻去重並遞增排序，回應內範圍外之點(含恰在tEnd之點)與時刻非有限數字(含數字字串)之點濾除；某次回應有點而沒有一點之時刻為有限數字者，以回應格式不符reject(kind為'invalidResponse')。
 * continuation須為有限數字或十進位之數字字串，給了(非undefined、null)而不是者以回應格式不符reject(kind為'invalidResponse')，該次回應沒有任何點者亦同；continuation有效或未給而該次回應沒有任何點者停止續頁。
 * 送交易所之end_timestamp仍為tEnd(其迄為含，已實連驗證此請求形式；不改送tEnd - 1以免依賴未驗證之邊界行為)，故回應可能含恰在tEnd之點，於本端濾除；相鄰兩區間[a, b)與[b, c)之結果相接，不重複、不遺漏。
 * 資料只在即時主機(歷史主機無此端點)，ETH自2021-03-24起。
 *
 * @async
 * @function downloadVolIndex
 * @param {Object} client - makeClient之回傳
 * @param {String} host - 即時主機，例如'https://www.deribit.com'
 * @param {String} currency - 幣別，例如'ETH'
 * @param {Integer} tStart - 起(含)毫秒時間戳
 * @param {Integer} tEnd - 迄(不含)毫秒時間戳，須大於起
 * @param {Object} [opt={}] - 設定參數，須為一般物件(否則reject 'invalid opt: must be a readable object')
 * @param {Integer|String} [opt.resolution=3600] - 解析度：秒數(正整數，如1、60、3600、43200)或'1D'，給了而無效或讀取拋錯即拋(決定取樣間隔，不改用預設)
 * @param {Boolean} [opt.debug=false] - 本函數之選項給了而無效即拋，沒有改用預設之警告可輸出，給了不影響結果
 * @param {Function} [opt.funLog] - 警告之輸出函數，同上，本函數不會呼叫
 * @returns {Promise} resolve回傳 [[時刻毫秒, 開, 高, 低, 收], …](時刻遞增、不重複)
 */
let downloadVolIndex = async (client, host, currency, tStart, tEnd, opt = {}) => {
    needStr('currency', currency)
    let [a, b] = needRange('tStart', tStart, 'tEnd', tEnd)
    return fetchPts(client, host, currency, a, b, readResolution(opt))
}


/**
 * 下載並存成CSV(欄：ts,open,high,low,close；區間為半開[tStart, tEnd)，見downloadVolIndex；先寫同資料夾之暫存檔再改名；整檔重寫，範圍內無資料時為只有欄名之檔)。
 * 改名時目標檔被其他程式開著者重試至多3次(同步等待合計約0.3秒)；寫不成時reject固定訊息'failed to write the volatility index file'(不帶路徑，錯誤碼設於code)，既有之檔維持原內容，暫存檔清除(清除時仍被占用者除外)。上層資料夾不存在時自動建立；fp之位置為資料夾或連結、上層為檔案或懸空之連結者不寫入而reject(code依序為'EISDIR'、'EINVAL'、'ENOTDIR'、'ENOENT')；於Windows，fp之任一段為保留裝置名(如'NUL'、'CON')或以點、空白結尾者亦不寫入而reject(無code)。上列位置之檢查先於任何請求(寫檔當下再查一次)。
 *
 * @async
 * @function saveVolIndex
 * @param {Object} client - makeClient之回傳
 * @param {String} host - 即時主機
 * @param {String} currency - 幣別，例如'ETH'
 * @param {String} fp - 輸出之CSV檔路徑，不得為純空白或含純空白之段；相對路徑以呼叫當下之工作目錄為準，其後工作目錄改變不影響寫入位置
 * @param {Integer} tStart - 起(含)毫秒時間戳
 * @param {Integer} tEnd - 迄(不含)毫秒時間戳，須大於起
 * @param {Object} [opt={}] - 設定參數(opt.resolution)，見downloadVolIndex
 * @param {Boolean} [opt.debug=false] - 本函數之選項給了而無效即拋，沒有改用預設之警告可輸出，給了不影響結果
 * @param {Function} [opt.funLog] - 警告之輸出函數，同上，本函數不會呼叫
 * @returns {Promise} resolve回傳 { n(點數), from, to }，from、to為首末點之ISO時刻字串(無資料時為null)
 */
let saveVolIndex = async (client, host, currency, fp, tStart, tEnd, opt = {}) => {
    needStr('currency', currency)
    needPath('fp', fp)
    let [a, b] = needRange('tStart', tStart, 'tEnd', tEnd)
    let resolution = readResolution(opt)
    chkTarget(fp, MSG_WRITE)
    let fpAbs = toAbsPath(fp) //輸出位置於呼叫當下定案: 下載期間工作目錄改變者仍寫於原處
    let data = await fetchPts(client, host, currency, a, b, resolution)
    let text = ['ts,open,high,low,close', ...data.map((p) => p.slice(0, 5).join(','))].join('\n') + '\n'
    let isoOf = (p) => (p ? new Date(p[0]).toISOString() : null)
    let r = { n: data.length, from: isoOf(data[0]), to: isoOf(data[data.length - 1]) } //先組好回傳再寫檔, 寫檔後不再有會拋錯之步驟
    chkFsResult(fsWriteTextAtomic(fpAbs, text), MSG_WRITE)
    return r
}


export { downloadVolIndex, saveVolIndex }
