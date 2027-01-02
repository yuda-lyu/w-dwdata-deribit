# w-dwdata-deribit
A download tool for Deribit public market data (no API key needed): per-day files of option trades, cells and daily summary quantities aggregated from the trades, and the volatility index.

![language](https://img.shields.io/badge/language-JavaScript-orange.svg) 
[![npm version](http://img.shields.io/npm/v/w-dwdata-deribit.svg?style=flat)](https://npmjs.org/package/w-dwdata-deribit) 
[![license](https://img.shields.io/npm/l/w-dwdata-deribit.svg?style=flat)](https://npmjs.org/package/w-dwdata-deribit) 
[![npm download](https://img.shields.io/npm/dt/w-dwdata-deribit.svg)](https://npmjs.org/package/w-dwdata-deribit) 
[![npm download](https://img.shields.io/npm/dm/w-dwdata-deribit.svg)](https://npmjs.org/package/w-dwdata-deribit) 
[![jsdelivr download](https://img.shields.io/jsdelivr/npm/hm/w-dwdata-deribit.svg)](https://www.jsdelivr.com/package/npm/w-dwdata-deribit)

## 定位
Deribit公開行情之下載、落檔與選擇權成交彙整工具

## 何時用 / 不適用
- 適用:把 Deribit 之選擇權逐筆成交依 UTC 日下載存檔,已有檔之日不重抓(`saveTrades`、`readTrades`);交易所只供應最近約 2 年,見〈History range〉.
- 適用:把逐筆成交彙整為格(買賣權、主動買賣、價性、距到期日數)與每日基本量,如賣權口數比、偏斜、價平隱含波動率,日界可自訂(`aggregateTrades`、`summarizeCells`、`summarizeRange`).
- 適用:下載隱含波動指數(DVOL),或存成單一 CSV(`downloadVolIndex`、`saveVolIndex`).
- 不適用:需金鑰之端點與下單.
- 不適用:當下之鏈快照(未平倉量等)與定時同步任務(以排程自行呼叫 `saveTrades`).
- 不適用:幣安之 K 線與資金費率等行情,請用 `w-dwdata-binance`.

## API 一覽
<!-- wpt:api:start files=WDwdataDeribit.mjs -->

| 名稱 | 參數 | 說明 |
| --- | --- | --- |
| WDwdataDeribit | [opt], [opt.hostHistory], [opt.hostLive], [opt.minGapMs], [opt.retryTimes], [opt.timeRetry], [opt.timeRetryMax], [opt.timeRequest], [opt.onTrace], [opt.debug], [opt.funLog] | 建立Deribit公開行情之下載器(不需金鑰，只送公開之查詢參數)：選擇權逐筆成交之每日檔、彙整為格與每日基本量、隱含波動指數。 |

<!-- wpt:api:end -->

## Installation

### Using npm(ES6 module):
```alias
npm i w-dwdata-deribit
```

#### Example:
> **Link:** [[dev source code](https://github.com/yuda-lyu/w-dwdata-deribit/blob/master/g-ETH.mjs)]
```alias
import WDwdataDeribit from 'w-dwdata-deribit'

async function test() {

    //wdd
    let wdd = WDwdataDeribit()

    //下載ETH選擇權之逐筆成交至每日檔(UTC日, 已有檔之日不重抓); 歷史主機只供應最近約2年, 故取近期之日(見〈History range〉)
    let day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10) //現在之前第n日(UTC)
    let r = await wdd.saveTrades('ETH', 'option', './data/ETH/option', day(3), { dayEnd: day(2) })
    console.log(r.saved.map((v) => [v.day, v.n]))

    //以使用端之日界取用(此例為台北時間之一日 = [前一UTC日16:00Z, 當日16:00Z)): 讀檔 → 格 → 每日基本量
    let tStart = Date.parse(`${day(3)}T16:00:00Z`)
    let s = wdd.summarizeRange('./data/ETH/option', tStart, tStart + 86400000)
    console.log(s.complete, s.n, s.summary.pcr)

}
test()
```

## 用法
以不連網之函數示範;下列成交為示意值,實際成交取自 `saveTrades` 存檔後之 `readTrades`.

```alias
import WDwdataDeribit from 'w-dwdata-deribit/src/WDwdataDeribit.mjs'

let wdd = WDwdataDeribit()

//解析選擇權合約名
console.log(wdd.parseInstrument('ETH-29MAR24-3000-P'))
// => { base: 'ETH', expiry: 1711699200000, strike: 3000, type: 'P' }

//逐筆成交 → 格
let ts = Date.parse('2024-03-01T00:00:00Z')
let trades = [
    { ts, name: 'ETH-29MAR24-3000-P', dir: 'buy', amount: 3, price: 0.05, iv: 70, index: 3000 },
    { ts, name: 'ETH-29MAR24-3000-C', dir: 'sell', amount: 1, price: 0.06, iv: 60, index: 3000 },
]
let g = wdd.aggregateTrades(trades)
console.log(g.n, g.skipped, Object.keys(g.cells))
// => 2 0 [ 'PB|4|4', 'CS|4|4' ]

//格 → 每日基本量(總口數、賣權口數比、價平隱含波動率)
let s = wdd.summarizeCells(g.cells)
console.log(s.total, s.pcr, s.atmIv)
// => 4 0.75 67.5

//下載至每日檔, 再以台北日界取用(需連網; 歷史主機只供應最近約2年, 見〈History range〉):
//let day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10) //現在之前第n日(UTC)
//await wdd.saveTrades('ETH', 'option', './data/ETH/option', day(3), { dayEnd: day(2) })
//let r = wdd.summarizeRange('./data/ETH/option', Date.parse(`${day(3)}T16:00:00Z`), Date.parse(`${day(2)}T16:00:00Z`))
```

## Functions

`WDwdataDeribit(opt)` 回傳下列函式與 `stats`(累計送出之請求數 `{ requests }`)。非同步者回傳 Promise(必須參數無效時 reject，先於任何連網與寫檔)；同步者無效時拋錯。所有錯誤訊息為 `invalid <名稱>: must be <種類>` 之固定詞彙(路徑含純空白之段者為 `must not contain a blank path segment`，含不成對之代理碼元者為 `must not contain a lone surrogate`)，不帶輸入值、網址與路徑。

| 函式 | 作用 |
|---|---|
| `downloadTrades(currency, kind, tStart, tEnd, opt)` | 下載區間內之全部成交：依時刻遞增分頁，下一頁自本頁最晚之時刻起(含；時刻為十進位之數字字串者亦計入)並以 `trade_id` 去重(以字串比較，數字 `5` 與字串 `'5'` 為同一筆，保留先出現者)；時刻不是有限之數字(含數字字串)之成交略過；整頁皆已見過而該頁已達單頁上限(同一毫秒之筆數不小於 `opt.count`)即無從以時刻續頁，拋錯(`kind: 'pagingLimit'`；該頁含時刻不可用之成交者為 `'invalidResponse'`)。`tStart` 早於交易所供應範圍者拋錯(`kind: 'outOfRange'`)，見〈History range〉。回 `{ trades, pages }` |
| `getTradesStart(currency, kind)` | 查詢交易所現存之最早一筆成交之毫秒時間戳(送 1 次請求)；沒有任何成交回 `null`。見〈History range〉 |
| `saveTrades(currency, kind, fdTrades, dayStart, opt)` | 逐 UTC 日下載並存檔，每一組 `currency`、`kind` 各用一個資料夾(見〈Storage layout〉)；已有檔之日不重抓(不送請求，亦不比對內容)；只處理日終 + `opt.timeGrace`(預設 10 分鐘)不晚於現在之日；早於交易所供應範圍之日不寫檔，列入 `failed`。回 `{ days, saved, skipped, failed, halted }` |
| `readTrades(fdTrades, tStart, tEnd)` | 自每日檔讀區間內之成交(可跨日)，另回尚無檔之 UTC 日 `missingDays`；檔案存在而讀不到或損毀者拋錯，見〈Storage layout〉。回 `{ trades, missingDays }` |
| `aggregateTrades(trades, opt)` | 逐筆 → 格(買賣權 × 主動買賣 × 價性 9 級 × 距到期日數 8 級)。回 `{ n, skipped, cells }` |
| `summarizeCells(cells)` | 格 → 每日基本量 13 個(見下)；分母為 0 者為 `NaN`；`cells` 須為一般物件(可為空物件) |
| `summarizeRange(fdTrades, tStart, tEnd, opt)` | 以使用端之日界取用：讀檔 → 格 → 基本量；範圍內有尚未下載之日者 `complete: false`；`opt` 先於讀檔檢查。回 `{ complete, missingDays, n, skipped, cells, summary }` |
| `parseInstrument(name)` | 解析選擇權合約名(如 `ETH-9JUN23-1850-P`；履約價之小數點可為 `d`)，回 `{ base, expiry, strike, type }`，不合者(含到期日不存在，如 `31FEB24`)`null` |
| `downloadVolIndex(currency, tStart, tEnd, opt)` | 下載區間內之隱含波動指數(DVOL)：依回應之 `continuation` 往前續頁、依時刻去重、遞增排序，範圍外之點與時刻不是有限之數字(含數字字串)之點濾除(某次回應之點全部如此者為回應格式不符，見〈Retry, failure and stop〉)。回 `[[時刻, 開, 高, 低, 收], …]` |
| `saveVolIndex(currency, fp, tStart, tEnd, opt)` | 同上並存成單一 CSV(欄 `ts,open,high,low,close`；先寫暫存檔再改名，見〈Storage layout〉；整檔重寫)；`fp` 之位置不能寫者於下載前即 reject。回 `{ n, from, to }` |

- `currency`：幣別(如 `'ETH'`、`'BTC'`)；`kind`：種類(如 `'option'`)；`tStart`、`tEnd`：毫秒時間戳(數字或數字字串)，區間語意見〈Time ranges〉；`fdTrades`：每日檔之資料夾，`fp`：輸出之檔案路徑，兩者皆不得為純空白、含純空白之段，或含不成對之代理碼元(無法以 UTF-8 表示，寫入會落到另一個名稱)；`dayStart`、`opt.dayEnd`：UTC 日 `'YYYY-MM-DD'`(日為單位，`opt.dayEnd` 含該日)。
- 逐筆成交走歷史主機(`opt.hostHistory`，預設 `https://history.deribit.com`；含最近 2 小時，但只供應最近約 2 年，見〈History range〉；即時主機只有近期)，波動指數走即時主機(`opt.hostLive`，預設 `https://www.deribit.com`；歷史主機無此端點，ETH 自 2021-03-24 起)。
- 並行呼叫 `saveTrades`(例如對不同日期範圍)共用同一個節流，總請求速率不變；不同之下載器亦同，見〈Throttle〉。

### History range

歷史主機之公開查詢**只供應最近約 2 年之成交**(交易所公告；日後將停止公開供應，未給日期)。更早之時刻查詢時回 HTTP 200 與空清單，**不是錯誤**，故「回空」本身分不出「該時段沒有成交」與「交易所已不供應」。波動指數走即時主機，2021-06 起之資料仍供應，不受此限。

- **判定以 UTC 日為單位**：供應範圍自「現存最早一筆成交所在之 UTC 日」起。依據(2026-12-22 實測)：抽查 ETH、BTC、USDC、USDT 之 `option`、`future`、`spot`、`option_combo`、`future_combo` 共 10 種組合，現存最早成交皆在 2024-11-21 UTC(最早之組合 00:00:00.708，最晚 00:33:10)，前一日回空；即供應之界在 UTC 日界，而界線當日之首筆成交因商品冷熱而晚於 00:00。**限制**：若交易所日後改以非 UTC 日界移出資料，界線當日可能只取得部分成交而仍存成完整之每日檔。
- `getTradesStart(currency, kind)` 回現存最早一筆成交之毫秒時間戳(沒有任何成交回 `null`；回應格式不符 reject，`kind: 'invalidResponse'`)。界線會隨時間移動，使用時即時查詢，不寫死日期。
- `saveTrades`：遇回空之日才查詢最早成交，每次執行至多成功查 1 次(查詢失敗者該日照其失敗種類列入 `failed`，下一個回空之日再查)。早於供應範圍之日**不寫檔**，列入 `failed`(`kind: 'outOfRange'`、`httpStatus: null`、`attempts: 0`)，其後同樣早於供應範圍之日不再送請求；供應範圍內確實沒有成交之日照樣寫出 0 筆檔。回空之日恰為最早成交所在之日者(兩者矛盾，例如兩次查詢之間該日被移出)亦列 `outOfRange`。查得之值於該次執行內沿用，執行期間界線越過某日者，該日仍可能寫成 0 筆檔。
- 最早成交晚於界線之幣別與種類(如界線之後才上市者)：其最早成交之前、實際仍在供應範圍內之日，亦列 `outOfRange` 而不寫 0 筆檔(自回應分不出「尚未有成交」與「已不供應」，從嚴不寫)。
- `downloadTrades`：第 1 頁之首筆成交不在 `tStart` 所屬之 UTC 日(含整頁為空)時，續頁之前查詢 1 次；`tStart` 早於供應範圍者 reject(`kind: 'outOfRange'`、`httpStatus: null`、`code: null`、`attempts: 0`)，不回不完整之資料，請先以 `getTradesStart` 取得可用之起點。首筆即在起點當日者(流動性高之商品之常態)不多送請求。
- `readTrades`、`summarizeRange`：沒有每日檔之日(含因早於供應範圍而未寫者)列入 `missingDays`，`complete: false`。
- 交易所不再供應後無法重抓，需要保存者請定期執行 `saveTrades` 並保留每日檔。

**晚於 1.0.28 之前寫下的不實 0 筆檔**：舊版把早於供應範圍之日存成只有欄名之檔。以 `getTradesStart` 之日為界，列出更早而 0 筆之檔，確認後刪除(刪除後該日列為 `missingDays`，但無法重抓)：

```alias
import fs from 'fs'
import WDwdataDeribit from 'w-dwdata-deribit'

async function listEmpty() {
    let wdd = WDwdataDeribit()
    let fd = './data/ETH/option'
    let start = await wdd.getTradesStart('ETH', 'option')
    if (start === null) return //來源沒有任何成交, 無從以日期為界
    let first = new Date(start).toISOString().slice(0, 10) //最早成交所在之UTC日
    for (let y of fs.readdirSync(fd)) {
        if (!/^\d{4}$/.test(y)) continue
        for (let f of fs.readdirSync(`${fd}/${y}`)) {
            let day = f.slice(0, 10)
            if (!/^\d{4}-\d{2}-\d{2}\.csv\.gz$/.test(f) || day >= first) continue
            let t = Date.parse(day)
            if (wdd.readTrades(fd, t, t + 86400000).trades.length === 0) console.log(`${fd}/${y}/${f}`)
        }
    }
}
listEmpty()
```

以日期為界分不出「下載當時仍在供應範圍內、確實沒有成交」之 0 筆檔(只可能出現於成交稀少之商品)，刪除前請自行判斷。

### Time ranges

所有以毫秒時間戳 `tStart`、`tEnd` 給區間之函式(`downloadTrades`、`readTrades`、`summarizeRange`、`downloadVolIndex`、`saveVolIndex`)一律為**半開區間 `[tStart, tEnd)`**：恰在 `tStart` 之資料入，恰在 `tEnd` 之資料不入；`tEnd` 須大於 `tStart`。故以相同之日界呼叫任兩個函式不會在邊界重複，相鄰兩區間 `[a, b)` 與 `[b, c)` 之結果相接，不重複、不遺漏(例：使用端以台北日界取每日之成交與波動指數，每日各取 `[當日 00:00, 次日 00:00)`)。波動指數之請求仍以 `tEnd` 為交易所之迄(其迄為含)，恰在 `tEnd` 之點於本端濾除。`saveTrades` 之 `dayStart`、`opt.dayEnd` 以 UTC 日為單位(含 `opt.dayEnd` 該日)，不屬時間戳區間。

### 建立下載器之選項(`WDwdataDeribit(opt)`)

| 選項 | 預設 | 說明 |
|---|---|---|
| `hostHistory`、`hostLive` | 見上 | 決定下載來源：須為 http(s) 網址且不帶帳密、查詢與片段；給了而無效或讀取拋錯即拋，不改用預設 |
| `minGapMs` | 220 | 對同一主機相鄰兩次請求之起始最小間隔(毫秒)；同一行程之全部下載器共用，見〈Throttle〉 |
| `retryTimes` | 3 | 請求失敗後之重試次數(0 ~ 4294967295 之整數，超過 2147483647 者以其計)，0 為不重試 |
| `timeRetry` | 1000 | 第 i 次重試前等待 `timeRetry × 3^(i−1)` 毫秒(預設 1、3、9 秒)；0 只指此等待為 0，429 或 503 附 `Retry-After` 者仍依其值等待 |
| `timeRetryMax` | 60000 | 每次等待之上限(毫秒)；429 或 503 之 `Retry-After` 超過此值時不再重試；停抓期間願意等待之上限亦為此值，見〈Retry, failure and stop〉 |
| `timeRequest` | 60000 | 單一請求自送出至收完回應之逾時(毫秒)，超過 300000 者以 300000 計；`fetch` 另有固定之上限：建立連線 10 秒(亦為 `timeout`) |
| `onTrace` | 無 | 觀察回調，見〈onTrace〉 |
| `debug`、`funLog` | `false`、`console.warn` | `debug: true` 時，非預期之選項改用預設會輸出警告(固定詞彙，不含輸入值)，由 `funLog(msg, { fn, reason, key })` 輸出；每個行程對每個函數與鍵警告一次，同一情形再次發生不再輸出。`downloadTrades`、`saveTrades` 於呼叫時未給者沿用此處所給 |

### 各函式之選項(`opt`)

| 函式 | 選項 | 預設 | 說明 |
|---|---|---|---|
| `downloadTrades`、`saveTrades` | `count` | 10000 | 單頁筆數(1 ~ 10000，交易所上限 10000)，給了而無效改用預設；`saveTrades` 於下載前檢測一次，警告至多一則 |
| `downloadTrades`、`saveTrades` | `debug`、`funLog` | 建立下載器時所給 | 同上表，給了者以呼叫時為準；其餘函式之選項給了而無效即拋，沒有警告可輸出 |
| `saveTrades` | `dayEnd` | 最近一個已完整之日 | 迄日(含，UTC)；決定下載範圍：給了而無效即拋；超過最近一個已完整之日者以後者為準 |
| `saveTrades` | `timeGrace` | 600000 | 日終後之寬限(毫秒)，給了而無效改用預設 |
| `saveTrades` | `netFailTimes` | 3 | 連續此數之日皆為連線層失敗時停止本次執行之後續請求(0 ~ 4294967295 之整數)，0 為不停止；給了而無效改用預設 |
| `aggregateTrades`、`summarizeRange` | `moneyness` | `'pct'` | 價性之口徑：`'pct'` = ln(履約價 ÷ 指數價) 之固定界；`'std'` = 再除以該筆之隱含波動率 × √距到期年數(同一級於高低波動時代表相近之價外程度，無正之隱含波動率者不入格) |
| 同上 | `priceInCoin` | `true` | 權利金之報價是否以標的幣計：`true` ⇒ 權利金(美元) = 價 × 指數價 × 口數；`false` ⇒ 價 × 口數 |
| 同上 | `minDte` | `1/24` | `'std'` 之距到期日數下限(避免到期前一刻之值發散) |
| `downloadVolIndex`、`saveVolIndex` | `resolution` | `3600` | 解析度：秒數(正整數，如 1、60、3600、43200)或 `'1D'`；交易所不支援之值由其回 400 |

選項之檢測依「輸入參數之檢測機制」：必須參數(位置參數)無效即拋(Promise 者 reject)；`opt` 只讀一般物件之自有屬性且每鍵只讀一次，`undefined` 與 `null`(`opt` 本身或各選項)視為未給；影響資料口徑(`moneyness`、`priceInCoin`、`minDte`、`resolution`)與下載來源與範圍(`hostHistory`、`hostLive`、`dayEnd`)之選項給了而無效或讀取拋錯即拋，不改用預設，故讀這類選項之函式遇 `opt` 非一般物件即拋 `invalid opt: must be a readable object`；已移除之 `proxy` 給了或讀取拋錯即拋(靜默忽略會使原本經代理之請求改為直連)；其餘執行參數(重試、逾時、節流、寬限、單頁筆數)給了而無效或讀取拋錯改用預設，`opt` 非一般物件時亦改用預設，整數類接受數字字串並轉為數值。

### 代理

請求以 Node.js 內建之 `fetch` 送出。經代理時於啟動行程前設 `NODE_USE_ENV_PROXY=1`(或啟動參數 `--use-env-proxy`，Node.js 24)與 `HTTPS_PROXY`(不經代理之主機列於 `NO_PROXY`)；詳見〈Breaking changes〉。可用 `node test/tools/envProxy.mjs`(只連本機之假伺服器與假代理)核對所用之 Node.js 版本之行為。

## Storage layout

逐筆成交以 **UTC 日**分檔(與使用端之日界、時區無關，換日界或時區不必重抓)：

```
<fdTrades>/<YYYY>/<YYYY-MM-DD>.csv.gz
```

- **每一組 `currency`、`kind` 各用一個資料夾**(如 `./data/ETH/option`、`./data/ETH/future`、`./data/BTC/option`)：路徑只含日期，而已有當日檔者不比對內容即略過，故兩組共用一個資料夾時，後執行者會把另一組已存之日當成自己已存而略過，讀取時也分不出兩者。
- 內容為 gzip 壓縮之 CSV，欄 `ts,id,name,dir,amount,price,iv,index,mark`(成交毫秒時間戳、成交編號、合約名、主動方 `buy`/`sell`、口數、價、隱含波動率、指數價、標記價；無值之欄為空字串)。
- **檔存在 = 該日已完整下載**：先寫暫存檔再改名(見下)；交易所供應範圍內沒有成交之日照樣寫出只有欄名之檔(該範圍內「空」是有效之回答，不標註為無數據)，早於供應範圍之日不寫檔(見〈History range〉)。要重抓某日，刪除該日之檔。
- 損毀之每日檔(欄名不符、欄數不符、時刻欄為空、任一數值欄〔`ts`、`amount`、`price`、`iv`、`index`、`mark`〕有值而不是十進位之有限數字、無法解壓)於 `readTrades`、`summarizeRange` 時拋錯，不靜默略過。
- **「沒有檔」只指該位置什麼都沒有**：每日檔之位置為資料夾、上層為檔案，或讀不到(如無權限)者不算沒有檔。`readTrades`、`summarizeRange` 拋錯(訊息 `failed to read the trade file`)，`saveTrades` 於送出任何請求之前 reject(訊息 `failed to write the trade file`)，兩者皆固定訊息而不帶路徑，錯誤碼設於 `code`(如 `EISDIR`、`ENOTDIR`、`EACCES`)。
- **連結**：每日檔之位置為連結者，指向檔案時視為已有檔；指向資料夾時，讀取之 `code` 為 `EISDIR`，`saveTrades` 為 `EINVAL`。懸空之連結(每日檔之位置或其上層)於讀取時視為沒有檔，存檔時於送出請求之前 reject(`code` 依序為 `EINVAL`、`ENOENT`)。
- 波動指數為單一 CSV(欄 `ts,open,high,low,close`)，路徑由使用端指定。
- **相對路徑**：`saveTrades` 之 `fdTrades`、`saveVolIndex` 之 `fp` 以呼叫當下之工作目錄定案，下載期間工作目錄改變者，查檔與寫檔仍在原處。
- **寫檔**：每日檔與波動指數檔皆先寫同資料夾之暫存檔(`<檔名>.<pid>-<時間>-<隨機碼>.tmp`，每次寫入各用各的，多個執行緒或行程同時寫同一檔不互相干擾)，再以改名取代目標，故讀取端不會讀到寫到一半之檔。目標檔或暫存檔被其他程式短暫開著(如防毒掃描)時，改名重試至多 3 次(同步等待合計約 0.3 秒)；仍寫不成即為〈Retry, failure and stop〉之寫入錯誤，目標維持原內容。暫存檔於失敗時清除；行程於寫入中被強制終止，或清除時該檔仍被占用者會留下 `.tmp` 檔，可直接刪除，不影響讀取。

## Retry, failure and stop

抓與用分開：本套件只負責抓與重試；請求失敗不算缺數據、不標註、不寫檔，下次執行再抓。

- **重試**：每次請求失敗時重試 `retryTimes` 次，第 i 次前等待 `timeRetry × 3^(i−1)` 毫秒(不超過 `timeRetryMax`)。重試之情形：連線錯誤(`network`)、逾時(`timeout`)、HTTP 5xx(含 503 維護 `maintenance`)、HTTP 429 或錯誤代碼 10028(流量限制 `rateLimited`，HTTP 200 而帶此代碼者亦同)、HTTP 2xx 而回應無 `result`(`invalidResponse`，如代理之 HTML 頁面)；400(`badRequest`)、其餘 4xx、3xx(轉址不跟隨)與本體過大(`tooLarge`)不重試。請求成功時不多送請求、不多等待。
- **`Retry-After`**(429、503)：非負整數秒或 HTTP 日期。不超過 `timeRetryMax` 者改等其值而不用上式(`timeRetry` 為 0 時亦同)，其間同一主機之其他呼叫亦等待；超過者不再重試。HTTP 2xx 而帶錯誤代碼 10028 者不讀，依上式等待；其他狀態帶 10028 者同 429。
- **停抓**：流量限制(429 或錯誤代碼 10028)用盡重試，或 429 之 `Retry-After` 超過 `timeRetryMax` 時，**同一行程內對該主機停抓**至 `Retry-After` 所示之時間(無則 10 分鐘，至多 24 小時)。其間之呼叫(含其他下載器、其他函式)：剩餘時間不超過其 `timeRetryMax` 者等待後送出；超過者不送出而 reject，`kind` 為 `'rateLimited'`，`httpStatus`、`code` 為 `null`，`attempts` 只計已送出者(未曾送出為 0)。503 用盡重試不停抓。狀態只在同一行程之同一執行緒內，行程重啟後不保留。
- **標頭已到而本體未收完即中斷**：429 仍為 `rateLimited`，其餘狀態皆為 `network`、`httpStatus` 為 `null`，照常重試(403 者用盡重試後亦停抓)。
- **本體上限**：64 MiB(解壓後)，超過者中止接收，`kind` 為 `'tooLarge'`。
- **回應有 `result` 而內容之格式不符**(成交或波動指數之資料不是陣列、該次所回之成交或點沒有一筆之時刻是有限之數字、最早成交之時刻無效、`continuation` 給了而不是有限數字或十進位之數字字串〔該次沒有任何點者亦同〕、某頁已達單頁上限而沒有新成交且含時刻不可用之成交)：`kind` 亦為 `invalidResponse`，但不重試；`httpStatus`、`attempts` 為該次回應之實際狀態碼與嘗試次數。
- **失敗物件**：重試用盡後 reject 之 `Error` 帶 `kind`、`httpStatus`、`code`(回應內之錯誤代碼，無則 `null`)、`attempts`；訊息為 `request failed: kind[…] status[…] attempts[…]`，不帶網址與參數。`currency`、`kind` 含不成對之代理碼元者無法組成網址：不送出，`kind` 為 `network`、`attempts` 為 0。
- **`saveTrades` 之失敗與停止**：請求失敗之日不寫檔，列入 `failed: [{ day, kind, httpStatus, attempts }]`。停止本次執行之後續請求(續送會白等或延長限制)：維護(503)用盡重試，流量限制用盡重試或停抓期間而未送出；連續 `netFailTimes` 日皆為連線層失敗(`network`、`timeout`；中間有成功之日，或以其餘種類失敗之日者歸零)。`halted` 為停止之原因(`'maintenance'`、`'rateLimited'`、`'network'`，未停止為 `null`)，未送之日列入 `failed`(`kind: 'notRequested'`、`attempts: 0`)。5xx 用盡、回應格式不符、單頁上限(`pagingLimit`)、早於供應範圍(`outOfRange`，非請求失敗，`attempts: 0`)之日只列入 `failed`，不停止。
- **檔案寫入之錯誤**(磁碟已滿、無權限等)不屬請求失敗：`saveTrades` 直接 reject(訊息 `failed to write the trade file`)，其後之日不處理，已存之日保留，下次執行再補；`saveVolIndex` 亦 reject(訊息 `failed to write the volatility index file`)。訊息固定而不帶路徑，錯誤碼設於錯誤之 `code`，沒有 `kind`：系統錯誤碼(如 `ENOSPC`、`EPERM`)，目標之位置已是資料夾者為 `EISDIR`、已是連結者為 `EINVAL`(`saveTrades` 之指向檔案者除外，視為已有檔)、上層為檔案者為 `ENOTDIR`、上層為懸空之連結者為 `ENOENT`。於 Windows，路徑之任一段為保留裝置名(如 `NUL`、`CON`)或以點、空白結尾者不寫入，沒有 `code`。這些位置之問題於下載前即檢查(`saveTrades` 檢查範圍內全部之日，任一日不合即整個 reject)，寫檔當下再查一次。

## Throttle

對**同一主機**相鄰兩次請求之**起始**至少相隔 `minGapMs`(預設 220 毫秒；以單調時鐘計，不受系統時間被往回撥之影響)。同一行程之同一執行緒內，全部下載器共用此節流：依呼叫之先後起始，前後兩次之 `minGapMs` 不同者取較大者，行程停頓(如長時間之同步運算)之後亦不會連續送出。不同主機(歷史主機與即時主機)互不等待。重試之等待另計。

`worker_threads` 之各執行緒與各行程之節流各自獨立，並行時須由使用端錯開。節流只限起始之間隔，不限同時在途之請求數(同一主機至多 1000)。

## onTrace

`opt.onTrace(e)`：同步呼叫、`e` 為凍結之 `{ type, … }`、拋錯與回傳之 rejection 皆忽略、未給時不組事件(零額外成本)。供以事件而非延時核對重試、節流與逐日處理：

| `type` | 欄位 | 時機 |
|---|---|---|
| `throttle` | `wait` | 送出前因節流或停抓而等待(毫秒)；每次等待各一，並行之呼叫自輪到自己時起算 |
| `attempt` | `attempt`、`kind`、`httpStatus` | 每次請求後；`kind` 為 `ok`、`invalidResponse`、`rateLimited`、`maintenance`、`badRequest`、`httpError`、`timeout`、`network`、`tooLarge`；停抓期間而未送出者沒有此事件 |
| `retry` | `attempt`、`wait`、`kind` | 重試前之等待(毫秒) |
| `day` | `day`、`state`、`n`、`kind` | `saveTrades` 處理完一日；`state` 為 `skipped`、`saved`、`failed`、`notRequested` |
| `halt` | `day`、`reason` | `saveTrades` 停止本次執行之後續請求 |

## Cells and daily summary quantities

`aggregateTrades` 之格之鍵為 `${C|P}${B|S}|${價性級}|${日數級}`(C 買權、P 賣權；B 主動買、S 主動賣)，值為 `[口數, 權利金, Σ(隱含波動率 × 口數), 有隱含波動率之口數, 筆數]`。無從歸格者(合約名不合、`ts` 非有限數字、指數價或口數非正之有限數字、已過到期、主動方不明；`'std'` 另須有正之有限數字之隱含波動率)計入 `skipped`。`ts`、`amount`、`index` 只收數字型別(數字字串不收)；`price`、`iv` 非正之有限數字者視同無值。

- 價性級(`'pct'`，ln(履約價 ÷ 指數價))：`< −20%`、`−20 ~ −10%`、`−10 ~ −5%`、`−5 ~ −2%`、`±2%` 內、`2 ~ 5%`、`5 ~ 10%`、`10 ~ 20%`、`≥ 20%`(級 0 ~ 8，恰在界上歸較高之級)；`'std'` 之界為 `−2、−1、−0.5、−0.2、0.2、0.5、1、2`。
- 日數級(距到期日數)：`< 1`、`1 ~ 3`、`3 ~ 7`、`7 ~ 14`、`14 ~ 30`、`30 ~ 60`、`60 ~ 120`、`≥ 120`(級 0 ~ 7)；到期日為 08:00 UTC。

`summarizeCells` 之基本量：`total` 總口數；`pcr` 賣權口數比；`pcrPrem` 賣權權利金比；`netCall`、`netPut` 買權、賣權之主動買賣差 ÷ 其口數；`bullFlow`(買權淨買 − 賣權淨買)÷ 總口數，`bullFlowPrem` 其權利金版；`skew` 價外賣權(價性級 1、2)− 價外買權(級 6、7)之隱含波動率(日數級 3 ~ 5)；`atmIv` 價平(價性級 3 ~ 5；日數級 3 ~ 5)之隱含波動率；`term` 短(日數級 1、2)− 長(日數級 5、6)之價平隱含波動率；`shortShare` 日數級 ≤ 1 之口數占比；`otmCallShare` 買權價性級 ≥ 6 之占比；`otmPutShare` 賣權價性級 ≤ 2 之占比。隱含波動率為各格以口數加權之平均(只計有隱含波動率之口數)。

## Not included

- 定時同步(使用端以排程呼叫 `saveTrades`；已有檔之日不重抓，故每日補一日即可)。
- 當下之鏈快照(未平倉量、標記隱含波動率於歷史成交中沒有，只能自當下起逐次記錄)。
- 因子之計算(滾動平均、滾動 z 分數等)與因子目錄。
- 幣安之選擇權資料(只提供當下之鏈與 2023-06 起之波動指數，已到期合約之資料與歷史成交取不到)。
- 任何需金鑰之端點與下單。

## Test

```alias
npm test
```

測試以本機假伺服器(只聽 127.0.0.1 之系統配發埠)與假時鐘進行，不連外。

## Breaking changes

### 晚於 1.0.36

請求之節流、重試、等待與逾時改由 `w-dwdata-source` 處理。請求成功時之回傳、落檔與送出之查詢不變。

| 對象 | 情形 | 改前 | 改後 | 使用端怎麼改 |
|---|---|---|---|---|
| 全部下載函式 | 流量限制(429 或錯誤代碼 10028)用盡重試之後再呼叫 | 照送 | 同一行程內對該主機停抓(`Retry-After` 所示之時間，無則 10 分鐘)：不送出而 reject `rateLimited`、`attempts: 0`；見〈Retry, failure and stop〉 | 見 `halted: 'rateLimited'` 即結束本次執行者不必改；要立刻再試者，於期滿後再呼叫 |
| 同上 | 429 或 503 附 `Retry-After` | 不讀，依 `timeRetry` 等待 | 不超過 `timeRetryMax` 者改等其值；超過者不再重試 | 要縮短等待者調低 `timeRetryMax` |
| 同上 | 429 之標頭已到而本體中斷 | `network`、`httpStatus: null` | `rateLimited`、`httpStatus: 429` | 依 `kind` 分別處理者核對此情形 |
| 同上 | 建立連線逾時(約 10 秒，含 TLS 交握；`ETIMEDOUT` 亦同) | `network` | `timeout` | 同上；`saveTrades` 對兩者之處置相同 |
| 同上 | 回應本體超過 64 MiB | 照收 | reject `tooLarge`，不重試 | 調低 `opt.count` |
| 同上 | `currency`、`kind` 含不成對之代理碼元 | 依 `retryTimes` 重試後 reject，`attempts` 為 1 + `retryTimes`，計入 `stats.requests` | 立即 reject，`attempts: 0`，不計入 | 不必改 |
| 並行之下載器 | 同一行程有兩個以上之下載器連同一主機 | 各自節流 | 共用一個節流，前後兩次之 `minGapMs` 取較大者 | 不必改；總速率較原本低 |
| `opt.timeRequest`、`opt.retryTimes` | 大於 300000、大於 2147483647 | 照收(前者實際約 300 秒即中止) | 以 300000、2147483647 計 | 不必改 |
| `opt.onTrace` | 並行之呼叫因節流而等待 | `throttle` 之 `wait` 自呼叫時起算(如 300、600) | 自輪到時起算(如 300、300)；停抓期間之等待亦送出 | 以 `wait` 加總估時間者改用 `stats.requests` |
| `saveTrades`、`readTrades`、`summarizeRange`、`saveVolIndex` | `fdTrades`、`fp` 含不成對之代理碼元 | 照收，而檔案寫到名稱不同之處 | 於連網與讀寫檔之前即拋(reject) `must not contain a lone surrogate` | 給完整之字元 |

### 晚於 1.0.35

| 函式 | 情形 | 改前 | 改後 | 使用端怎麼改 |
|---|---|---|---|---|
| `saveTrades`、`saveVolIndex` | 給相對路徑，而呼叫之後、完成之前行程之工作目錄改變(`process.chdir`) | 依切換後之工作目錄查檔與寫檔 | 一律依呼叫當下之工作目錄 | 不必改；倚賴切換後之位置者改給絕對路徑 |

給絕對路徑，或期間不切換工作目錄者，結果不變。

### 晚於 1.0.34

有效之輸入與合於格式之回應、檔案，結果不變。

| 函式 | 情形 | 改前 | 改後 | 使用端怎麼改 |
|---|---|---|---|---|
| `saveTrades`、`saveVolIndex` | 輸出位置之上層為懸空之連結 | 送出請求之後才 reject(`code: 'ENOENT'`) | 送出任何請求之前即 reject(訊息與 `code` 不變) | 不必改 |
| `saveTrades` | 某日之檔案位置為指向資料夾之連結，或互相指向之連結 | `code` 依序為 `EISDIR`、`ELOOP` | `code: 'EINVAL'`(同 `saveVolIndex`) | 以 `code` 判斷者改看 `EINVAL` |
| `saveVolIndex`(Windows 以外) | `fp` 含「連結`/..`」 | 下載前依字面消去 `..` 後之位置檢查 | 依作業系統解析之位置檢查(同寫檔) | 不必改 |
| `downloadVolIndex`、`saveVolIndex` | 某次回應沒有任何點，而 `continuation` 給了卻不是有限數字或十進位之數字字串 | 當成沒有後續 | reject `kind: 'invalidResponse'` | 依 `kind` 處置，稍後重抓 |
| `downloadTrades`、`saveTrades` | 某頁較晚之成交時刻為數字字串 | 自最晚之數字時刻續頁；該頁已達單頁上限者可得 `pagingLimit` | 自該頁最晚之時刻(含數字字串)續頁 | 曾因此列入 `failed` 之日再執行一次 |
| `downloadTrades`、`saveTrades` | 某頁已達單頁上限而沒有新成交，且含時刻不可用之成交 | `kind: 'pagingLimit'` | `kind: 'invalidResponse'` | 依 `kind` 處置 |
| `saveTrades` | `opt.count` 給了而無效或讀取即拋錯，且 `debug: true` | 有日須下載時才警告 | 呼叫時即警告一則，全部之日皆略過者亦同 | 不必改 |
| 並行呼叫 | 某次請求於送出之前即拋錯 | 其後之呼叫不再起始 | 只有該次 reject，其後之呼叫照 `minGapMs` 起始 | 不必改 |
| `WDwdataDeribit`、`downloadTrades`、`saveTrades` | `Object.prototype` 帶與選項同名之唯讀屬性 | 拋(reject) `TypeError` | 所給之選項照常生效 | 不必改 |

### 晚於 1.0.33

以往靜默得到錯誤結果，或下載完才失敗之情形，改為先拒絕或明確拋錯；有效之輸入與合於格式之回應、檔案，結果不變。

| 函式 | 情形 | 改前 | 改後 | 使用端怎麼改 |
|---|---|---|---|---|
| `readTrades`、`summarizeRange` | 每日檔之數值欄有值而不是十進位之有限數字(如純空白、`0x10`、`abc`) | 讀成 0、16、`NaN` 而照算 | 拋 `invalid trade file: unexpected row` | 刪除該日之檔後重抓 |
| `readTrades`、`summarizeRange` | 每日檔之位置為資料夾、上層為檔案，或讀不到 | 列入 `missingDays`，或拋出系統之原始錯誤 | 拋 `failed to read the trade file`(錯誤碼在 `code`) | 排除該位置之問題；以系統錯誤之訊息或 `path` 判斷者改看 `code` |
| `saveTrades` | 某日之檔案位置為資料夾 | 當成已有檔而略過 | reject `failed to write the trade file`(`code: 'EISDIR'`) | 移開該資料夾 |
| `saveTrades`、`saveVolIndex` | 目標之位置不能寫(資料夾、連結、上層為檔案、Windows 上不得建立之名稱) | 下載後才 reject；`saveTrades` 先存完其前之日 | 送出任何請求之前即 reject(訊息與 `code` 不變)；`saveTrades` 一日都不存 | 訊息與 `code` 之判斷不必改；倚賴其前之日已存檔者先排除該位置 |
| `fdTrades`、`fp` | 純空白，或含純空白之段(如 `'data/ /x'`) | 讀檔者列入 `missingDays`；寫檔者於下載後才失敗，或照寫(依平台與空白之種類) | 拋(reject) `invalid fdTrades: …`、`invalid fp: …` | 改用有效之路徑 |
| `summarizeRange` | `opt` 之口徑選項無效，且每日檔損毀 | 先拋讀檔之錯誤 | 先拋選項之錯誤，不讀檔 | 不必改 |
| `aggregateTrades`、`summarizeRange`(`moneyness: 'std'`) | 履約價等於指數價，且隱含波動率或 `minDte` 極小而使除數為 0 | 歸價性級 0(最低級) | 歸價平級(級 4) | 有此情形之資料重算 |
| `summarizeCells` | 格之陣列有空洞(如 `[1, , 3, 4]`) | 照算而得 `NaN` | 拋 `invalid cells` | 補齊各值 |
| `downloadTrades`、`saveTrades` | 同一筆成交之 `trade_id` 一次為數字、一次為字串 | 當成兩筆 | 當成同一筆，保留先出現者 | 不必改；曾重複計入之日可刪檔重抓 |
| `downloadTrades`、`saveTrades` | 成交之 `timestamp` 為數字字串 | `downloadTrades` 回傳該筆；`saveTrades` 計入 `dropped` | 兩者皆略過，不計入 `dropped`；某頁之成交全部如此者 reject `kind: 'invalidResponse'` | 依 `kind` 處置 |
| `downloadVolIndex`、`saveVolIndex` | 點之時刻不是有限之數字(含數字字串) | 混入結果，去重與排序可能出錯；`saveVolIndex` 可能拋錯而檔案已寫出 | 略過該點；某次回應之點全部如此者 reject `kind: 'invalidResponse'`，既有檔不變 | 依 `kind` 處置 |
| `downloadVolIndex`、`saveVolIndex` | `continuation` 給了而不是有限數字或十進位之數字字串 | 當成沒有後續而回不完整之資料，或以其字串形續頁 | reject `kind: 'invalidResponse'` | 依 `kind` 處置，稍後重抓 |
| 非同步之各函式 | 回應有 `result` 而格式不符 | `httpStatus` 固定為 200、`attempts` 固定為 1 | 該次回應之實際值(如 201、2) | 以固定值判斷者改看 `kind` |
| 並行呼叫 | 行程停頓後，多個節流之等待同時到期 | 連續送出，間隔小於 `minGapMs` | 逐一相隔 `minGapMs`；再等者另有一次 `throttle` 事件 | 以 `throttle` 事件數推算請求數者改用 `stats.requests` |
| `timeRetry: 0` | 重試逾 647 次 | 等待之毫秒數為 `NaN` | 0 | 不必改 |
| `downloadTrades`、`saveTrades` | 呼叫時未給 `debug`、`funLog` | 不輸出警告 | 沿用建立下載器時所給 | 不要警告者於呼叫時給 `debug: false` |
| `opt` 之各鍵 | 以存取器(getter)給值 | 部分之鍵讀兩次；`saveTrades` 之 `count` 讀取即拋錯者不警告 | 每鍵只讀一次，`debug`、`funLog` 最後讀；`count` 讀取即拋錯者同 `downloadTrades`，`debug: true` 時警告 | 不必改 |

### 晚於 1.0.31

`saveTrades`、`saveVolIndex` 寫不成時之 `code`(`wsemi` 1.9.128 起；訊息不變，寫得成者之檔案與回傳不變)：

- 目標之位置已是資料夾者為 `EISDIR`、已是連結者為 `EINVAL`(以往沒有 `code`)。
- 存放資料夾或年份夾之位置為檔案者為 `ENOTDIR`(以往為 `EEXIST`)。
- 於 Windows，路徑之任一段為保留裝置名(如 `NUL`、`CON`)或以點、空白結尾者 reject 而不寫入，沒有 `code`(以往照寫，所得之檔多數程式開不了也刪不掉)。
- 以 `EEXIST` 或「沒有 `code`」判斷者，改依上列代碼判斷。

### 晚於 1.0.30

`saveTrades`、`saveVolIndex` 之寫檔改為原子寫入並於檔案被占用時重試(見〈Storage layout〉)：

- 改名時遇檔案被其他程式開著(`EPERM`、`EBUSY`、`EACCES`)，重試至多 3 次，同步等待合計約 0.3 秒(以往首次即失敗；`saveTrades` 會因此停在該日，其後之日皆不處理)。
- 寫不成時之錯誤改為固定訊息 `failed to write the trade file`、`failed to write the volatility index file`，不帶路徑，只有 `code` 屬性(以往為系統之原始錯誤，訊息與 `path`、`dest` 屬性帶完整路徑)。以訊息或 `path` 判斷者改看 `code`。
- 目標之位置為連結者 reject 而不寫入(以往 `saveVolIndex` 以新檔取代該連結)。
- 暫存檔名由 `<檔名>.<pid>.<序號>.tmp`(每日檔)、`<檔名>.<pid>.tmp`(波動指數)改為 `<檔名>.<pid>-<時間>-<隨機碼>.tmp`：同一行程之多個執行緒存同一檔時不再共用暫存檔(以往其中一方得 `ENOENT`，或存下另一方之內容)。以檔名樣式清理暫存檔者須改樣式。

### 晚於 1.0.28

早於交易所供應範圍之時刻不再當作「沒有成交」，另修四處靜默得到錯值者：

- `saveTrades`：早於供應範圍之日(含沒有任何成交之幣別與種類，以及最早成交所在之日卻回空)不再寫 0 筆檔，改列 `failed`(`kind: 'outOfRange'`、`httpStatus: null`、`attempts: 0`)；遇回空之日多送查詢(每次執行至多成功查 1 次)。舊版已寫下之不實 0 筆檔不會自動處理，見〈History range〉。
- `downloadTrades`：`tStart` 早於供應範圍者 reject `outOfRange`(以往回空清單，或只回供應範圍內之部分資料)；沒有任何成交之幣別與種類亦然。第 1 頁之首筆成交不在 `tStart` 當日(含整頁為空)時多送 1 次查詢。
- `parseInstrument`：到期日不存在者(如 `31FEB24`、`0JAN24`)回 `null`(以往溢位成另一日)，`aggregateTrades` 計入 `skipped`。
- `readTrades`、`summarizeRange`：時刻欄為空或純空白之列拋 `invalid trade file: unexpected row`(以往讀成 `ts: 0` 而被區間濾掉)。
- `summarizeCells`：只收一般物件；`Map`、`Date`、類別實例與自訂原型之物件拋 `invalid cells`(以往得 `total: 0`)。
- `aggregateTrades`：`ts`、`amount`、`index` 須為有限數字，否則計入 `skipped`(以往數字字串之 `amount` 使口數變為字串串接，`Date` 物件之 `ts` 亦不再接受)；`price`、`iv` 非正之有限數字者視同無值(數字字串以往照算，現不計)。

### 晚於 1.0.6

自 1.0.6 之後之版本起，HTTP 請求由 `axios` 改為 Node.js 內建之 `fetch`，不再相依 `axios`(於 Node.js 24 驗證)。

> **⚠️ 經代理上網之使用者必讀：不再自動讀取代理之環境變數。**
> 原本依 `axios` 之預設讀 `HTTP_PROXY`／`HTTPS_PROXY` 者，現在**必須另外設定 `NODE_USE_ENV_PROXY=1`**(或以 `node --use-env-proxy` 啟動；Node.js 24)，否則**一律直連**，不會有任何錯誤或警告。
>
> ```
> NODE_USE_ENV_PROXY=1  HTTPS_PROXY=http://<代理主機>:<埠>  node your-app.js
> ```

- **`opt.proxy` 已移除**：給了(非 `undefined`／`null`)或讀取即拋錯(存取器拋錯)時，於建立下載器時拋錯 `invalid opt.proxy: not supported, use NODE_USE_ENV_PROXY=1 with HTTPS_PROXY`(先於任何連網)。內建之 `fetch` 沒有逐次指定代理之方式，改用上述環境變數(整個行程一致)。
- **`opt` 須為一般物件**(原型為 `Object.prototype` 或 `null`，只讀其自有屬性，每鍵只讀一次)：含「給了而無效即拋」之選項之函式(`WDwdataDeribit`、`saveTrades`、`aggregateTrades`、`summarizeRange`、`downloadVolIndex`、`saveVolIndex`)，`opt` 為陣列、函數、類別實例、`Map`、自訂原型之物件、原始值或不可讀之 Proxy 時拋錯(Promise 者 reject)`invalid opt: must be a readable object`，這類選項讀取即拋錯時亦拋該選項之 `invalid opt.<名稱>: …`(1.0.6 對前者讀其屬性，對後者改用預設)；只有執行參數之 `downloadTrades` 對前者各選項改用預設、不拋錯。
- **1.0.6 之兩種匯入方式原本就不同**：套件入口(`dist/`，即 `import ... from 'w-dwdata-deribit'`)打包的是 `axios` 之瀏覽器版(實際以內建 `fetch` 送出)，故 `opt.proxy` 與代理之環境變數(未設 `NODE_USE_ENV_PROXY=1` 時)**本就不生效而靜默直連**；直接匯入原始碼(`src/`)者兩者皆生效。經套件入口使用者，現版與 1.0.6 之請求與回傳相同(於 Node.js 24.22.1 比對)，只差 `User-Agent`、`opt.proxy` 改為拋錯，以及超過內建 300 秒閒置逾時時之 `kind` 由 `network` 改為 `timeout`；下表之其他差異只適用匯入原始碼者。
- **代理之環境變數之規則依 Node.js**(於 Node.js 24.22.1 核對)：`NODE_USE_ENV_PROXY` 之值須恰為 `1`；讀 `HTTPS_PROXY`、`HTTP_PROXY`、`NO_PROXY`；**不讀 `ALL_PROXY`**(只設它者直連)；只設 `HTTP_PROXY` 時，https 之請求也經該代理(`axios` 為直連)；經代理時以 `CONNECT` 建立通道(http 之目標亦同)，代理須支援 `CONNECT`。

匯入原始碼(`src/`)者之其他行為差異(內建 `fetch` 之固定行為，本套件無法以選項改變)：

| 情形 | 1.0.6 之原始碼(`axios`) | 現在(`fetch`) |
|---|---|---|
| 主機之埠在 `fetch` 規格封鎖之列(如 25、6000、6665 ~ 6669、10080) | 照常連線 | 不送出請求，`kind: 'network'` |
| 等回應標頭、或本體兩段資料之間超過 300 秒(`timeRequest` 設得大於 300000 時才會遇到) | 等到 `timeRequest` | 約 300 秒即中止，`kind: 'timeout'` |
| 建立連線(含 TLS 交握)超過 10 秒 | 等到作業系統之連線逾時，或 `timeRequest`(後者為 `kind: 'timeout'`) | 約 10 秒即中止，`kind: 'network'`(晚於 1.0.36 為 `'timeout'`) |
| HTTP 407 | `kind: 'httpError'`，不重試 | `kind: 'network'`、`httpStatus: null`，重試 |
| HTTP 421 | 送一次 | `fetch` 自動重送一次(每次嘗試送出兩個請求) |
| `currency`、`kind` 含單引號(合法值不含) | 查詢字串帶原字元 | 帶 `%27`(解碼後相同) |
| 請求標頭之用戶端預設值 | `User-Agent: axios/<版本>`、`Accept-Encoding: gzip, compress, deflate, br` | `User-Agent: node`、`Accept-Encoding: gzip, deflate`(https 為 `br, gzip, deflate`)，另帶 `Accept-Language: *`、`Sec-Fetch-Mode: cors` |

除上表與伺服器之不合規回應(如 101、204／304 帶本體、`Content-Length` 之後有多餘位元組、`compress` 編碼，依 `fetch` 處置)外，查詢字串、結果之分類、重試與等待、`timeRequest` 之逾時、不跟隨轉址、回傳值與落檔皆同 1.0.6(其後之改變見上列各節)。

## Documentation
To view documentation or get support, visit [docs](https://yuda-lyu.github.io/w-dwdata-deribit/global.html).
