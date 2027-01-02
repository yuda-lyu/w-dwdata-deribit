# 狀態

本檔為當前已開發功能之最新狀態(現況),接續工作時先讀此檔.只記現況,過程寫入`sgud/exp/experience.md`;規則(藍圖)見`sgud/rule/rulebook.md`.

## 功能與狀態

| 功能 | 狀態 | 規則帳本 | 測試檔 |
|---|---|---|---|
| `downloadTrades`(依時刻分頁、以字串化之編號去重、半開區間;早於供應範圍 reject `outOfRange`) | 已完成 | R3、R16 | `api-download`(D1、D2、D2b、D13、D28、D35) |
| `saveTrades`(逐UTC日存檔、續傳、寬限、失敗與停止;早於供應範圍之日不寫檔;每一組幣別、種類各用一個資料夾) | 已完成 | R2、R5、R16 | `api-download`(D3~D7、D14~D16、D30、D34) |
| 寫檔(每日檔、波動指數檔):wsemi 之原子寫入,占用時重試,固定訊息 | 已完成(晚於 1.0.30) | R18 | `api-download`(D4、D17~D19) |
| 檔案之狀態(`src/files.mjs`):只有不存在才算沒有檔,不能寫之位置於下載前即拒,固定訊息帶錯誤碼;上層為懸空連結、每日檔位置為連結者之判定晚於 1.0.34 | 已完成 | R2、R18 | `api-download`(D23、D26、D31~D33) |
| 路徑含不成對之代理碼元者於入口拒收(`saveTrades`、`saveVolIndex`、`readTrades`、`summarizeRange`) | 已完成(晚於 1.0.36) | R8 | `api-download`(D39) |
| 輸出位置於呼叫當下定案(`src/toAbsPath.mjs`;`saveTrades`、`saveVolIndex`) | 已完成(晚於 1.0.35) | R18 | `api-download`(D37、D38)、`unit-toAbsPath`(P1~P3) |
| `getTradesStart`(來源現存最早成交之時刻)與供應範圍之判定 | 已完成(晚於 1.0.28,Gitea #395) | R16 | `api-download`(D12~D16) |
| 欄值之型別與形狀(每日檔之各數值欄、到期日、`cells`、口數與指數價) | 已完成(晚於 1.0.28;每日檔之各數值欄同一判準晚於 1.0.33) | R17 | `unit-aggregate`(A7~A10、A12、A14)、`api-download`(D4) |
| `readTrades`、`summarizeRange`(自每日檔以使用端之日界取用;口徑選項先於讀檔檢查) | 已完成 | R2、R9 | `api-download`(D3、D4、D22、D26) |
| `parseInstrument`、`aggregateTrades`、`summarizeCells`(格與13個基本量) | 已完成 | R9 | `unit-aggregate`(A1~A6、A13、A14) |
| `downloadVolIndex`、`saveVolIndex`(`continuation`續頁〔須為有限數字,先於資料是否為空檢查〕、去重、CSV;區間半開 `[tStart, tEnd)`) | 已完成 | R10、R13 | `api-download`(D8、D10、D27、D29) |
| 區間語意統一為半開 `[tStart, tEnd)`(成交之下載與讀取、彙整、波動指數之下載與存檔) | 已完成(2026-11-27 複審後,波動指數由含兩端改半開) | R13 | `api-download`(D1、D3、D8) |
| 日期處理用 wsemi 之 `isday`、`getTimeBetween`、`addDay`、`date2dayTZ` | 已完成 | R15 | `api-download`(D6、D11)、`unit-aggregate`(A2) |
| 請求端:`w-dwdata-source` 之 `createRequester`(節流、逾時、重試、`Retry-After`、停抓、本體上限),本套件只做分類與結果、事件之對映;格式不符者帶實際之狀態與次數 | 已完成(晚於 1.0.36) | R4、R6 | `api-request`(Q1~Q5、Q8、Q9、Q11、Q13~Q17、Q21、Q26~Q28)、`api-download`(D5、D7、D16、D25) |
| HTTP 用戶端為 Node 內建 `fetch`(移除 `axios`;查詢字串同 1.0.6;`opt.proxy` 移除而給了即拒) | 已完成(2026-11-30) | R14 | `api-request`(Q10、Q12、Q18)、`api-download`(D9);手動 `test/tools/envProxy.mjs` |
| `opt.onTrace`(`throttle`、`attempt`、`retry`、`day`、`halt`) | 已完成 | R7 | `api-request`(Q2~Q8)、`api-download`(D3、D5、D7) |
| 選項之檢測(wsemi `getOptReader` 之嚴格類〔口徑三鍵為 `rd.strictEnum`、`rd.strictBol`、`rd.strictNum`〕、`rd.int`、`rd.status`;必須參數、口徑、來源與出口之選項給了而無效或讀取拋錯即拋,讀這類選項之入口遇非一般物件之 opt 即拋,其餘改用預設;自寫之 `readStrict`、`readInt` 已刪除;每鍵只讀一次,交下層者用 `rd.pick`;呼叫時未給 `debug`、`funLog` 者沿用建立時所給;路徑不收純空白) | 已完成(後三項晚於 1.0.33) | R8 | `unit-aggregate`(A4、A15)、`api-request`(Q6、Q10、Q23)、`api-download`(D2、D6、D8、D9、D20、D21、D24、D34、D36) |
| 發布與建置(`toolg/`、`dist/` 為 Node 端 UMD) | 已完成(於套件副本驗過 `script.txt` 各列;`dist/`、`docs/` 於發布時產製) | R12 | — |
| 變異驗證工具(`test/tools/mutants.mjs`;支援一項改多處之 `edits`) | 已完成;251 項,2027-01-02 分段跑全數殺死(R59 補案後);T31 須於首個失敗案即結束才判得出(見經驗),工具已為該項內建 `bail`,並限記憶體 1 GB、每項 120 秒 | R11 | 手動執行(`node test/tools/mutants.mjs --out ./tmp/mut`) |

## 已知缺口與待辦

- 未納入之範圍見規則帳本 R1(定時同步、當下之鏈快照、幣安、因子之計算);改用內建 `fetch` 之固定差異見 R14〈已知差異〉;供應範圍判定之已知限制見 R16.
- 版號與相依之 `wsemi` 版號以 `package.json` 為準,由發布流程處理.
- 每日檔之路徑不含幣別與種類,不同組共用同一資料夾時不會被擋下(README 載明;R2).
- `opt.debug` 之警告每行程每個函數與鍵一次(wsemi 之行為),同一情形再次發生不再輸出.
- 每日檔路徑以 `path.join` 組成,`fdTrades` 含 `連結/..` 時於 POSIX 亦依字面消去(存、讀、檢查一致).
- Linux 只跑過 D31~D33、D37、D38 與 P1~P3(2027-01-01,Node 24 容器;D37、D38 對改前 `src` 亦紅);D23 於 Linux 以 `rmdirSync` 刪連結會失敗(測試本身之限制).
- 波動指數 `downloadVolIndex`/`saveVolIndex` 只經本機假伺服器驗過,未實連核對;`fetch` 版、`getTradesStart` 與 `outOfRange`、改用 `createRequester` 後之請求端亦然.
- 停抓之狀態只在同一行程之同一執行緒內,行程重啟後不保留(R4).

## 本輪(yd0850,2027-01-02)

- 請求端改用 `w-dwdata-source` 之 `createRequester`(R4、R6、R14);自寫之節流、重試、等待、逾時與 `src/timers.mjs` 刪除,時鐘之接縫改為 `src/runtime.mjs`.
- 429、503 依 `Retry-After` 等待,流量限制用盡重試後同一行程內停抓該主機,429 之本體中斷歸 `rateLimited`,本體上限 64 MiB;`onTrace` 之事件名與欄位不變.
- 路徑含不成對之代理碼元者於入口拒收(R8);`dayOfTs` 改用 `date2dayTZ`(R15),轉交下層之選項改用 `rd.pick`(R8),固定訊息之錯誤改用 `genErr`(R18).
- 行為改變見 README〈晚於 1.0.36〉.打包時底層內嵌於產物(R12).

## 最近一次驗證

- 2027-01-02(yd0850,晚於 1.0.36;Node 26.15.1,wsemi 1.9.137,w-dwdata-source 1.0.28):`npm test` 81 案全綠;定稿之測試對改前 `src` 紅 10 案;公開入口流程(72 情境)改前改後對拍 6,205 行,只有 429 附 `Retry-After: 0` 之等待值 18 行不同,輸出檔 383 個逐位元組相同;手寫變異表 251 項首輪殺 250,補案(Q26)後再殺 R59;機械變異(改動行,全部候選)251 個:殺 236,補案(Q16、Q28)後再殺 5,等價 10;`eslint` 0.
- 2027-01-01(ds1788,晚於 1.0.35;Node 26.15.1,wsemi 1.9.135):`npm test` 82 案全綠;D37、D38 對改前 `src` 紅;不切換工作目錄之有效與無效輸入新舊對拍 600 組、口徑選項 1,143 組,0 處不同;手寫變異表 259 項全數殺死;機械變異(改動行)45 個:殺 41,補案(A15)後再殺 4;`eslint` 0.
- 2026-12-31(dn1981,晚於 1.0.34;Node 26.15.1):`npm test` 76 案全綠;`api-download` D31~D33 另於 Linux 容器(Node 24.24.0)綠;定稿之測試對改前 `src` 紅 8 案,Linux 另紅 D33;手寫變異表 250 項殺 249,T31 另以 `--bail` 單獨跑為殺;機械變異(改動行,全部候選)165 個:殺 154,逾時 5 個改以 `api-request` 單獨重跑皆殺,補案後再殺 1,等價 5;`eslint` 0.
- 2026-12-29(db1793,晚於 1.0.33;Node 26.15.1):`npm test` 68 案全綠(連跑 5 次;api 兩檔各單獨 20 次;另一工作目錄非平行 1 次);定稿之測試對改前 `src` 紅 25 案;手寫變異表 228 項全殺;機械變異 577 個抽樣 200 個,殺 189,補案後再殺 7,等價 4;改前改後對拍 797 案 0 處不同;eslint 0、jsdoc 無 ERROR.更早之紀錄見經驗〈歷次驗證紀錄〉.
- 2026-12-29(主控驗收後補):某次回應有成交或點而沒有一筆之時刻可用者,由當成無資料改為回應格式不符(原會使 `saveVolIndex` 以只有欄名之檔取代既有檔);D27、D28 各加斷言,w-package-tools 升 1.1.47 後 `npm test` 68 案.
- 實連(手動,只送公開查詢參數;ETH 選擇權,2024-02-29、2024-03-01 兩個 UTC 日):19,030 與 14,503 筆(各 2 頁,共 4 次請求,約 11 秒),gzip 後 0.34 與 0.25 MB;取台北 2024-03-01 = `[02-29T16:00Z, 03-01T16:00Z)` 彙整:入格 17,737 筆、略過 0、格 214 個(`'std'` 口徑:入格 17,711 筆、略過 26、格 219 個).
