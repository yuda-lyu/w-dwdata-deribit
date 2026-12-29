//saveVolIndex多執行緒案(api-download D19)之工作執行緒(測試輔助): 對同一檔存rounds輪, 每輪於「已寫好暫存檔、第1次改名之前」與「本輪結束」兩處與另一執行緒會合
//會合使兩方之暫存檔必同時存在, 故共用暫存檔名之缺陷每輪皆重現, 不靠加壓; 會合以SharedArrayBuffer計數, 每次至多等10秒(防懸置)
//等不到對方之次數以numTimeout回報, 測試須斷言為0: 計數只表示雙方都到過, 一前一後執行(未曾會合)時亦為2
//以替身client供資料, 不連網
import fs from 'fs'
import { parentPort, workerData } from 'worker_threads'
import { saveVolIndex } from '../../src/volIndex.mjs'


let { fp, rounds, value, sab } = workerData
let gate = new Int32Array(sab)

//meet, 於第i個會合點等兩方到齊, 等不到對方即計入numTimeout; 已逾時過者其後不再等待, 儘快結束並回報
let numTimeout = 0
let meet = (i) => {
    Atomics.add(gate, i, 1)
    Atomics.notify(gate, i)
    let tEnd = performance.now() + (numTimeout === 0 ? 10000 : 0)
    while (Atomics.load(gate, i) < 2) {
        if (performance.now() >= tEnd) {
            numTimeout++
            return
        }
        Atomics.wait(gate, i, 1, 1000)
    }
}

let round = 0
let met = false
let meetBeforeRename = () => {
    if (!met) {
        met = true
        meet(round * 2)
    }
}
let renameSync = fs.renameSync
fs.renameSync = (...args) => {
    meetBeforeRename()
    return renameSync.apply(fs, args)
}

//pts, 兩方之內容相異(value)
let pts = Array.from({ length: 50 }, (_, k) => [k * 3600000, value, value + 0.5, value - 0.5, value + k / 100])
let client = { getResult: async () => ({ result: { data: pts, continuation: null }, httpStatus: 200, attempts: 1 }) }

let codes = []
let numOk = 0
for (round = 0; round < rounds; round++) {
    met = false
    try {
        await saveVolIndex(client, 'http://127.0.0.1', 'ETH', fp, 0, 50 * 3600000)
        numOk++
    }
    catch (err) {
        codes.push(err.code)
    }
    meetBeforeRename() //未走到改名即失敗者亦須到場, 不使對方久候
    meet(round * 2 + 1)
}
parentPort.postMessage({ codes, numOk, numTimeout, text: ['ts,open,high,low,close', ...pts.map((p) => p.join(','))].join('\n') + '\n' })
