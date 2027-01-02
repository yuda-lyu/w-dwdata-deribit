//變異驗證(測試輔助): 於src之鏡像副本逐一植入單點缺陷, 跑測試, 看是否轉紅(殺死)
//執行: node test/tools/mutants.mjs --out <輸出資料夾> [--only <id,id,...>]
//  輸出資料夾須位於本套件之樹下(如 ./tmp/mut), 使鏡像副本內之測試以向上解析找到 node_modules(副本不建目錄連結、不複製 node_modules)
//  不改動套件內任何檔案; 錨點(find)須在該檔恰出現一次, 否則該項為ANCHOR-FAIL(不得靜默略過); 每次改碼後須重跑全部變異
//  判定: 殺死(KILLED) = 測試離開碼非0且輸出有passing或failing之摘要行; 存活(SURVIVED) = 全綠; 未判定(UNDECIDED) = 無摘要行(如逾時、崩潰)
import fs from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'


let ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
let MOCHA = path.join(ROOT, 'node_modules', 'mocha', 'bin', 'mocha.js')

//變異表: { id, file, find, replace, note }; 須同時改多處者以edits: [[find, replace], …]代替find與replace(各錨點皆須恰出現一次)
let M = [
    //request.mjs
    { id: 'R01', file: 'src/request.mjs', find: `if (status === 429 || code === '10028') {`, replace: `if (status === 429) {`, note: '流量限制代碼10028(HTTP 200)不歸rateLimited' },
    { id: 'R02', file: 'src/request.mjs', find: `if (status === 503) {`, replace: `if (status === 5030) {`, note: '503不歸maintenance' },
    { id: 'R03', file: 'src/request.mjs', find: `return { kind: 'badRequest', code }`, replace: `return { kind: 'badRequest', code, retry: true }`, note: '400重試' },
    { id: 'R04', file: 'src/request.mjs', find: `retry: status >= 500 }`, replace: `retry: status >= 400 }`, note: '4xx重試' },
    { id: 'R11', file: 'src/request.mjs', find: `'minGapMs', 220,`, replace: `'minGapMs', 0,`, note: '預設節流' },
    { id: 'R12', file: 'src/request.mjs', find: `'retryTimes', 3,`, replace: `'retryTimes', 2,`, note: '預設重試次數' },
    { id: 'R13', file: 'src/request.mjs', find: `'timeRetry', 1000,`, replace: `'timeRetry', 500,`, note: '預設退避基數' },
    { id: 'R16', file: 'src/request.mjs', find: `stats.requests++`, replace: `stats.requests += 0`, note: '請求數不累計' },
    { id: 'R17', file: 'src/request.mjs', find: `attempts[\${attempts}]`, replace: `attempts[\${attempts - 1}]`, note: '失敗訊息之嘗試次數' },
    { id: 'R18', file: 'src/request.mjs', find: `code: sent && /^-?\\d+$/.test(r.code) ? Number(r.code) : null,`, replace: `code: null,`, note: '失敗物件之代碼' },
    { id: 'R19', file: 'src/request.mjs', find: `if (j && j.result !== undefined && j.result !== null) {`, replace: `if (j && j.result !== undefined) {`, note: 'result為null視為ok' },
    { id: 'R26', file: 'src/request.mjs', find: `        return JSON.parse(new TextDecoder().decode(body))\n    }\n    catch (err) {\n        return null\n`, replace: `        return JSON.parse(new TextDecoder().decode(body))\n    }\n    catch (err) {\n        throw err\n`, note: '本體非JSON者拋錯' },
    { id: 'R27', file: 'src/request.mjs', find: `return { kind: 'unknownFormat', code, retry: true }`, replace: `return { kind: 'unknownFormat', code, retry: false }`, note: '非JSON之2xx不重試' },
    { id: 'R28', file: 'src/request.mjs', find: `return { kind: 'unknownFormat', code, retry: true }`, replace: `return { kind: 'httpError', code, retry: true }`, note: '非JSON之2xx歸為httpError' },
    { id: 'R35', file: 'src/request.mjs', find: `, headers: { Accept: 'application/json' } }, classify)`, replace: ` }, classify)`, note: '不帶Accept標頭' },
    { id: 'R41', file: 'src/request.mjs', find: `return { result: r.result, httpStatus: r.httpStatus, attempts: r.attempts }`, replace: `return { result: r.result, httpStatus: 200, attempts: 1 }`, note: '回應格式不符者之狀態與次數寫死' },
    { id: 'R42', file: 'src/request.mjs', find: `funLog: rd.read('funLog') }`, replace: `funLog: rd.funLog }`, note: '建立時未開debug者之funLog不供呼叫時沿用' },
    { id: 'R43', file: 'src/request.mjs', find: `{ use: 'count' }, 'an integer between 0 and 4294967295')`, replace: `{ use: 'count' }, 'a non-negative integer')`, note: 'retryTimes之警告不寫明上限' },
    { id: 'R48', file: 'src/request.mjs', find: `return { kind: 'unknownFormat', code, retry: true }`, replace: `return { kind: 'invalidResponse', code, retry: true }`, note: '非JSON之2xx用底層之同名分類(用盡重試即停抓該主機)' },
    { id: 'R49', file: 'src/request.mjs', find: `['blocked', 'network']`, replace: `['blocked', 'httpError']`, note: '403之本體中斷不歸network' },
    { id: 'R50', file: 'src/request.mjs', find: `['notRequested', 'rateLimited']`, replace: `['notRequested', 'network']`, note: '停抓期間未送出者不歸rateLimited' },
    { id: 'R51', file: 'src/request.mjs', find: `['invalidRequest', 'network']`, replace: `['invalidRequest', 'badRequest']`, note: '查詢之值無法編碼者不歸network' },
    { id: 'R52', file: 'src/request.mjs', find: `(kind === 'network' ? null : httpStatus)`, replace: `httpStatus`, note: '本體中斷之403帶出狀態' },
    { id: 'R53', file: 'src/request.mjs', find: `    wait: (e) => ['throttle', { wait: e.ms }],\n`, replace: ``, note: '等待不送出throttle' },
    { id: 'R54', file: 'src/request.mjs', find: `timeRequest: Math.min(timeRequest, TIME_REQUEST_MAX),`, replace: `timeRequest,`, note: '逾時不夾至底層之上限(底層拋錯)' },
    { id: 'R55', file: 'src/request.mjs', find: `retryTimes: Math.min(retryTimes, RETRY_TIMES_MAX),`, replace: `retryTimes,`, note: '重試次數不夾至底層之上限(底層拋錯)' },
    { id: 'R56', file: 'src/request.mjs', find: `timeRequestGap: minGapMs,`, replace: `timeRequestGap: 0,`, note: '節流之間隔不交底層' },
    { id: 'R57', file: 'src/request.mjs', find: `inflight: INFLIGHT,`, replace: `inflight: 1,`, note: '同一主機之請求不並行' },
    { id: 'R58', file: 'src/request.mjs', find: `timers: runtime.timers,`, replace: `timers: { ...runtime.timers },`, note: '節流與停抓不跨請求端共用' },
    { id: 'R59', file: 'src/request.mjs', find: `let sent = r.kind !== 'notRequested'`, replace: `let sent = true`, note: '未送出者帶前一次嘗試之狀態與代碼' },
    { id: 'R60', file: 'src/request.mjs', find: `headers: { Accept: 'application/json' } }, classify)`, replace: `headers: { Accept: 'application/json' } }, () => null)`, note: '2xx不分類' },
    { id: 'R61', file: 'src/request.mjs', find: `        classifyStatus,\n`, replace: ``, note: '2xx以外改用底層之分類' },
    { id: 'R62', file: 'src/request.mjs', find: `new TextDecoder()`, replace: `new TextDecoder('utf-8', { ignoreBOM: true })`, note: 'BOM不去除' },
    { id: 'R63', file: 'src/request.mjs', find: `timeRetry, timeRetryMax },`, replace: `timeRetry, timeRetryMax: 2147483647 },`, note: '等待之上限不交底層' },
    { id: 'R64', file: 'src/request.mjs', find: `wait: e.ms, kind: kindOf(e.kind) }]`, replace: `wait: e.ms, kind: e.kind }]`, note: 'retry事件之kind為底層之分類名' },
    { id: 'R65', file: 'src/request.mjs', find: `if (e.type === 'attempt') { //送出之前`, replace: `if (e.type === 'result') { //`, note: '請求數於得到結果時才累計' },
    { id: 'Q01', file: 'src/request.mjs', find: `.replace(/%3A/g, ':')`, replace: ``, note: '查詢字串之冒號被編碼' },
    { id: 'Q02', file: 'src/request.mjs', find: `.replace(/%24/g, '$')`, replace: ``, note: '查詢字串之$被編碼' },
    { id: 'Q03', file: 'src/request.mjs', find: `.replace(/%2C/g, ',')`, replace: ``, note: '查詢字串之逗號被編碼' },
    { id: 'Q04', file: 'src/request.mjs', find: `.replace(/%20/g, '+')`, replace: ``, note: '查詢字串之空白為%20' },
    { id: 'Q05', file: 'src/request.mjs', find: `return qs === '' ? url : \`\${url}?\${qs}\``, replace: `return qs === '' ? url : \`\${url}?\${new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null))}\``, note: '改用URLSearchParams之序列化' },
    { id: 'Q06', file: 'src/request.mjs', find: `.filter(([, v]) => v !== undefined && v !== null)`, replace: ``, note: 'undefined、null之參數照帶' },
    { id: 'Q07', file: 'src/request.mjs', find: `\${encodeQuery(k)}=`, replace: `\${k}=`, note: '鍵不編碼' },
    { id: 'Q08', file: 'src/request.mjs', find: `=\${encodeQuery(v)}`, replace: `=\${v}`, note: '值不編碼' },
    { id: 'Q10', file: 'src/request.mjs', find: `    catch (err) {\n        return null\n    }\n}\n\n\n//parseBody`, replace: `    catch (err) {\n        return url\n    }\n}\n\n\n//parseBody`, note: '查詢之值無法編碼時不帶查詢而照送' },
    { id: 'Q09', file: 'src/request.mjs', find: `return qs === '' ? url : `, replace: `return `, note: '無參數時仍加?' },

    //trades.mjs
    { id: 'T01', file: 'src/trades.mjs', find: `if (!seen.has(id)) {`, replace: `if (true) {`, note: '不以編號去重' },
    { id: 'T02', file: 'src/trades.mjs', find: `let endInc = b - 1`, replace: `let endInc = b`, note: '迄點納入' },
    { id: 'T03', file: 'src/trades.mjs', find: `ts === null || ts < a || `, replace: `ts === null || ts <= a || `, note: '起點不納入' },
    { id: 'T04', file: 'src/trades.mjs', find: `            cur = last\n`, replace: `            cur = last + 1\n`, note: '下一頁自末筆時刻之後起(同毫秒者漏)' },
    { id: 'T05', file: 'src/trades.mjs', find: `res.trades.length >= count`, replace: `res.trades.length > count`, note: '單頁上限之判定' },
    { id: 'T06', file: 'src/trades.mjs', find: `e.kind = 'pagingLimit'`, replace: `e.kind = 'paging'`, note: 'pagingLimit之kind' },
    { id: 'T07', file: 'src/trades.mjs', find: `if (hasSaved(fp, MSG_WRITE)) {`, replace: `if (false) {`, note: '已有檔仍重抓' },
    { id: 'T08', file: 'src/trades.mjs', find: `dayOfTs(runtime.timers.now() - timeGrace)`, replace: `dayOfTs(runtime.timers.now())`, note: '日終不計寬限' },
    { id: 'T09', file: 'src/trades.mjs', find: `timeGrace), -1)`, replace: `timeGrace), 0)`, note: '含未結束之日' },
    { id: 'T10', file: 'src/trades.mjs', find: `if (e.kind === 'maintenance' || e.kind === 'rateLimited') {`, replace: `if (e.kind === 'maintenance') {`, note: '流量限制不停止' },
    { id: 'T11', file: 'src/trades.mjs', find: `pages: d.pages })\n            netFails = 0`, replace: `pages: d.pages })`, note: '成功不歸零連線失敗數' },
    { id: 'T12', file: 'src/trades.mjs', find: `netFails >= netFailTimes`, replace: `netFails > netFailTimes`, note: '連線失敗之停止門檻' },
    { id: 'T13', file: 'src/trades.mjs', find: `netFailTimes > 0 && `, replace: ``, note: 'netFailTimes為0仍停止' },
    { id: 'T14', file: 'src/trades.mjs', find: `if (r.halted) {\n            r.failed.push`, replace: `if (false) {\n            r.failed.push`, note: '停止後仍送請求' },
    { id: 'T15', file: 'src/trades.mjs', find: `r.ts < b)`, replace: `r.ts <= b)`, note: '讀取迄點納入' },
    { id: 'T16', file: 'src/trades.mjs', find: `r.ts >= a &&`, replace: `r.ts > a &&`, note: '讀取起點不納入' },
    { id: 'T17', file: 'src/trades.mjs', find: `missingDays.push(day)`, replace: `0`, note: '缺日不列' },
    { id: 'T18', file: 'src/trades.mjs', find: `dayOfTs(b - 1), 'days')) {`, replace: `dayOfTs(b), 'days')) {`, note: '讀取多讀迄點所屬之日' },
    { id: 'T19', file: 'src/trades.mjs', find: `/[,\\r\\n]/.test(id)`, replace: `/[\\r\\n]/.test(id)`, note: '編號含逗號者不丟棄' },
    { id: 'T20', file: 'src/trades.mjs', find: `p.length !== COLS.length`, replace: `p.length < COLS.length`, note: '欄數過多不拋' },
    { id: 'T21', file: 'src/trades.mjs', find: `if (!Array.isArray(res.trades)) {`, replace: `if (false) {`, note: '回應缺trades不拋invalidResponse' },
    { id: 'T22', file: 'src/trades.mjs', find: `if (!res.has_more || res.trades.length === 0) {`, replace: `if (res.trades.length === 0) {`, note: '不依has_more結束' },
    { id: 'T23', file: 'src/trades.mjs', find: `cur = last + 1\n        }\n        else {`, replace: `cur = last\n        }\n        else {`, note: '整頁已見過時不前進1毫秒' },
    { id: 'T24', file: 'src/trades.mjs', find: `'timeGrace', 600000,`, replace: `'timeGrace', 0,`, note: '預設寬限' },
    { id: 'T25', file: 'src/trades.mjs', find: `'netFailTimes', 3,`, replace: `'netFailTimes', 2,`, note: '預設netFailTimes' },
    { id: 'T26', file: 'src/trades.mjs', find: `dayEnd === null || dayEnd > lastDone ? lastDone : dayEnd`, replace: `dayEnd === null ? lastDone : dayEnd`, note: '迄日可超過已完整之日' },
    { id: 'T31', file: 'src/trades.mjs', find: `dayEnd > lastDone ? lastDone : dayEnd`, replace: `dayEnd < lastDone ? lastDone : dayEnd`, bail: true, note: '迄日取較晚者' },
    { id: 'T32', file: 'src/trades.mjs', find: `let days = getTimeBetween(dayStart, dayLast, 'days')`, replace: `let days = dayStart === dayLast ? [] : getTimeBetween(dayStart, dayLast, 'days')`, note: 'saveTrades之起訖同日得空清單(wsemi 1.9.97前之語意)' },
    { id: 'T33', file: 'src/trades.mjs', find: `of getTimeBetween(dayOfTs(a), dayOfTs(b - 1), 'days')) {`, replace: `of (dayOfTs(a) === dayOfTs(b - 1) ? [] : getTimeBetween(dayOfTs(a), dayOfTs(b - 1), 'days'))) {`, note: 'readTrades之起訖同日得空清單' },
    { id: 'T34', file: 'src/trades.mjs', find: `if (!isday(dayStart)) {`, replace: `if (false) {`, note: 'dayStart不檢測' },
    { id: 'T35', file: 'src/trades.mjs', find: `if (!isday(dayStart)) {`, replace: `if (typeof dayStart !== 'string' || !/^\\d{4}-\\d{2}-\\d{2}$/.test(dayStart)) {`, note: 'dayStart只驗格式(不存在之日照收)' },
    { id: 'T36', file: 'src/trades.mjs', find: `rd.strict('dayEnd', null, isday,`, replace: `rd.strict('dayEnd', null, (v) => typeof v === 'string',`, note: 'dayEnd只驗為字串' },
    { id: 'T37', file: 'src/trades.mjs', find: `timeGrace), -1)`, replace: `timeGrace), -2)`, note: '已完整之日少一日' },
    { id: 'T38', file: 'src/trades.mjs', find: `let t = tsOfDay(day)\n`, replace: `let t = tsOfDay(day) + 1\n`, note: '各日之下載起點晚1毫秒' },
    { id: 'T39', file: 'src/trades.mjs', find: `dayOfTs(runtime.timers.now() - timeGrace)`, replace: `dayOfTs(runtime.timers.now() - (timeGrace % DAY))`, note: '寬限滿一日以上之部分被丟掉' },
    { id: 'T27', file: 'src/trades.mjs', find: `direction === 'buy' || t.direction === 'sell' ? t.direction : null`, replace: `t.direction`, note: '主動方不明者不歸null' },
    { id: 'T28', file: 'src/trades.mjs', edits: [[`chkFsResult(fsWriteBufferAtomic(fp, zlib.gzipSync(Buffer.from(csvOfTrades(rows), 'utf8'))), MSG_WRITE)`, `fs.mkdirSync(path.dirname(fp), { recursive: true })\n    fs.writeFileSync(fp, zlib.gzipSync(Buffer.from(csvOfTrades(rows), 'utf8')))`], [`import path from 'path'\n`, `import fs from 'fs'\nimport path from 'path'\n`]], note: '日檔直接寫入目標(非原子、不重試;上層資料夾照常建立)' },
    { id: 'T78', file: 'src/trades.mjs', find: `chkFsResult(fsWriteBufferAtomic(fp, zlib.gzipSync(Buffer.from(csvOfTrades(rows), 'utf8'))), MSG_WRITE)`, replace: `fsWriteBufferAtomic(fp, zlib.gzipSync(Buffer.from(csvOfTrades(rows), 'utf8')))`, note: '日檔寫入失敗不拋錯(列入saved)' },
    { id: 'T79', file: 'src/trades.mjs', find: `let id = String(t.trade_id) //與`, replace: `let id = t.trade_id //與`, note: '去重分數字與字串編號' },
    { id: 'T80', file: 'src/trades.mjs', find: `            if (typeof t.timestamp === 'string') { //`, replace: `            if (false) { //`, note: '成交時刻為數字字串照收' },
    { id: 'T90', file: 'src/trades.mjs', find: `res.trades.length > 0 && !res.trades.some(`, replace: `false && !res.trades.some(`, note: '全部之成交時刻皆不可用時當成無成交' },
    { id: 'T91', file: 'src/trades.mjs', find: `            last = Math.max(last, ts)\n`, replace: `            last = typeof t.timestamp === 'string' ? last : Math.max(last, ts)\n`, note: '續頁起點不計數字字串之時刻(改回舊寫法)' },
    { id: 'T92', file: 'src/trades.mjs', find: `if (fresh === 0 && last === cur) {`, replace: `if (fresh === 0) {`, note: '沒有新成交而起點有前進時不續頁' },
    { id: 'T93', file: 'src/trades.mjs', find: `if (res.trades.some((t) => tsOf(t) === null)) {`, replace: `if (false) {`, note: '含時刻不可用者說成同一時刻之成交過多(改回舊寫法)' },
    { id: 'T96', file: 'src/trades.mjs', find: `last = Math.max(last, ts)`, replace: `last = ts`, note: '續頁起點取最後一筆而非最大者' },
    { id: 'T97', file: 'src/trades.mjs', find: `ts < a || ts > endInc) {`, replace: `ts < a || (typeof t.timestamp === 'number' && ts > endInc)) {`, note: '區間外之字串時刻作為續頁起點(提前結束而漏)' },
    { id: 'T94', file: 'src/trades.mjs', find: `if (!hasSaved(fp, MSG_WRITE)) {`, replace: `if (!hasFile(fp, MSG_WRITE)) {`, note: '下載前不先判每日檔之位置為連結(改回舊寫法)' },
    { id: 'T95', file: 'src/trades.mjs', find: `if (hasSaved(fp, MSG_WRITE)) {`, replace: `if (hasFile(fp, MSG_WRITE)) {`, note: '輪到該日時不先判連結(改回舊寫法)' },
    { id: 'T98', file: 'src/trades.mjs', edits: [[`let count = readCount(rd.pick(['count', 'debug', 'funLog']), client.log)`, `let optDl = rd.pick(['count', 'debug', 'funLog'])`], [`t + DAY, { count }, getStart)`, `t + DAY, optDl, getStart)`]], note: 'count不於入口檢測(改回舊寫法: 全部略過時不警告)' },
    { id: 'T81', file: 'src/trades.mjs', find: `(v === '' ? null : req(v))`, replace: `(v === '' ? null : Number(v))`, note: '時刻以外之數值欄不檢測' },
    { id: 'T82', file: 'src/trades.mjs', find: `            chkTarget(fp, MSG_WRITE)\n`, replace: ``, note: 'saveTrades不先查檔案位置能否寫' },
    { id: 'T83', file: 'src/trades.mjs', find: `for (let day of days) { //先於`, replace: `for (let day of []) { //先於`, note: 'saveTrades不於下載前查全部日之檔案位置' },
    { id: 'T103', file: 'src/trades.mjs', find: `let fd = toAbsPath(fdTrades)`, replace: `let fd = fdTrades`, note: 'saveTrades之資料夾隨工作目錄改變' },
    { id: 'T104', file: 'src/trades.mjs', find: `        r.days++\n        let fp = fpOfDay(fd, day)`, replace: `        r.days++\n        let fp = fpOfDay(fdTrades, day)`, note: 'saveTrades輪到該日時之位置隨工作目錄改變' },
    { id: 'B01', file: 'src/toAbsPath.mjs', find: `reFull.test(f) ? f : p.resolve(f)`, replace: `p.isAbsolute(f) ? f : p.resolve(f)`, note: 'Windows只給根者不定案' },
    { id: 'B02', file: 'src/toAbsPath.mjs', find: `p.isAbsolute(f) ? f : \`\${p.resolve()}/\${f}\``, replace: `p.resolve(f)`, note: '其他平台以字面消去..' },
    { id: 'B03', file: 'src/toAbsPath.mjs', find: `reFull.test(f) ? f : p.resolve(f)`, replace: `p.resolve(f)`, note: 'Windows之完整路徑改寫其形式' },
    { id: 'B04', file: 'src/toAbsPath.mjs', find: `    catch (err) {\n        return f\n`, replace: `    catch (err) {\n        throw err\n`, note: '取不到工作目錄者拋錯' },
    { id: 'T84', file: 'src/trades.mjs', find: `    needPath('fdTrades', fdTrades)\n    if (!isday`, replace: `    needStr('fdTrades', fdTrades)\n    if (!isday`, note: 'saveTrades收純空白之資料夾' },
    { id: 'T85', file: 'src/trades.mjs', find: `    needPath('fdTrades', fdTrades)\n    let [a, b]`, replace: `    needStr('fdTrades', fdTrades)\n    let [a, b]`, note: 'readTrades收純空白之資料夾' },
    { id: 'T86', file: 'src/trades.mjs', find: `rd.pick(['count', 'debug', 'funLog'])`, replace: `{ count: rd.read('count'), debug: rd.debug, funLog: rd.funLog }`, note: 'saveTrades之count讀取拋錯時不警告' },
    { id: 'T87', file: 'src/trades.mjs', find: `let count = readCount(opt, client.log)`, replace: `let count = readCount(opt, null)`, note: 'downloadTrades不沿用建立時之debug、funLog' },
    { id: 'T88', file: 'src/trades.mjs', find: `'netFailTimes', 'count'], client.log)`, replace: `'netFailTimes', 'count'], null)`, note: 'saveTrades不沿用建立時之debug、funLog' },
    { id: 'T89', file: 'src/trades.mjs', find: `{ use: 'count' }, 'an integer between 0 and 4294967295')`, replace: `{ use: 'count' }, 'a non-negative integer')`, note: 'netFailTimes之警告不寫明上限' },
    { id: 'T29', file: 'src/trades.mjs', find: `let dayEnd = rd.strict(`, replace: `let dayEnd = rd.status('dayEnd') === 'unreadable' ? null : rd.strict(`, note: 'dayEnd讀取拋錯改用預設(V4鍵層)' },
    { id: 'T30', file: 'src/trades.mjs', find: `let rd = optReader('w-dwdata-deribit saveTrades', opt, ['dayEnd', 'timeGrace', 'netFailTimes', 'count'], client.log)\n`, replace: `let rd = optReader('w-dwdata-deribit saveTrades', opt, ['dayEnd', 'timeGrace', 'netFailTimes', 'count'], client.log)\n    if (rd.opt !== 'object') {\n        rd = optReader('w-dwdata-deribit saveTrades', {}, [])\n    }\n`, note: 'saveTrades之opt非一般物件時改用預設(V4)' },

    //供應範圍(isBeforeServed、outOfRange、getTradesStart、downloadTrades、saveTrades)
    { id: 'T40', file: 'src/trades.mjs', find: `start === null || ts < tsOfDay(dayOfTs(start))`, replace: `ts < tsOfDay(dayOfTs(start))`, note: '來源無任何成交不算早於供應範圍' },
    { id: 'T41', file: 'src/trades.mjs', find: `start === null || ts < tsOfDay(dayOfTs(start))`, replace: `start === null || ts < start`, note: '不以UTC日為單位(界線當日起點被拒)' },
    { id: 'T42', file: 'src/trades.mjs', find: `start === null || ts < tsOfDay(dayOfTs(start))`, replace: `start === null || ts <= tsOfDay(dayOfTs(start))`, note: '界線日起點算早於供應範圍' },
    { id: 'T43', file: 'src/trades.mjs', find: `e.kind = 'outOfRange'`, replace: `e.kind = 'out'`, note: 'outOfRange之kind' },
    { id: 'T44', file: 'src/trades.mjs', find: `    e.code = null\n    e.attempts = 0\n    return e`, replace: `    e.code = null\n    e.attempts = 1\n    return e`, note: 'outOfRange之attempts' },
    { id: 'T45', file: 'src/trades.mjs', find: `get the available start by getTradesStart')`, replace: `')`, note: 'outOfRange之訊息' },
    { id: 'T46', file: 'src/trades.mjs', find: `e.kind = 'outOfRange'\n    e.httpStatus = null`, replace: `e.kind = 'outOfRange'\n    e.httpStatus = 200`, note: 'outOfRange之httpStatus' },
    { id: 'T47', file: 'src/trades.mjs', find: `start_timestamp: 0, end_timestamp: runtime.timers.now()`, replace: `start_timestamp: 1, end_timestamp: runtime.timers.now()`, note: '查最早之起點非0' },
    { id: 'T48', file: 'src/trades.mjs', find: `count: 1, sorting: 'asc'`, replace: `count: 1, sorting: 'desc'`, note: '查最早取遞減(得最新一筆)' },
    { id: 'T49', file: 'src/trades.mjs', find: `count: 1, sorting: 'asc'`, replace: `count: 2, sorting: 'asc'`, note: '查最早取2筆' },
    { id: 'T50', file: 'src/trades.mjs', find: `end_timestamp: runtime.timers.now(), count: 1`, replace: `end_timestamp: runtime.timers.now() - DAY, count: 1`, note: '查最早之迄少一日' },
    { id: 'T51', file: 'src/trades.mjs', find: `    if (trades.length === 0) {\n        return null\n    }\n`, replace: `    if (trades.length === 0) {\n        return 0\n    }\n`, note: '來源無成交回0' },
    { id: 'T52', file: 'src/trades.mjs', find: `typeof ts !== 'number' || !iseint(ts, { use: 'timestamp' })`, replace: `!iseint(ts, { use: 'timestamp' })`, note: '最早成交之時刻收數字字串' },
    { id: 'T53', file: 'src/trades.mjs', find: `typeof ts !== 'number' || !iseint(ts, { use: 'timestamp' })`, replace: `typeof ts !== 'number'`, note: '最早成交之時刻收非整數與超界' },
    { id: 'T54', file: 'src/trades.mjs', find: `    needStr('currency', currency)\n    needStr('kind', kind)\n    let r = `, replace: `    needStr('kind', kind)\n    let r = `, note: 'getTradesStart不檢測currency' },
    { id: 'T55', file: 'src/trades.mjs', find: `if (!Array.isArray(trades)) {`, replace: `if (false) {`, note: 'getTradesStart回應缺trades不拋invalidResponse' },
    { id: 'T56', file: 'src/trades.mjs', find: `let nextDay = tsOfDay(dayOfTs(a)) + DAY`, replace: `let nextDay = a + DAY`, note: '以tStart起24小時代替當日' },
    { id: 'T57', file: 'src/trades.mjs', find: `out[0].timestamp < nextDay`, replace: `out[0].timestamp <= nextDay`, note: '次日00:00之首筆算當日' },
    { id: 'T58', file: 'src/trades.mjs', find: `if (pages === 1 && !(out.length > 0`, replace: `if (!(out.length > 0`, note: '各頁皆判(多查最早)' },
    { id: 'T59', file: 'src/trades.mjs', find: `if (pages === 1 && !(out.length > 0 && out[0].timestamp < nextDay)) {`, replace: `if (pages === 1 && out.length > 0 && !(out[0].timestamp < nextDay)) {`, note: '首頁無有效成交時不查最早' },
    { id: 'T60', file: 'src/trades.mjs', find: `if (isBeforeServed(a, await startOfSource())) {`, replace: `if (false) {`, note: 'downloadTrades不拒早於供應範圍' },
    { id: 'T61', file: 'src/trades.mjs', find: `let startOfSource = getStart || (() => getTradesStart(client, host, currency, kind))`, replace: `let startOfSource = () => getTradesStart(client, host, currency, kind)`, note: '不共用saveTrades之查詢結果(重複查)' },
    { id: 'T62', file: 'src/trades.mjs', find: `if (pages === 1 && !(out.length > 0 && out[0].timestamp < nextDay)) {`, replace: `if (!res.has_more && !(out.length > 0 && out[0].timestamp < nextDay)) {`, note: '抓完各頁才判' },
    { id: 'T63', file: 'src/trades.mjs', find: `if (start !== undefined && isBeforeServed(t, start)) {`, replace: `if (false) {`, note: '已知早於供應範圍之日仍送請求' },
    { id: 'T64', file: 'src/trades.mjs', find: `if (start === undefined) {`, replace: `if (true) {`, note: '每次回空皆重查最早' },
    { id: 'T65', file: 'src/trades.mjs', find: `if (d.trades.length === 0 && start >= t) {`, replace: `if (false) {`, note: '界線當日回空寫成0筆檔' },
    { id: 'T66', file: 'src/trades.mjs', find: `d.trades.length === 0 && start >= t`, replace: `d.trades.length === 0 && start > t`, note: '最早成交恰在00:00而回空寫成0筆檔' },
    { id: 'T67', file: 'src/trades.mjs', find: `if (d.trades.length === 0 && start >= t) {`, replace: `if (start >= t) {`, note: '界線當日有成交仍判outOfRange' },
    { id: 'T68', file: 'src/trades.mjs', find: `t + DAY, { count }, getStart)`, replace: `t + DAY, { count })`, note: 'saveTrades不把查詢結果給downloadTrades' },
    { id: 'T69', file: 'src/trades.mjs', find: `r.failed.push({ day, kind: 'outOfRange', httpStatus: null, attempts: 0 })`, replace: `r.failed.push({ day, kind: 'outOfRange', httpStatus: 200, attempts: 0 })`, note: '免請求之outOfRange列入之欄' },
    { id: 'T70', file: 'src/trades.mjs', find: `trace('day', { day, state: 'failed', n: null, kind: 'outOfRange' })`, replace: `0`, note: '免請求之outOfRange不送觀察事件' },
    { id: 'T71', file: 'src/trades.mjs', find: `kind: 'outOfRange' })\n            }\n            continue\n`, replace: `kind: 'outOfRange' })\n            }\n`, note: '列入後仍下載' },

    //DB-D1、DB-D2
    { id: 'T77', file: 'src/trades.mjs', find: `!iseint(ts, { use: 'timestamp' })`, replace: `!iseint(ts)`, note: '時刻超出毫秒時間戳之年份範圍照收' },
    { id: 'T72', file: 'src/trades.mjs', find: `if (!isday(day)) {`, replace: `if (false) {`, note: '不存在之到期日溢位成另一日' },
    { id: 'T73', file: 'src/trades.mjs', find: `\${m[2].padStart(2, '0')}\``, replace: `\${m[2]}\``, note: '個位數之日被拒' },
    { id: 'T74', file: 'src/trades.mjs', find: `String(MONTHS[m[3]] + 1)`, replace: `String(MONTHS[m[3]] + 2)`, note: '到期月之換算' },
    { id: 'T75', file: 'src/trades.mjs', find: `ts: req(p[0]),`, replace: `ts: num(p[0]),`, note: '時刻欄為空仍收' },
    { id: 'T76', file: 'src/trades.mjs', find: `if (!isenum(v)) {`, replace: `if (Number.isNaN(Number(v))) {`, note: '數值欄為純空白、Infinity或十六進位照收' },

    //aggregate.mjs
    { id: 'A01', file: 'src/aggregate.mjs', find: `x >= edges[k]`, replace: `x > edges[k]`, note: '恰在界上歸較低之級' },
    { id: 'A02', file: 'src/aggregate.mjs', find: `!(dte >= 0)`, replace: `!(dte > 0)`, note: '到期當刻不入格' },
    { id: 'A03', file: 'src/aggregate.mjs', find: `Math.max(dte, cfg.minDte)`, replace: `Math.min(dte, cfg.minDte)`, note: '距到期日數之下限' },
    { id: 'A04', file: 'src/aggregate.mjs', find: `(cfg.priceInCoin ? t.index : 1)`, replace: `(cfg.priceInCoin ? 1 : t.index)`, note: '權利金之幣別換算反向' },
    { id: 'A05', file: 'src/aggregate.mjs', find: `if (isPos(t.iv)) {`, replace: `if (t.iv >= 0) {`, note: '無iv者入加權' },
    { id: 'A06', file: 'src/aggregate.mjs', find: `(isPos(t.price) ? t.price : 0)`, replace: `t.price`, note: '價非正者不歸0' },
    { id: 'A07', file: 'src/aggregate.mjs', find: `if (!isPos(t.iv)) {`, replace: `if (false) {`, note: `'std'不要求iv` },
    { id: 'A20', file: 'src/aggregate.mjs', find: `let isPos = (v) => Number.isFinite(v) && v > 0`, replace: `let isPos = (v) => v > 0`, note: '數字字串與Infinity當作有值' },
    { id: 'A21', file: 'src/aggregate.mjs', find: `!Number.isFinite(t.ts) || `, replace: ``, note: 'ts非有限數字照收' },
    { id: 'A22', file: 'src/aggregate.mjs', find: `!isPos(t.amount)`, replace: `!(t.amount > 0)`, note: 'amount收數字字串(字串串接)' },
    { id: 'A23', file: 'src/aggregate.mjs', find: `!isPos(t.index)`, replace: `!(t.index > 0)`, note: 'index收數字字串' },
    { id: 'A24', file: 'src/aggregate.mjs', find: `if (!isPlainObj(cells)) {`, replace: `if (!cells || typeof cells !== 'object' || Array.isArray(cells)) {`, note: '收Map、Date、類別實例' },
    { id: 'A25', file: 'src/aggregate.mjs', find: `Number.isFinite(v) && v > 0`, replace: `Number.isFinite(v) && v >= 0`, note: '0視為有值' },
    { id: 'A26', file: 'src/aggregate.mjs', find: `!(ins.strike > 0)`, replace: `!(ins.strike >= 0)`, note: '履約價0照歸格' },
    { id: 'A27', file: 'src/aggregate.mjs', find: `!(ins.strike > 0)`, replace: `!(ins.strike > 1)`, note: '小於1之履約價不歸格' },
    { id: 'A28', file: 'src/aggregate.mjs', find: `m = m === 0 ? 0 : m / `, replace: `m = m / `, note: 'std之分母下溢為0時價平歸最低級' },
    { id: 'A29', file: 'src/aggregate.mjs', find: `[0, 1, 2, 3].some((i) => !Number.isFinite(c[i]))`, replace: `c.length < 4 || !c.slice(0, 4).every((x) => Number.isFinite(x))`, note: '格之值有空洞者照收' },
    { id: 'A08', file: 'src/aggregate.mjs', find: `t === 'P' && (m === 1 || m === 2) && mid(d))) - iv(`, replace: `t === 'P' && (m === 1 || m === 2) && mid(d))) + iv(`, note: '偏斜之號' },
    { id: 'A09', file: 'src/aggregate.mjs', find: `let div = (a, b) => (b > 0 ? a / b : NaN)`, replace: `let div = (a, b) => (b >= 0 ? a / b : NaN)`, note: '分母為0不為NaN' },
    { id: 'A10', file: 'src/aggregate.mjs', find: `!KEY_REG.test(key) || `, replace: ``, note: '格之鍵不檢測' },
    { id: 'A11', file: 'src/aggregate.mjs', find: `rd.strictEnum('moneyness', 'pct', ['pct', 'std'], 'one of pct, std')`, replace: `rd.strict('moneyness', 'pct', (v) => true, 'one of pct, std')`, note: 'moneyness不檢測' },
    { id: 'A12', file: 'src/aggregate.mjs', find: `rd.strictBol('priceInCoin', true)`, replace: `rd.strict('priceInCoin', true, (v) => true, 'a boolean')`, note: 'priceInCoin不檢測' },
    { id: 'A13', file: 'src/aggregate.mjs', find: `rd.strictNum('minDte', 1 / 24,`, replace: `rd.strictNum('minDte', 1 / 1440,`, note: '預設距到期日數下限' },
    { id: 'A16', file: 'src/aggregate.mjs', find: `let moneyness = rd.strictEnum(`, replace: `let moneyness = rd.status('moneyness') === 'unreadable' ? 'pct' : rd.strictEnum(`, note: 'moneyness讀取拋錯改用預設(V4鍵層)' },
    { id: 'A17', file: 'src/aggregate.mjs', find: `let priceInCoin = rd.strictBol(`, replace: `let priceInCoin = rd.status('priceInCoin') === 'unreadable' ? true : rd.strictBol(`, note: 'priceInCoin讀取拋錯改用預設(V4鍵層)' },
    { id: 'A18', file: 'src/aggregate.mjs', find: `let minDte = rd.strictNum(`, replace: `let minDte = rd.status('minDte') === 'unreadable' ? 1 / 24 : rd.strictNum(`, note: 'minDte讀取拋錯改用預設(V4鍵層)' },
    { id: 'A19', file: 'src/aggregate.mjs', find: `let rd = getOptReader('w-dwdata-deribit aggregateTrades', opt, { keys: ['moneyness', 'priceInCoin', 'minDte'] })\n`, replace: `let rd = getOptReader('w-dwdata-deribit aggregateTrades', opt, { keys: ['moneyness', 'priceInCoin', 'minDte'] })\n    if (rd.opt !== 'object') {\n        rd = getOptReader('w-dwdata-deribit aggregateTrades', {})\n    }\n`, note: 'opt非一般物件時改用預設(V4)' },
    { id: 'A30', file: 'src/aggregate.mjs', find: `1 / 24, { gt: 0 },`, replace: `1 / 24, { min: 0 },`, note: 'minDte收0' },
    { id: 'A14', file: 'src/aggregate.mjs', find: `(d === 1 || d === 2))) - iv(`, replace: `(d === 1 || d === 2))) + iv(`, note: '期限結構之號' },
    { id: 'A15', file: 'src/aggregate.mjs', find: `t === 'P' && m <= 2)[0]`, replace: `t === 'P' && m <= 1)[0]`, note: '價外賣權之級界' },

    //volIndex.mjs
    { id: 'V01', file: 'src/volIndex.mjs', find: `next >= end`, replace: `false`, note: 'continuation不前進時不停止' },
    { id: 'V02', file: 'src/volIndex.mjs', find: `p[0] >= a && p[0] < b`, replace: `p[0] >= a`, note: '不濾迄點與其後之點' },
    { id: 'V03', file: 'src/volIndex.mjs', find: `p[0] >= a && p[0] < b`, replace: `p[0] < b`, note: '不濾起點之前之點' },
    { id: 'V09', file: 'src/volIndex.mjs', find: `p[0] >= a && p[0] < b`, replace: `p[0] > a && p[0] < b`, note: '恰在起點之點不入' },
    { id: 'V10', file: 'src/volIndex.mjs', find: `p[0] >= a && p[0] < b`, replace: `p[0] >= a && p[0] <= b`, note: '改回含迄點(兩端皆含)' },
    { id: 'V11', file: 'src/volIndex.mjs', find: `p[0] >= a && p[0] < b`, replace: `p[0] >= a && p[0] < b - 1`, note: '迄點前1毫秒之點不入' },
    { id: 'V12', file: 'src/volIndex.mjs', find: `end_timestamp: end, resolution`, replace: `end_timestamp: end - 1, resolution`, note: '送交易所之迄少1毫秒(第1頁之請求不符)' },
    { id: 'V04', file: 'src/volIndex.mjs', find: `.sort((p, q) => p[0] - q[0])`, replace: ``, note: '不排序' },
    { id: 'V05', file: 'src/volIndex.mjs', find: `pts.set(p[0], p)`, replace: `pts.set(p[0] + pts.size / 1000, p)`, note: '不依時刻去重' },
    { id: 'V06', file: 'src/volIndex.mjs', find: `'resolution', 3600,`, replace: `'resolution', 60,`, note: '預設解析度' },
    { id: 'V07', file: 'src/volIndex.mjs', find: `v === '1D' || iseint`, replace: `iseint`, note: '1D解析度不被接受' },
    { id: 'V08', file: 'src/volIndex.mjs', find: `end = next`, replace: `end = next - 1`, note: '續頁之迄少1毫秒' },
    { id: 'V13', file: 'src/volIndex.mjs', find: `let v = rd.strict(`, replace: `let v = rd.status('resolution') === 'unreadable' ? 3600 : rd.strict(`, note: 'resolution讀取拋錯改用預設(V4鍵層)' },
    { id: 'V14', file: 'src/volIndex.mjs', find: `let rd = getOptReader('w-dwdata-deribit downloadVolIndex', opt, { keys: ['resolution'] })\n`, replace: `let rd = getOptReader('w-dwdata-deribit downloadVolIndex', opt, { keys: ['resolution'] })\n    if (rd.opt !== 'object') {\n        rd = getOptReader('w-dwdata-deribit downloadVolIndex', {})\n    }\n`, note: 'downloadVolIndex之opt非一般物件時改用預設(V4)' },
    { id: 'V15', file: 'src/volIndex.mjs', find: `chkFsResult(fsWriteTextAtomic(fpAbs, text), MSG_WRITE)`, replace: `fsWriteTextAtomic(fpAbs, text)`, note: '波動指數檔寫入失敗不拋錯(回傳成功)' },
    { id: 'V16', file: 'src/volIndex.mjs', edits: [[`chkFsResult(fsWriteTextAtomic(fpAbs, text), MSG_WRITE)`, `fs.mkdirSync(path.dirname(fpAbs), { recursive: true })\n    fs.writeFileSync(fpAbs, text)`], [`import chkFsResult from 'wsemi/src/chkFsResult.mjs'\n`, `import fs from 'fs'\nimport path from 'path'\nimport chkFsResult from 'wsemi/src/chkFsResult.mjs'\n`]], note: '波動指數檔直接寫入目標(非原子、不重試;上層資料夾照常建立)' },
    { id: 'V17', file: 'src/volIndex.mjs', find: `Number.isFinite(p[0]) && `, replace: ``, note: '點之時刻為數字字串照收' },
    { id: 'V18', file: 'src/volIndex.mjs', find: `if (!isenum(continuation)) {`, replace: `if (false) {`, note: 'continuation非有限數字不拋' },
    { id: 'V19', file: 'src/volIndex.mjs', find: `next === 0 || `, replace: ``, note: 'continuation為0仍續頁' },
    { id: 'V20', file: 'src/volIndex.mjs', find: `    chkTarget(fp, MSG_WRITE)\n`, replace: ``, note: 'saveVolIndex不先查檔案位置能否寫' },
    { id: 'V27', file: 'src/volIndex.mjs', find: `fsWriteTextAtomic(fpAbs, text)`, replace: `fsWriteTextAtomic(fp, text)`, note: 'saveVolIndex以寫檔當下之工作目錄寫檔' },
    { id: 'V28', file: 'src/volIndex.mjs', edits: [[`    let fpAbs = toAbsPath(fp) //`, `    //`], [`    let text = ['ts`, `    let fpAbs = toAbsPath(fp)\n    let text = ['ts`]], note: 'saveVolIndex於下載後才定案輸出位置' },
    { id: 'V21', file: 'src/volIndex.mjs', find: `needPath('fp', fp)`, replace: `needStr('fp', fp)`, note: 'saveVolIndex收純空白之路徑' },
    { id: 'V22', file: 'src/volIndex.mjs', find: `let next = toNum(continuation)`, replace: `let next = continuation`, note: 'continuation以字典序比較' },
    { id: 'V23', file: 'src/volIndex.mjs', find: `data.length > 0 && !data.some(`, replace: `false && !data.some(`, note: '全部之點時刻皆不可用時當成無資料' },
    { id: 'V24', file: 'src/volIndex.mjs', find: `data.some((p) => Array.isArray(p) && Number.isFinite(p[0]))`, replace: `data.some((p) => Array.isArray(p) && p[0] >= a && p[0] < b)`, note: '點皆在範圍外時誤判為格式不符' },
    { id: 'V25', file: 'src/volIndex.mjs', find: `if (continuation === undefined || continuation === null) {`, replace: `if (continuation === undefined || continuation === null || data.length === 0) {`, note: '資料為空時不驗continuation(改回舊寫法)' },
    { id: 'V26', file: 'src/volIndex.mjs', find: `if (data.length === 0 || next === 0 || `, replace: `if (next === 0 || `, note: '資料為空仍續頁' },

    //WDwdataDeribit.mjs
    { id: 'W01', file: 'src/WDwdataDeribit.mjs', find: `complete: r.missingDays.length === 0`, replace: `complete: true`, note: '缺日不標不完整' },
    { id: 'W02', file: 'src/WDwdataDeribit.mjs', find: `downloadVolIndex(client, hostLive,`, replace: `downloadVolIndex(client, hostHistory,`, note: '波動指數走歷史主機' },
    { id: 'W03', file: 'src/WDwdataDeribit.mjs', find: `saveTrades(client, hostHistory,`, replace: `saveTrades(client, hostLive,`, note: '逐筆成交之存檔走即時主機' },
    { id: 'W04', file: 'src/WDwdataDeribit.mjs', find: `readCfg(optAgg)`, replace: `readCfg({})`, note: '口徑選項不透傳' },
    { id: 'W05', file: 'src/WDwdataDeribit.mjs', find: `downloadTrades(client, hostHistory,`, replace: `downloadTrades(client, hostLive,`, note: '逐筆成交之下載走即時主機' },
    { id: 'W06', file: 'src/WDwdataDeribit.mjs', find: `saveVolIndex(client, hostLive,`, replace: `saveVolIndex(client, hostHistory,`, note: '波動指數之存檔走歷史主機' },
    { id: 'W09', file: 'src/WDwdataDeribit.mjs', find: `getTradesStart(client, hostHistory,`, replace: `getTradesStart(client, hostLive,`, note: '查最早成交走即時主機' },
    { id: 'W10', file: 'src/WDwdataDeribit.mjs', find: `        let cfg = readCfg(optAgg)\n        let r = readTrades(fdTrades, tStart, tEnd)\n`, replace: `        let r = readTrades(fdTrades, tStart, tEnd)\n        let cfg = readCfg(optAgg)\n`, note: 'summarizeRange先讀檔才檢查口徑選項' },
    { id: 'W11', file: 'src/WDwdataDeribit.mjs', find: `makeClient(rd.pick(keys))`, replace: `makeClient(opt)`, note: '請求端再讀一次原opt' },
    { id: 'W12', file: 'src/WDwdataDeribit.mjs', find: `        needRange('tStart', tStart, 'tEnd', tEnd)\n`, replace: ``, note: 'summarizeRange之口徑選項先於起訖檢查' },

    { id: 'W07', file: 'src/WDwdataDeribit.mjs', find: `    rejectProxy(rd)\n`, replace: ``, note: '拿掉opt.proxy之拒' },
    { id: 'W08', file: 'src/WDwdataDeribit.mjs', find: `let rd = getOptReader('w-dwdata-deribit', opt, { keys: ['hostHistory', 'hostLive', 'proxy', ...keys] })\n`, replace: `let rd = getOptReader('w-dwdata-deribit', opt, { keys: ['hostHistory', 'hostLive', 'proxy', ...keys] })\n    if (rd.opt !== 'object') {\n        rd = getOptReader('w-dwdata-deribit', {})\n    }\n`, note: '下載器之opt非一般物件時改用預設主機(V4)' },

    //files.mjs
    { id: 'F01', file: 'src/files.mjs', find: `if (!st.isDirectory()) {`, replace: `if (false) {`, note: '上層為檔案者視為不存在' },
    { id: 'F02', file: 'src/files.mjs', find: `if (st.isDirectory()) {`, replace: `if (false) {`, note: '位置為資料夾者視為已有檔' },
    { id: 'F03', file: 'src/files.mjs', find: `/(^([A-Za-z]:)?|[\\\\/])\\.{0,2}$/.test(fp) || `, replace: ``, note: '以分隔字元結尾之路徑不先拒收' },
    { id: 'F04', file: 'src/files.mjs', find: ` || chkPath(path.resolve(fp), 'fp', { winName: true }) !== ''`, replace: ``, note: 'Windows上不得建立之名稱不先拒收' },
    { id: 'F05', file: 'src/files.mjs', find: `kind === 'folder' ? 'EISDIR' : 'EINVAL'`, replace: `'EISDIR'`, note: '連結之錯誤碼' },
    { id: 'F06', file: 'src/files.mjs', find: `throw Object.assign(new Error(msg), { code: err.code })`, replace: `throw err`, note: '原生錯誤(訊息帶路徑)外傳' },
    { id: 'F07', file: 'src/files.mjs', find: `    if (kind === 'none') {\n        chkParent(fp, msg, true)\n    }\n`, replace: `    if (kind === 'none') {\n        return\n    }\n`, note: '寫檔前不查上層是否為檔案' },
    { id: 'F08', file: 'src/files.mjs', find: `        chkParent(fp, msg)\n        return false`, replace: `        return false`, note: '上層為檔案者列為缺日' },
    { id: 'F09', file: 'src/files.mjs', find: `if (st === undefined && toWrite && chkFsResult(fsGetEntryKind(p), msg) === 'link') {`, replace: `if (false) {`, note: '上層為懸空之連結不先拒(改回舊寫法)' },
    { id: 'F10', file: 'src/files.mjs', find: `if (fsGetEntryKind(fp, { followLink: true }).success !== 'file') {`, replace: `if (false) {`, note: '指向資料夾、循環之連結視為已有檔' },
    { id: 'F11', file: 'src/files.mjs', find: `if (fsGetEntryKind(fp, { followLink: true }).success !== 'file') {`, replace: `if (true) {`, note: '指向檔案之連結不視為已有檔' },
    { id: 'F12', file: 'src/files.mjs', find: `if (st === undefined && toWrite && `, replace: `if (st === undefined && `, note: '讀取時上層為懸空之連結不算缺日' },
    { id: 'F13', file: 'src/files.mjs', find: `throw genErr('ENOENT', msg)`, replace: `throw new Error(msg)`, note: '上層為懸空連結之錯誤碼' },

    //opts.mjs
    { id: 'O01', file: 'src/opts.mjs', find: `if (rd.status('proxy') !== 'absent') {`, replace: `if (rd.read('proxy')) {`, note: '假值與讀取拋錯之opt.proxy不拒' },
    { id: 'O09', file: 'src/opts.mjs', find: `if (rd.status('proxy') !== 'absent') {`, replace: `if (typeof rd.read('proxy') === 'object' && rd.read('proxy') !== null) {`, note: '只拒物件之opt.proxy' },
    { id: 'O10', file: 'src/opts.mjs', find: `if (rd.status('proxy') !== 'absent') {`, replace: `if (rd.read('proxy') !== undefined) {`, note: 'opt.proxy為null亦拒(讀取拋錯不拒)' },
    { id: 'O12', file: 'src/opts.mjs', find: `if (rd.status('proxy') !== 'absent') {`, replace: `if (rd.status('proxy') === 'given') {`, note: '讀取拋錯之opt.proxy不拒(V4鍵層)' },
    { id: 'O11', file: 'src/opts.mjs', find: `use NODE_USE_ENV_PROXY=1 with HTTPS_PROXY')`, replace: `use NODE_USE_ENV_PROXY=1 with HTTPS_PROXY: ' + String(rd.read('proxy')))`, note: '拒絕之訊息帶輸入值' },
    { id: 'O13', file: 'src/opts.mjs', find: `let v = rd.strict(key, null,`, replace: `let v = rd.status(key) === 'unreadable' ? null : rd.strict(key, null,`, note: '主機讀取拋錯改用預設(V4鍵層)' },
    { id: 'O14', file: 'src/opts.mjs', find: `return v === null ? def : parseHost(v)`, replace: `return v === null ? def : v`, note: '主機不去除尾端斜線(通過檢測後不再解析)' },
    { id: 'O15', file: 'src/opts.mjs', find: `else if (s === 'unreadable') {`, replace: `else if (false) {`, note: '讀取拋錯之鍵交下層時視為未給(不警告)' },
    { id: 'O16', file: 'src/opts.mjs', find: `if (msg !== '') {`, replace: `if (false) {`, note: '路徑不拒收純空白' },
    { id: 'O17', file: 'src/opts.mjs', find: `chkPath(v, name, { nonBlank: true, wellFormed: true })`, replace: `(v.trim() === '' ? chkPath(v, name, { nonBlank: true, wellFormed: true }) : '')`, note: '路徑不拒收純空白之段' },
    { id: 'O19', file: 'src/opts.mjs', find: `{ nonBlank: true, wellFormed: true }`, replace: `{ nonBlank: true }`, note: '路徑不拒收孤立之代理碼元' },
    { id: 'O18', file: 'src/opts.mjs', find: `            Object.defineProperty(init, k, { value: rd.read(k), writable: true, enumerable: true, configurable: true })\n`, replace: `            init[k] = rd.read(k)\n`, note: '轉交之選項以指定寫入(改回舊寫法)' },
    { id: 'O02', file: 'src/opts.mjs', find: `u.username !== '' || u.password !== '' || `, replace: ``, note: '主機網址可帶帳密' },
    { id: 'O03', file: 'src/opts.mjs', find: ` || u.search !== '' || u.hash !== ''`, replace: ``, note: '主機網址可帶查詢與片段' },
    { id: 'O04', file: 'src/opts.mjs', find: `(u.protocol !== 'http:' && u.protocol !== 'https:') || `, replace: ``, note: '主機網址不限http(s)' },
    { id: 'O06', file: 'src/opts.mjs', find: `.replace(/\\/+$/, '')`, replace: ``, note: '主機之尾端斜線不去除' },
    { id: 'O07', file: 'src/opts.mjs', find: `if (!(b > a)) {`, replace: `if (!(b >= a)) {`, note: '起訖相等不拋' },
    { id: 'O08', file: 'src/opts.mjs', find: `return n === 0 ? 0 : n`, replace: `return n`, note: '-0不歸0' },
]


