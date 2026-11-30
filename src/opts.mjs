import iseint from 'wsemi/src/iseint.mjs'
import isenum from 'wsemi/src/isenum.mjs'


//本檔為輸入參數之檢測輔助(內部使用): opt之逐鍵讀取一律經wsemi之getOptReader(給了而無效改用預設，opt.debug為true時警告)，
//必須參數(位置參數)與決定資料口徑、下載來源之選項給了而無效即拋(fail-closed)，訊息為'invalid <名稱>: must be <種類>'，不帶輸入值；
//已移除之opt.proxy(網路出口)給了即拋固定訊息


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


//readInt, opt之整數類選項: 未給或給了而無效取預設(opt.debug為true時警告), 有效者轉為數值
let readInt = (rd, key, def, spec, desc, defDesc) => {
    let v = rd(key, def, (x) => iseint(x, spec), desc, defDesc)
    return toNum(v)
}


//readStrict, opt之決定口徑類選項: 未給(undefined、null)取預設, 給了而無效即拋(不改用預設)
let readStrict = (rd, key, def, check, desc) => {
    let v = rd.read(key)
    if (v === undefined || v === null) {
        return def
    }
    let ok = false
    try {
        ok = check(v) === true
    }
    catch (err) {
        //check拋錯視為無效
    }
    if (!ok) {
        fail(`opt.${key}`, desc)
    }
    return v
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


//readHost, opt之主機網址: 決定下載來源, 給了而無效即拋
let readHost = (rd, key, def) => {
    let v = rd.read(key)
    if (v === undefined || v === null) {
        return def
    }
    let h = parseHost(v)
    if (h === null) {
        fail(`opt.${key}`, 'an http(s) url without credentials, query or hash')
    }
    return h
}


//rejectProxy, opt.proxy已移除(內建之fetch無逐次指定之代理): 給了(非undefined、null)即拋固定訊息(不帶輸入值), 不靜默改為直連
let rejectProxy = (rd) => {
    let v = rd.read('proxy')
    if (v !== undefined && v !== null) {
        throw new Error('invalid opt.proxy: not supported, use NODE_USE_ENV_PROXY=1 with HTTPS_PROXY')
    }
}


//isPosNum, 正之有效數字(數字或數字字串)
let isPosNum = (v) => isenum(v, { gt: 0 })


export { toNum, fail, isStr, needStr, needTs, needRange, readInt, readStrict, parseHost, readHost, rejectProxy, isPosNum }
