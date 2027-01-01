//輸出位置於呼叫當下定案之案(api-download D37、D38)之子行程(測試輔助): 以起始之工作目錄呼叫存檔函數, 呼叫一返回(其請求尚未完成)即切換工作目錄, 完成後回報
//切換工作目錄只於子行程內為之; 只連呼叫端所給之本機假伺服器
//引數為JSON: { host, fn('saveVolIndex'或'saveTrades'), args, fdTo }; 輸出一行JSON: { cwd(完成時之工作目錄), settled(切換前是否已完成), r(回傳)或err(錯誤訊息) }
import WDwdataDeribit from '../../src/WDwdataDeribit.mjs'


let { host, fn, args, fdTo } = JSON.parse(process.argv[2])
let wdd = WDwdataDeribit({ hostHistory: host, hostLive: host, minGapMs: 0, retryTimes: 0 })
let settled = false
let out = {}
let p = wdd[fn](...args)
    .then((r) => {
        out.r = r
    })
    .catch((err) => {
        out.err = err.message
    })
    .then(() => {
        settled = true
    })
let settledBefore = settled
process.chdir(fdTo)
await p
process.stdout.write(JSON.stringify({ cwd: process.cwd(), settled: settledBefore, ...out }))
