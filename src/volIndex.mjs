import getOptReader from 'wsemi/src/getOptReader.mjs'
import iseint from 'wsemi/src/iseint.mjs'
import fsWriteTextAtomic from 'wsemi/src/fsWriteTextAtomic.mjs'
import chkFsResult from 'wsemi/src/chkFsResult.mjs'
import { needStr, needRange, toNum } from './opts.mjs'


const API_VOL = '/api/v2/public/get_volatility_index_data'


//isResolution, 解析度: 秒數(正整數, 數字或數字字串)或'1D'(交易所實際支援之值以其回應為準, 不支援者回400)
let isResolution = (v) => v === '1D' || iseint(v, { use: 'safe', min: 1 })


//readResolution, opt.resolution: 決定資料之取樣間隔, 以rd.strict讀(給了而無效或讀取拋錯即拋, opt非一般物件即拋)
let readResolution = (rd) => {
    let v = rd.strict('resolution', 3600, isResolution, 'a positive integer in seconds or 1D')
    return v === '1D' ? v : String(toNum(v))
}


/**
 * 下載[tStart, tEnd)(毫秒，半開區間，同downloadTrades與readTrades)之隱含波動指數(DVOL)：每次回應之continuation為其前仍有資料之時刻，以之為下一次之迄，直到無continuation；依時刻去重並遞增排序，回應內範圍外之點(含恰在tEnd之點)濾除。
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
 * @returns {Promise} resolve回傳 [[時刻毫秒, 開, 高, 低, 收], …](時刻遞增、不重複)
 */
let downloadVolIndex = async (client, host, currency, tStart, tEnd, opt = {}) => {
    needStr('currency', currency)
    let [a, b] = needRange('tStart', tStart, 'tEnd', tEnd)
    let rd = getOptReader('w-dwdata-deribit downloadVolIndex', opt)
    let resolution = readResolution(rd)
    let pts = new Map()
    let end = b
    while (true) {
        let res = await client.getResult(`${host}${API_VOL}`, { currency, start_timestamp: a, end_timestamp: end, resolution })
        if (!res || !Array.isArray(res.data)) {
            let e = new Error('request failed: kind[invalidResponse] status[200] attempts[1]')
            e.kind = 'invalidResponse'
            e.httpStatus = 200
            e.code = null
            e.attempts = 1
            throw e
        }
        for (let p of res.data) {
            if (Array.isArray(p) && p[0] >= a && p[0] < b) {
                pts.set(p[0], p)
            }
        }
        if (!res.continuation || res.data.length === 0 || res.continuation >= end) {
            break
        }
        end = res.continuation
    }
    return [...pts.values()].sort((p, q) => p[0] - q[0])
}


/**
 * 下載並存成CSV(欄：ts,open,high,low,close；區間為半開[tStart, tEnd)，見downloadVolIndex；先寫同資料夾之暫存檔再改名；整檔重寫，範圍內無資料時為只有欄名之檔)。
 * 改名時目標檔被其他程式開著者重試至多3次(同步等待合計約0.3秒)；寫不成時reject固定訊息'failed to write the volatility index file'(不帶路徑，錯誤碼設於code)，既有之檔維持原內容，暫存檔清除(清除時仍被占用者除外)。上層資料夾不存在時自動建立；fp之位置為資料夾或連結者不寫入而reject(code為'EISDIR'、'EINVAL')；於Windows，fp之任一段為保留裝置名(如'NUL'、'CON')或以點、空白結尾者亦不寫入而reject(無code)。
 *
 * @async
 * @function saveVolIndex
 * @param {Object} client - makeClient之回傳
 * @param {String} host - 即時主機
 * @param {String} currency - 幣別，例如'ETH'
 * @param {String} fp - 輸出之CSV檔路徑
 * @param {Integer} tStart - 起(含)毫秒時間戳
 * @param {Integer} tEnd - 迄(不含)毫秒時間戳，須大於起
 * @param {Object} [opt={}] - 設定參數，見downloadVolIndex
 * @returns {Promise} resolve回傳 { n(點數), from, to }，from、to為首末點之ISO時刻字串(無資料時為null)
 */
let saveVolIndex = async (client, host, currency, fp, tStart, tEnd, opt = {}) => {
    needStr('currency', currency)
    needStr('fp', fp)
    needRange('tStart', tStart, 'tEnd', tEnd)
    let data = await downloadVolIndex(client, host, currency, tStart, tEnd, opt)
    let text = ['ts,open,high,low,close', ...data.map((p) => p.slice(0, 5).join(','))].join('\n') + '\n'
    chkFsResult(fsWriteTextAtomic(fp, text), 'failed to write the volatility index file')
    return { n: data.length, from: data.length ? new Date(data[0][0]).toISOString() : null, to: data.length ? new Date(data[data.length - 1][0]).toISOString() : null }
}


export { downloadVolIndex, saveVolIndex }