let argOf = (k) => {
    let i = process.argv.indexOf(k)
    return i >= 0 ? process.argv[i + 1] : undefined
}

let out = argOf('--out')
if (!out) {
    console.log('usage: node test/tools/mutants.mjs --out <輸出資料夾(須在套件樹下)> [--only <id,id,...>]')
    process.exit(2)
}
out = path.resolve(out)
if (!out.startsWith(ROOT + path.sep) || !fs.existsSync(MOCHA)) {
    console.log('輸出資料夾須在套件之樹下, 且已安裝mocha')
    process.exit(2)
}
let only = argOf('--only') ? new Set(argOf('--only').split(',')) : null
let mirror = path.join(out, 'mirror')
fs.rmSync(mirror, { recursive: true, force: true })
fs.mkdirSync(mirror, { recursive: true })
for (let n of ['src', 'test', 'package.json']) {
    fs.cpSync(path.join(ROOT, n), path.join(mirror, n), { recursive: true, filter: (s) => !s.includes(`${path.sep}_tmp`) })
}
console.log(`mirror ${path.relative(ROOT, mirror)}`)

//run, 於鏡像跑全部測試, 回 { code, passing, failing }; 限記憶體1GB與120秒(全套平時數秒), 免失敗案留下之工作使行程不結束
//bail: 首個失敗案即結束, 用於失敗後仍有下載在背景續跑而行程不結束之變異
let run = (bail = false) => {
    let args = ['--max-old-space-size=1024', MOCHA, '--no-parallel', 'test/*.test.mjs', '--timeout', '20000', ...(bail ? ['--bail', '--exit'] : [])]
    let r = spawnSync(process.execPath, args, { cwd: mirror, encoding: 'utf8', windowsHide: true, timeout: 120000 })
    let txt = `${r.stdout || ''}\n${r.stderr || ''}`
    let p = /(\d+) passing/.exec(txt)
    let f = /(\d+) failing/.exec(txt)
    return { code: r.status, passing: p ? Number(p[1]) : 0, failing: f ? Number(f[1]) : 0 }
}

