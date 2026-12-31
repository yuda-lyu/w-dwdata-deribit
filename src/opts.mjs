import chkPath from 'wsemi/src/chkPath.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import iseint from 'wsemi/src/iseint.mjs'
import isenum from 'wsemi/src/isenum.mjs'


//本檔為輸入參數之檢測輔助(內部使用): opt之逐鍵讀取一律經wsemi之getOptReader(只讀一般物件之自有屬性、每鍵只取一次)，
//執行參數以rd、rd.int讀(給了而無效或讀取拋錯改用預設，opt.debug為true時警告)；決定資料口徑、下載來源之選項以rd.strict讀(給了而無效或讀取拋錯即拋，opt非一般物件即拋'invalid opt: must be a readable object')；
//必須參數(位置參數)給了而無效即拋(fail-closed)，訊息為'invalid <名稱>: must be <種類>'，不帶輸入值；已移除之opt.proxy(網路出口)給了或讀取拋錯即拋固定訊息


//pickOpt, 自讀取器取出指定之鍵, 寫入init而成交給下層之選項物件(值取自讀取器之快取, 不再讀原opt, 故每鍵只讀一次)
//未給之鍵不帶; 讀取拋錯之鍵帶為會拋錯之存取器, 使下層之警告與直接收到原opt時相同; 一律定義為自有屬性, 不以指定寫入(Object.prototype帶同名唯讀屬性時, 指定會拋錯)
let pickOpt = (rd, keys, init = {}) => {
    for (let k of keys) {
        let s = rd.status(k)
        if (s === 'given') {
            Object.defineProperty(init, k, { value: rd.read(k), writable: true, enumerable: true, configurable: true })
        }
        else if (s === 'unreadable') {
            Object.defineProperty(init, k, {
                enumerable: true,
                get() {
                    throw new Error(`invalid opt.${k}: must be a readable value`)
                },
            })
        }
    }
    return init
}


//optReader, 呼叫時之選項之讀取器(只用於有執行參數之函數): 依序讀keys、debug、funLog各一次; 呼叫時未給debug、funLog者沿用log(建立下載器時所給), 給了以呼叫時為準
let optReader = (tag, opt, keys, log) => {
    let all = [...keys, 'debug', 'funLog']
    let rd = getOptReader(tag, opt, { keys: all })
    if (rd.opt !== 'object') { //未給者各鍵用預設而無警告; 非一般物件者由rd.strict拒收
        return rd
    }
    return getOptReader(tag, pickOpt(rd, all, { ...log }), { keys: all })
}


//toNum, 已通過iseint或isenum檢測之值轉為數值(數字字串去頭尾空白後轉換，其後一律使用轉換值；-0以0計)
let toNum = (v) => {
    let n = typeof v === 'string' ? Number(v.trim()) : v
    return n === 0 ? 0 : n
}


//fail, 拋錯, 訊息只帶名稱與種類
let fail = (name, desc) => {
    throw new Error(`invalid ${name}: must be ${desc}`)
}


//isStr, 非空之原始字串且不含NUL
let isStr = (v) => {
    return typeof v === 'string' && v !== '' && !v.includes('\0')
}


//needStr, 必須參數: 非空字串
let needStr = (name, v) => {
    if (!isStr(v)) {
        fail(name, 'a non-empty string')
    }
    return v
}


//needPath, 必須參數: 檔案或資料夾之路徑(非空字串, 且不為純空白、不含純空白之段: 多為組路徑時之變數為空白所致, 建出之項目於Windows上其他程式開不了也刪不掉)
let needPath = (name, v) => {
    needStr(name, v)
    let msg = chkPath(v, name, { nonBlank: true })
    if (msg !== '') {
        throw new Error(msg)
    }
    return v
}


//needTs, 必須參數: 毫秒時間戳(數字或數字字串)
let needTs = (name, v) => {
    if (!iseint(v, { use: 'timestamp' })) {
        fail(name, 'a timestamp in milliseconds')
    }
    return toNum(v)
}


//needRange, 必須參數: 起訖時刻, 迄須大於起
let needRange = (nameStart, vStart, nameEnd, vEnd) => {
    let a = needTs(nameStart, vStart)
    let b = needTs(nameEnd, vEnd)
    if (!(b > a)) {
        fail(nameEnd, `greater than ${nameStart}`)
    }
    return [a, b]
}


//parseHost, 主機網址(http或https, 不帶帳密、查詢與片段); 有效者回去除尾端斜線之網址, 否則回null
let parseHost = (v) => {
    if (!isStr(v)) {
        return null
    }
    let u = null
    try {
        u = new URL(v)
    }
    catch (err) {
        return null
    }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.hostname === '' || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') {
        return null
    }
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
}


//readHost, opt之主機網址: 決定下載來源, 以rd.strict讀(未給取預設; 給了而無效、讀取拋錯即拋; opt非一般物件即拋), 回去除尾端斜線之網址
//通過檢測之值為原始字串(parseHost只收字串), 再解析一次所得同於檢測時
let readHost = (rd, key, def) => {
    let v = rd.strict(key, null, (x) => parseHost(x) !== null, 'an http(s) url without credentials, query or hash')
    return v === null ? def : parseHost(v)
}


//rejectProxy, opt.proxy已移除(內建之fetch無逐次指定之代理): 給了(非undefined、null)或讀取拋錯即拋固定訊息(不帶輸入值), 不靜默改為直連
let rejectProxy = (rd) => {
    if (rd.status('proxy') !== 'absent') {
        throw new Error('invalid opt.proxy: not supported, use NODE_USE_ENV_PROXY=1 with HTTPS_PROXY')
    }
}


//isPosNum, 正之有效數字(數字或數字字串)
let isPosNum = (v) => isenum(v, { gt: 0 })


export { pickOpt, optReader, toNum, fail, isStr, needStr, needPath, needTs, needRange, parseHost, readHost, rejectProxy, isPosNum }
