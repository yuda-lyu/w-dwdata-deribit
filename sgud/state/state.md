# 狀態

本檔為當前已開發功能之最新狀態(現況),接續工作時先讀此檔.只記現況,過程寫入`sgud/exp/experience.md`;規則(藍圖)見`sgud/rule/rulebook.md`.

## 功能與狀態

| 功能 | 狀態 | 規則帳本 | 測試檔 |
|---|---|---|---|
| `downloadTrades`(依時刻分頁、以編號去重、半開區間;早於供應範圍 reject `outOfRange`) | 已完成 | R3、R16 | `api-download`(D1、D2、D2b、D13) |
| `saveTrades`(逐UTC日存檔、續傳、寬限、失敗與停止;早於供應範圍之日不寫檔) | 已完成 | R2、R5、R16 | `api-download`(D3~D7、D14~D16) |
| 寫檔(每日檔、波動指數檔):wsemi 之原子寫入,占用時重試,固定訊息 | 已完成(晚於 1.0.30) | R18 | `api-download`(D4、D17~D19) |
| `getTradesStart`(來源現存最早成交之時刻)與供應範圍之判定 | 已完成(晚於 1.0.28,Gitea #395) | R16 | `api-download`(D12~D16) |
| 欄值之型別與形狀(時刻欄、到期日、`cells`、口數與指數價) | 已完成(晚於 1.0.28) | R17 | `unit-aggregate`(A7~A10)、`api-download`(D4) |
| `readTrades`、`summarizeRange`(自每日檔以使用端之日界取用) | 已完成 | R2、R9 | `api-download`(D3、D4) |
| `parseInstrument`、`aggregateTrades`、`summarizeCells`(格與13個基本量) | 已完成 | R9 | `unit-aggregate`(A1~A6) |
| `downloadVolIndex`、`saveVolIndex`(`continuation`續頁、去重、CSV;區間半開 `[tStart, tEnd)`) | 已完成 | R10、R13 | `api-download`(D8、D10) |
| 區間語意統一為半開 `[tStart, tEnd)`(成交之下載與讀取、彙整、波動指數之下載與存檔) | 已完成(2026-11-27 複審後,波動指數由含兩端改半開) | R13 | `api-download`(D1、D3、D8) |
| 日期處理用 wsemi 之 `isday`、`getTimeBetween`、`addDay`(自寫之 `isDayStr` 與毫秒日迴圈已刪除;對外行為不變) | 已完成(2026-12-03,第 846 項) | R15 | `api-download`(D6、D11)、`unit-aggregate`(A2) |
| 請求端(節流、逾時、重試與分類) | 已完成 | R4、R6 | `api-request`(Q1~Q5、Q8、Q9、Q11、Q13~Q17) |
| HTTP 用戶端為 Node 內建 `fetch`(移除 `axios`;查詢字串同 1.0.6;`opt.proxy` 移除而給了即拒) | 已完成(2026-11-30) | R14 | `api-request`(Q10、Q12、Q18)、`api-download`(D9);手動 `test/tools/envProxy.mjs` |
| `opt.onTrace`(`throttle`、`attempt`、`retry`、`day`、`halt`) | 已完成 | R7 | `api-request`(Q2~Q8)、`api-download`(D3、D5、D7) |
| 選項之檢測(wsemi 1.9.91 `getOptReader` 之 `rd.strict`、`rd.int`、`rd.status`;必須參數、口徑、來源與出口之選項給了而無效或讀取拋錯即拋,讀這類選項之入口遇非一般物件之 opt 即拋,其餘改用預設;自寫之 `readStrict`、`readInt` 已刪除) | 已完成(2026-12-01) | R8 | `unit-aggregate`(A4)、`api-request`(Q6、Q10)、`api-download`(D2、D6、D8、D9) |
| 發布與建置(`toolg/`、`dist/` 為 Node 端 UMD) | 已完成(於套件副本驗過 `script.txt` 各列;`dist/`、`docs/` 於發布時產製) | R12 | — |
| 變異驗證工具(`test/tools/mutants.mjs`;支援一項改多處之 `edits`) | 已完成;186項(T28 改寫,新增 T78、V15、V16;新增與改寫者已各以 `api-download` 單檔驗為殺死,全表待下次重跑) | R11 | 手動執行(`node test/tools/mutants.mjs --out ./tmp/mut`) |

## 已知缺口與待辦

- 未納入之範圍見規則帳本 R1(定時同步、當下之鏈快照、幣安、因子之計算);改用內建 `fetch` 之固定差異見 R14〈已知差異〉;供應範圍判定之已知限制見 R16.
- 本倉庫版號 1.0.30,相依 `wsemi ^1.9.125`;版號由發布流程處理.
- 波動指數 `downloadVolIndex`/`saveVolIndex` 只經本機假伺服器驗過,未實連核對;`fetch` 版、`getTradesStart` 與 `outOfRange` 之行為只經本機假伺服器,未實連核對.

## 本輪(db1490,2026-12-23)

- 早於供應範圍不再寫 0 筆檔(`getTradesStart`、`outOfRange`,R16);併修四處靜默得錯值(R17).
- README(〈History range〉、〈Breaking changes〉)、`g-ETH.mjs` 範例日期改為相對今日.

## 最近一次驗證

- 2026-12-26(配合 `wsemi` 1.9.128,晚於 1.0.31;R18):以該版之編譯複本代換後執行全部 3 檔 49 案全綠;D4 之期望由 `EEXIST` 改為 `ENOTDIR`、D17(位置為資料夾)由無 `code` 改為 `EISDIR`,兩案於較舊之 `wsemi` 為紅;`src` 只改註解.
- 2026-12-24(寫檔改用 wsemi 之原子寫入;Node 26.15.1):只跑受影響之 `api-download` 20 案全綠(D19 另單獨連跑 20 次皆綠);改前 `src` 跑現行測試紅 4 案(D4、D17、D18、D19);兩執行緒改為一前一後執行時 D19 之前提斷言轉紅;變異 T28、V16 於 `api-download` 殺死(分別為 D4、D18 與 D17);全套未重跑(現有 49 案).
- 2026-12-23(第 1490 項;Node 26.15.1):`npm test` 46 案全綠(連跑 5 次;api 兩檔各單獨 20 次;複本非平行 1 次);變異表 183 項全殺;機械變異 267 個,殺 265、2 個等價;改前 `src` 跑現行測試紅 13 案;eslint 0、jsdoc 無 ERROR.
- 2026-12-03(日期處理改用 wsemi 1.9.97,第 846 項;Node 24.22.1):`npm test` 36 案全綠;變異 135 項全部殺死;新舊語意對拍 0 差異(`isDayStr` 對 `isday` 之 0000~9999 年格點 462 萬字串與隨機 50 萬字串、讀取之日清單 20,727 組、存檔之日清單 3,780 組;UTC、Asia/Taipei、Pacific/Apia、America/Sao_Paulo);發布包於獨立目錄安裝後,UMD 與 `src` 兩入口 25 項檢查全過.
- 2026-12-01(改用 wsemi 1.9.91 之 `rd.strict`、`rd.int`;Node 24.22.1):`npm test` 同式 35 案全綠,連跑 5 次與另一工作目錄(非平行)各 1 次皆綠;修前紅:舊 src + wsemi 1.9.91 紅 5 案、舊 src + wsemi 1.9.90 紅 6 案;變異 127 項全部殺死(首輪 O08 存活,為測試缺口,A4 補案後殺死);使用者視角驗收 89 格(7 入口 × 11 種 opt 形態、12 個讀取拋錯之鍵)全符;`rd.int` 與舊 `readInt` 對拍 160,552 案 0 差異.
- 2026-11-30(改用內建 `fetch`;Node 24.22.1):`npm test` 35案全綠(`unit-aggregate` 6、`api-request` 18、`api-download` 11);變異 115 項全部殺死;與 1.0.6(axios)對同一本機假伺服器逐案比對 63 案全同(請求紀錄、回傳、事件、等待、落檔),HTTP 狀態 200~599 逐一比對僅 407、421 不同;`node test/tools/envProxy.mjs` 6/6.
- 2026-11-27:`npm test` 28案全綠(`unit-aggregate` 6、`api-request` 11、`api-download` 11);eslint 0;jsdoc 無 ERROR;變異 84 項全部殺死(首輪 82 項存活 7 項,皆為測試缺口,補案後 0 存活,見經驗).
- 實連(手動,只送公開查詢參數;ETH 選擇權,2024-02-29、2024-03-01 兩個 UTC 日):19,030 與 14,503 筆(各 2 頁,共 4 次請求,約 11 秒),gzip 後 0.34 與 0.25 MB;取台北 2024-03-01 = `[02-29T16:00Z, 03-01T16:00Z)` 彙整:入格 17,737 筆、略過 0、格 214 個(`'std'` 口徑:入格 17,711 筆、略過 26、格 219 個).