let base = run()
console.log(`baseline: code=${base.code} passing=${base.passing} failing=${base.failing}`)
if (base.code !== 0 || base.failing !== 0 || base.passing === 0) {
    console.log('baseline不全綠, 中止')
    process.exit(1)
}

let res = []
for (let m of M) {
    if (only && !only.has(m.id)) {
        continue
    }
    let fp = path.join(mirror, m.file)
    let orig = fs.readFileSync(fp, 'utf8')
    let crlf = orig.includes('\r\n')
    let eol = (s) => (crlf ? s.replace(/\n/g, '\r\n') : s)
    let edits = (m.edits || [[m.find, m.replace]]).map(([a, b]) => [eol(a), eol(b)])
    let counts = edits.map(([a]) => orig.split(a).length - 1)
    if (counts.some((n) => n !== 1)) {
        res.push({ id: m.id, status: 'ANCHOR-FAIL', note: `${m.note} (錨點出現${counts.join('、')}次)` })
        console.log(`${m.id} ANCHOR-FAIL x${counts.join(',')} ${m.note}`)
        continue
    }
    fs.writeFileSync(fp, edits.reduce((s, [a, b]) => s.replace(a, () => b), orig), 'utf8')
    let r = run(m.bail)
    fs.writeFileSync(fp, orig, 'utf8')
    let status = r.passing + r.failing === 0 ? 'UNDECIDED' : r.code !== 0 ? 'KILLED' : 'SURVIVED'
    res.push({ id: m.id, status, note: m.note, passing: r.passing, failing: r.failing })
    console.log(`${m.id} ${status} (passing ${r.passing}, failing ${r.failing}) ${m.note}`)
}

let cnt = (s) => res.filter((x) => x.status === s).length
console.log(`== 變異 ${res.length} 項: KILLED ${cnt('KILLED')}, SURVIVED ${cnt('SURVIVED')}, UNDECIDED ${cnt('UNDECIDED')}, ANCHOR-FAIL ${cnt('ANCHOR-FAIL')}`)
fs.writeFileSync(path.join(out, 'mutants.result.json'), JSON.stringify(res, null, 2), 'utf8')
process.exit(res.every((x) => x.status === 'KILLED') ? 0 : 1)
