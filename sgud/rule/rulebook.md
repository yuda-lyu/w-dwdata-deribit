# 規則帳本

本檔為套件設計與開發階段之規則帳本(藍圖),為要求程式碼須長成什麼樣,或由規格產出之測試(項目/說明/流程)有哪些,包含軸、單一擁有者、已知限制、破壞性變更紀錄,以及對應是哪些測試檔案或指令等,由agent自行編列、擴充與維護.當前已做到哪些記於`sgud/state/state.md`.過長時依類型拆為`rulebook_<類型>.md`,本檔只留索引.

本套件源自使用端之需求(Gitea #225:新增Deribit公開行情之下載套件),提案之原型僅供參考,以下為定案之規則.測試之執行:`npm test`;單檔:`npx mocha --no-parallel test/<檔> --timeout 60000`;變異:`node test/tools/mutants.mjs --out ./tmp/mut`(輸出資料夾須在套件樹下).

## 軸

- **端點與主機**:逐筆成交 `get_last_trades_by_currency_and_time`(歷史主機,含最近2小時,但公開查詢只供應最近約2年,更早回 200 與空清單而非錯誤〔R16〕;即時主機只有近期)、隱含波動指數 `get_volatility_index_data`(只在即時主機,歷史主機回400).
- **請求結果之種類(kind)**:`ok`、`invalidResponse`、`rateLimited`、`maintenance`、`badRequest`、`httpError`、`timeout`、`network`、`tooLarge`;逐日存檔另有 `pagingLimit`(同毫秒筆數達單頁上限)與 `notRequested`(停止後未送);`outOfRange`(時刻早於供應範圍,非某次請求之結果:`httpStatus`、`code` 為 `null`、`attempts` 為 0;`downloadTrades` reject、`saveTrades` 列入 `failed`,R16).
- **日**:一律 UTC 日(`YYYY-MM-DD`);使用端之日界(任意時區)只在讀取與彙整時以毫秒起訖給.
- **選項之處置**:必須參數(位置參數)無效即拋/reject;決定資料口徑、下載來源與範圍之選項給了而無效或讀取拋錯即拋,讀這類選項之入口遇非一般物件之 opt 即拋;已移除之 `opt.proxy` 給了或讀取拋錯即拋(R14);其餘執行參數給了而無效或讀取拋錯改用預設(依 dspec〈輸入參數之檢測機制〉,R8).

## 規則

### R1 職責與不含(主控裁定 1~7)

- 職責:Deribit 公開行情(不需金鑰)之下載與落檔(逐筆成交每日檔、波動指數 CSV),以及由每日檔彙整之格與每日基本量(純函式,與合約名之解析綁在一起,故 `aggregateTrades`、`summarizeCells` 皆留本套件).
- **不含**:定時同步(使用端以排程呼叫 `saveTrades`)、當下之鏈快照、幣安之選擇權資料、因子之計算與目錄、任何需金鑰之端點與下單.
- 外部依賴只有 `wsemi`(`^1.9.137` 起:日期函數 R15、原子寫檔 R18、嚴格類之讀取與依鍵表取快照 R8)與 `w-dwdata-source`(`^1.0.28` 起:請求端 R4、R6、R14);不新增其他外部依賴,`dayjs` 由 `wsemi` 提供、本套件不宣告也不直接匯入.HTTP 用 Node 內建之 `fetch`(R14),不用 `axios`、`undici` 等套件.
- 盤點:`Grep "^import" src` 之外部套件只應有 `wsemi/src/*`、`w-dwdata-source/src/WDwdataSource.mjs`(`request.mjs`、`runtime.mjs` 各 1)與 Node 內建(`fs`、`path`、`zlib`);`Grep "axios" src package.json toolg` 只應有 `request.mjs` 說明查詢字串編碼之註解 1 處.

### R2 逐筆成交之存放格式(主控裁定 1)

- 路徑 `<fdTrades>/<YYYY>/<YYYY-MM-DD>.csv.gz`,**每一組 `currency`、`kind` 各用一個資料夾**(路徑只含日期,而已有當日檔者不比對內容即略過;共用時後執行者把另一組已存之日當成自己已存,讀取時亦分不出兩者.路徑不加幣別與種類,以免既有之檔全部失效;由 README 與 JSDoc 載明),欄 `ts,id,name,dir,amount,price,iv,index,mark`,首列為欄名,無值之欄為空字串.
- **檔存在 = 該日已完整下載**:先寫暫存檔再改名,寫入失敗時清除暫存檔(R18);供應範圍內(R16)沒有成交之日寫只有欄名之檔,早於供應範圍與請求失敗之日不寫檔.已有檔之日不送請求.
- **「沒有檔」只指不存在**(`src/files.mjs` 之 `hasFile`,`saveTrades`、`readTrades`、`summarizeRange` 共用):位置為資料夾 `EISDIR`、上層為檔案 `ENOTDIR`、其他讀不到者依系統錯誤碼,一律拋固定訊息(讀為 `failed to read the trade file`,存為 `failed to write the trade file`;不帶路徑,碼設於 `code`);`saveTrades` 於任何請求之前檢查範圍內全部之日(R18).
- **每日檔之位置為連結**:寫檔端(`saveTrades` 兩處,下載前與輪到該日時)經 `hasSaved`,先判該位置本身是否為連結,只有指向檔案者視為已有檔,其餘(指向資料夾、懸空、循環)為 `EINVAL`(同 `saveVolIndex`);讀取端(`readTrades`、`summarizeRange`)經 `hasFile` 跟進連結,指向資料夾 `EISDIR`、懸空為缺日.上層為懸空之連結者,讀取端亦為缺日,寫檔端於下載前即拒(R18).
- 只處理 `日終 + timeGrace ≤ 現在` 之日(`timeGrace` 預設 600000);`dayEnd` 超過最近一個已完整之日者以後者為準.
- 編號或合約名含逗號、換行者無法存為 CSV,正規化時整筆丟棄並計入 `dropped`.
- 讀取:欄名不符、欄數不符、時刻欄為空、數值欄不是十進位之有限數字(R17)、無法解壓者拋錯,不靜默略過;半開區間 `[tStart, tEnd)`.檔由本套件寫出,故換行只認 `\n`、不認 BOM:另以他程式改存(CRLF、加 BOM)者欄名不符而拋錯,不處理.
- 盤點:`Grep "csv.gz|COLS" src`(只應在 `src/trades.mjs`);`Grep "existsSync" src` 應無;`Grep "fs\.[a-zA-Z]+\(" src` 只應有 `src/files.mjs` 之 `statSync`、`readFileSync` 各 1.
- 盤點:`Grep "hasFile\(|hasSaved\(" src` 之呼叫:`hasSaved` 2 處(`saveTrades`)、`hasFile` 2 處(`readTrades`、`hasSaved` 內).
- 測試:`unit-aggregate` A2、A12;`api-download` D3、D4、D18、D26、D30、D32;變異 F01、F02、F06、F08、F10~F12、T82、T83、T94、T95.

### R3 分頁與去重

- 區間為半開 `[tStart, tEnd)`:請求之 `end_timestamp` 為 `tEnd − 1`(交易所之迄為含);回應內範圍外之筆濾除.
- 依時刻遞增分頁,下一頁自本頁各成交時刻之最大者起(**含**;有限數字與十進位之數字字串皆計入〔`tsOf`〕,區間外者不計),以 `trade_id` 去重(同毫秒者跨頁不重不漏;以 `String()` 之值比較,與正規化後之編號同一寫法,保留先出現之原物件).時刻不是有限之數字(含數字字串)者略過,判準同 `normalizeTrade`.
- 沒有新成交而續頁起點未前進:該頁已達單頁上限且含時刻不可用者(非有限數字亦非數字字串)⇒ 回應格式不符(R4;不能證明為同一時刻之成交過多);已達單頁上限而時刻皆可用(同一毫秒之筆數不小於 `count`,無從以時刻續頁)⇒ 拋錯(`kind: 'pagingLimit'`,訊息 `too many trades at one timestamp for paging: increase opt.count`,`saveTrades` 列入 `failed` 而不停止);未達上限而仍有後續(伺服器之異常回應)⇒ 前進 1 毫秒.
- `count` 預設 10000(交易所上限),給了而無效(含 20000)改用預設.
- 盤點:`Grep "seen|has_more|pagingLimit|tsOf\(" src/trades.mjs`.
- 測試:`api-download` D1、D2、D2b、D5、D28、D35;變異 T79、T80、T91~T93、T96、T97.

### R4 請求之分類與重試(依提案與使用者 2026-11-19 之裁示:請求失敗不算缺、不標註)

- **傳輸、重試、等待、`Retry-After`、停抓、逾時、節流、本體上限由 `w-dwdata-source` 之 `createRequester` 執行**(`src/request.mjs` 之 `makeClient` 為唯一之建立處,每個下載器一個);本套件只提供選項、查詢字串、兩個分類接縫(`classifyStatus`:2xx 以外;`classify`:2xx;同一規則 `classifyResponse`)、結果與事件之對映.不自寫重試迴圈、等待、計時器.
- 分類(`classifyResponse`,本體收完者):429 或錯誤代碼 10028(任何 HTTP 狀態)⇒ `rateLimited`;2xx 且有 `result`(非 `null`)⇒ `ok`;2xx 無 `result` ⇒ `invalidResponse`;503 ⇒ `maintenance`;400 ⇒ `badRequest`;其餘 ⇒ `httpError`.底層之分類名經 `KINDS` 換回本套件之名:`maintenance` 以底層之 `notFound` 代表(底層無此分類;404 由 `classifyStatus` 歸 `httpError`,不衝突),`invalidResponse` 以 `unknownFormat` 加 `retry: true` 代表(底層之 `invalidResponse` 用盡重試即停抓同一主機,會使其後之日不送出,違反 R5),`blocked`(只來自 403 之本體中斷)為 `network`,`notRequested`(停抓期間未送出)為 `rateLimited`,`invalidRequest`(網址無法組成)為 `network`.
- 重試:`network`、`timeout`、`rateLimited`、`maintenance`、`invalidResponse`、5xx;不重試:400、其餘 4xx、3xx(不跟隨轉址,底層 `redirect` 之預設 `'none'`)、`tooLarge`(本體逾 64 MiB).
- 第 i 次重試前等待 `timeRetry × 3^(i−1)`,不超過 `timeRetryMax`;預設 3 次、1000、60000;`timeRetry` 為 0 者一律 0;成功時不多送請求、不多等待.
- **`Retry-After`**:429、503 附之且不超過 `timeRetryMax` 者改等其值(其間同一主機之他次呼叫亦等待);超過者不再重試.HTTP 2xx 而帶 10028 者不讀標頭,其他狀態帶 10028 者同 429.
- **停抓**(狀態由底層存於 `globalThis`,以主機〔含埠〕為單位,同一執行緒內跨下載器共用;`worker_threads` 之各執行緒與各行程各自獨立):`rateLimited` 用盡重試,或 429 之 `Retry-After` 超過 `timeRetryMax` ⇒ 於所示之時間(無則 10 分鐘,至多 24 小時)內,剩餘時間不超過該次呼叫之 `timeRetryMax` 者等待,超過者不送出而 reject `rateLimited`、`httpStatus` 與 `code` 為 `null`、`attempts` 只計已送出者.503 不停抓;403 之本體中斷用盡重試亦停抓(底層之規則,不另處理).
- 本體未收完即中斷:429 為 `rateLimited`(狀態 429),其餘任何狀態為 `network`、`httpStatus` 為 `null`;本體收完而非 JSON 者依狀態分類(2xx 為 `invalidResponse`).
- 失敗物件由 `requestError` 單一組出:`Error` 帶 `kind`、`httpStatus`、`code`(回應內之錯誤代碼,數字;底層只收字串,故於分類時轉為字串、回傳前轉回,底層自身之代碼如 `'ECONNRESET'` 不帶出)、`attempts`;`getResult` resolve `{ result, httpStatus, attempts }`,故有 `result` 而內容格式不符者(`invalidResponse(r)`:成交或波動指數之資料不是陣列、最早成交之時刻無效、`continuation` 無效)亦帶該次回應之實際狀態與次數,不另寫死;訊息 `request failed: kind[…] status[…] attempts[…]`,不帶網址與參數.
- 單一請求之逾時自送出至收完回應計(`timeRequest`,預設 60000);讀本體期間計時器仍在.
- **選項先落在底層之範圍**(dspec〈輸入參數之檢測機制〉;底層遇超出範圍者同步拋錯):無效者由 `rd.int` 改用預設,有效而大於底層上限者夾住(`retryTimes` 2147483647、`timeRequest` 300000);`inflight` 給底層之最大值 1000(本套件只限起始之間隔,不限並行).
- 盤點:`Grep "createRequester\(" src`(1 處);`Grep "kind: '" src/request.mjs`(`classifyResponse` 之 6 處、`invalidResponse` 1 處);`Grep "Math\.min\(" src/request.mjs`(2 處);`Grep "setTimeout|AbortController|headers\.get" src`(應無).
- 測試:`api-request` Q1~Q4、Q8、Q9、Q13~Q17、Q21、Q26~Q28;`api-download` D5、D16、D25;變異 R01~R04、R11~R13、R16~R19、R26~R28、R41、R48~R52、R54、R55、R59~R63.

### R5 `saveTrades` 之失敗與停止

- 停止本次執行之後續請求:`maintenance`(用盡重試)、`rateLimited`(用盡重試,或停抓期間而未送出);連續 `netFailTimes`(預設 3,0 為不停止)日皆為 `network`/`timeout`(中間有成功之日歸零,其餘種類之失敗亦歸零).未送之日列入 `failed`(`kind: 'notRequested'`、`attempts: 0`).
- 5xx 用盡、`invalidResponse`、`badRequest`、`pagingLimit`、`outOfRange`(R16)只列入 `failed`,不停止.
- 檔案寫入之錯誤(非請求失敗,無 `kind`)直接 reject,其後之日不處理(R18).
- 回傳 `{ days, saved: [{ day, n, dropped, pages }], skipped, failed: [{ day, kind, httpStatus, attempts }], halted }`.
- 測試:`api-download` D3、D4、D5、D18、D30.

### R6 節流

- 對同一主機相鄰兩次請求之起始至少相隔 `minGapMs`(預設 220),由底層之節制執行(`timeRequestGap`):同一執行緒內以主機(含埠)為單位共用,不分下載器;依呼叫次序取得起始權,前後兩次之間隔不同者取較大者;以**單調時鐘**計,不受系統時間往回撥之影響(日終之判定用牆上時鐘).不同主機(歷史、即時)互不等待.
- 某次之等待被拒絕或送出之函數同步拋錯者,其後者仍依序起始、仍照間隔(底層之保證,由其測試承接).
- 盤點:`Grep "timeRequestGap" src`(1 處);`Grep "timers\.(sleep|mono|timeout|cancel)" src`(應無:本套件不自寫等待).
- 測試:`api-request` Q5、Q11;`api-download` D7;變異 R53、R56~R58.

### R7 觀察回調 `opt.onTrace`(dspec〈計時器相關函數之觀察回調與測試〉)

- 單一擁有者 wsemi `getTrace`;請求端之事件由底層之事件轉譯(`src/request.mjs` 之 `EVENTS`:`wait` ⇒ `throttle`〔節流與停抓之等待〕、`result` ⇒ `attempt`、`retry` ⇒ `retry`;其餘不送出,底層之 `halt` 與 `saveTrades` 所送者同名而意義不同故亦不送);事件 `throttle { wait }`、`attempt { attempt, kind, httpStatus }`、`retry { attempt, wait, kind }`、`day { day, state, n, kind }`、`halt { day, reason }`;同步、凍結、回調之拋錯與 rejection 皆忽略、未給時不組事件.
- **重試、節流之等待與請求逾時不以實際延時核對**:`src/runtime.mjs` 之 `timers` 為可替換之物件屬性(預設為底層之 `realTimers`;日終之判定於使用當下取用,請求端於建立下載器時取用而交底層),測試以 `test/tools/fakeClock.mjs` 注入假時鐘.底層之等待與請求逾時皆經 `timers.timeout`,以「登記後同步呼叫 `fetch`」者為請求逾時:等待登記虛擬到期時刻,由 `setImmediate` 依到期先後推進,以事件與 `sleeps` 核對毫秒數;請求逾時不自動到期,測試以「伺服器已收到請求」為同步點後呼叫 `fireTimeouts()` 觸發(`api-request` Q8),並以 `pendingDelays()` 核對登記之毫秒數、`pendingTimeouts()` 核對請求結束後已取消.唯一之真實計時器為防懸置上限(伺服器端未觀察到連線中止時 10 秒後失敗).
- 殷鑑:舊版 Q8 以真實計時器(`timeRequest: 30`)逾時,排程雜訊下偶有請求尚未抵達伺服器即被中止(`closed.length === 2` 之斷言失敗,實測 1/410 次連跑;雜訊探測 1/300 次伺服器未收到請求),改為事件同步.
- 底層之節流與停抓狀態依時鐘物件分開,故每次 `installFakeClock()` 即為全新之狀態(前一案之停抓不影響後一案);同一案內於停抓之後再驗他事者,先推進時鐘至期滿.假時鐘之 `set` 往前時單調時鐘一併前進,往回只撥牆鐘.
- 測試:`api-request` Q2~Q8;`api-download` D3、D5、D7.

### R8 輸入之檢測(dspec〈輸入參數之檢測機制〉)

- opt 之逐鍵讀取一律經 wsemi `getOptReader`(1.9.91 起只讀一般物件之自有屬性、每鍵只取一次並快取),不自寫讀取函數;**每鍵對呼叫端之 opt 只讀一次**:入口之讀取器給 `keys`(全部業務鍵依序,`debug`、`funLog` 最後),交下層函數者以 wsemi `rd.pick(keys)` 取自該讀取器之快取(讀取拋錯之鍵仍帶為讀取即拋錯,故不得以展開運算子複製;皆為自有屬性,`Object.prototype` 帶同名唯讀屬性時亦成立),不把原 opt 再交下去;`optReader` 內一處須先放入 `client.log` 再以「給了者」覆蓋(值為 `undefined`、`null` 者不覆蓋),`rd.pick` 照帶空值而不能代替,維持自寫之 `pickOpt`;`count` 由 `readCount` 檢測,`saveTrades` 於入口檢測一次而以有效之值交各日之 `downloadTrades`,故警告至多一則,全部之日皆略過時亦有:嚴格之鍵用 `rd` 之嚴格類(列舉 `rd.strictEnum`、布林 `rd.strictBol`、有效數字 `rd.strictNum`,無對應者用 `rd.strict` 加判定函數),整數類執行參數用 `rd.int`(`iseint` 判定,通過後以 `cint` 轉數值,`-0` 以 0 計),其餘用 `rd`/`rd.read`;有效數字類(`minDte`)由 `rd.strictNum` 判定並轉數值;必須參數之時間戳以 `iseint` 判定後經 `toNum` 轉數值(數字字串去頭尾空白,`-0` 以 0 計);`opt.debug` 為 `true` 時警告(固定詞彙,不含輸入值;讀取拋錯之鍵亦警告;去重為每個行程每個函數與鍵一次,屬 wsemi 之行為).有執行參數之 `downloadTrades`、`saveTrades` 經 `optReader` 讀:呼叫時未給 `debug`、`funLog` 者沿用建立下載器時所給(`client.log`),給了以呼叫時為準;其餘函數之選項給了而無效即拋,無警告可沿用.
- 必須參數:`currency`、`kind`、`fdTrades`、`fp` 為非空字串(不含 NUL),`fdTrades`、`fp` 另不得為純空白、含純空白之段(`needPath`,wsemi `chkPath` 之 `nonBlank`)或含不成對之代理碼元(同函數之 `wellFormed`;無法以 UTF-8 表示,寫檔時被換成他字而落到另一個名稱);`tStart`、`tEnd` 為毫秒時間戳(`iseint` 之 `use: 'timestamp'`,即年份 0000~9999)且 `tEnd > tStart`;`dayStart` 為真實存在之 UTC 日(wsemi `isday`).無效即拋(Promise 者 reject),先於任何連網與寫檔,訊息 `invalid <名稱>: must be <種類>`,不帶輸入值.
- 嚴格之鍵(dspec〈輸入參數之檢測機制〉K3 例外;以 `rd` 之嚴格類讀,給了而無效或讀取拋錯即拋 `invalid opt.<鍵>: must be <種類>`,不改用預設):`hostHistory`、`hostLive`(下載來源;`readHost`)、`dayEnd`(下載範圍)、`moneyness`、`priceInCoin`、`minDte`(格之歸屬與權利金之意義)、`resolution`(取樣間隔).
- 給了即拋者(已移除之選項):`proxy`(網路出口;靜默忽略會使原本經代理之請求改為直連),`rd.status` 非 `'absent'`(給了非 `undefined`／`null` 之值,或讀取拋錯)皆拋固定訊息,見 R14.
- 給了而無效或讀取拋錯改用預設者:`minGapMs`、`retryTimes`、`timeRetry`、`timeRetryMax`、`timeRequest`、`timeGrace`、`netFailTimes`、`count`.
- **opt 本身(dspec §4 V4,使用者 2026-11-30 裁示丙)**:`undefined`、`null` 視為未給;須為一般物件(原型為 `Object.prototype` 或 `null`).非一般物件(陣列、函數、類別實例、`Map`、自訂原型之物件、原始值)或判型即拋錯(已撤銷之 Proxy)時:讀嚴格之鍵之入口拒(`WDwdataDeribit`、`saveTrades`、`aggregateTrades`/`cellKeyOf`/`summarizeRange`、`downloadVolIndex`/`saveVolIndex`;訊息 `invalid opt: must be a readable object`,由 `rd.strict` 拋,依各入口原通道),只讀執行參數之入口(`makeClient`、`downloadTrades`)各鍵視為未給而用預設、不拋.不改寫呼叫端之物件.
- 盤點:`Grep "rd\.strict(Enum|Bol|Num)?\(|rd\.int\(|rd\.status\(" src` 共 16 處(各檔數:`aggregate.mjs` 3、`opts.mjs` 3、`request.mjs` 5、`trades.mjs` 4、`volIndex.mjs` 1;即嚴格類 6 處——`aggregate.mjs` 之 `rd.strictEnum`、`rd.strictBol`、`rd.strictNum` 各 1,與用 `rd.strict` 加判定函數者 3:`readHost`〔網址;經 `WDwdataDeribit.mjs` 讀 `hostHistory`、`hostLive`〕、`trades.mjs` 之 `dayEnd`〔日字串〕、`volIndex.mjs` 之 `resolution`〔`'1D'` 或正整數之混合〕,wsemi 無收拒與訊息皆相同之單一函數,故維持;`rd.int` 8 處——`request.mjs` 5、`trades.mjs` 3;`rd.status` 2 處——`rejectProxy`、`pickOpt`);`Grep "readStrict|readInt|function readIntOpt" src`(應無);`Grep "getOptReader\(|optReader\(" src` 之呼叫共 8 處,`getOptReader(` 6 處(`opts.mjs` 之 `optReader` 內 2,`aggregate.mjs`、`request.mjs`、`volIndex.mjs`、`WDwdataDeribit.mjs` 各 1)皆給 `keys`,`optReader(` 2 處(`trades.mjs`);`Grep "need(Str|Path)\('(fp|fdTrades)'" src` 4 處皆為 `needPath`.
- 測試:`unit-aggregate` A4、A15(口徑三鍵之預設);`api-request` Q6、Q10、Q23;`api-download` D2、D6、D8、D9、D20~D22、D24、D34、D36、D39;變異 O15~O19、R42、T84~T88、T98、V21、W10~W12、R43、T89、A11~A13、A16~A19、A30、T24、T25、T29、T30、V06、V07、V13、V14、W07、W08、O01~O04、O06~O14、R11~R13(O08 之 `toNum` `-0` 以 0 計經公開函式不可觀察,由 A4 直接核對 `toNum`/`needTs`).
- 變更紀錄:2026-12-01(wsemi 1.9.91,第 789 項)自寫之 `readStrict`、`readInt` 改用 `rd.strict`、`rd.int` 並刪除;`readHost` 改經 `rd.strict`、`rejectProxy` 改以 `rd.status` 判定.行為改變:嚴格之鍵讀取拋錯由「視為未給」改為拒;讀嚴格之鍵之入口遇 opt 非一般物件由「讀其屬性/視為未給」改為拒;`proxy` 讀取拋錯由「視為未給」改為拒;執行參數之入口遇非一般物件之 opt 不再讀其屬性(wsemi 1.9.91 `getOptReader` 之改變).2027-01-01(wsemi 1.9.135)`readCfg` 之三鍵改用 `rd.strictEnum`、`rd.strictBol`、`rd.strictNum`,自寫之 `isPosNum` 刪除;對拍 1,143 組(其中拒絕 1,046)之值、訊息、讀取次數皆同,無行為改變.

### R9 彙整(純函式)

- 格之鍵 `${C|P}${B|S}|${價性級}|${日數級}`,值 `[口數, 權利金, Σ iv × 口數, 有 iv 之口數, 筆數]`;界之表 `M_EDGES_PCT`、`M_EDGES_STD`、`D_EDGES`(恰在界上歸較高之級);到期日 08:00 UTC,到期當刻入格、其後不入格.
- 無從歸格者(含非物件、不存在之到期日)計入 `skipped`;`'std'` 須有正之 iv,價平(履約價等於指數價)之標準化價性恆為 0,其餘於除數下溢為 0 時依正負歸最外級;`priceInCoin` 決定權利金乘不乘指數價;價非正者權利金以 0 計;欄值之型別規則見 R17.
- `summarizeCells`:分母為 0 者 `NaN`(含分子非 0 之不一致格);格之格式不符即拋(前 4 值以索引逐一檢查:`every`、`forEach` 等會略過陣列之空洞);`cells` 只收一般物件(R17).
- `summarizeRange` 先檢查必須參數,再檢查口徑選項(`readCfg`),才讀檔.
- 盤點:`Grep "\.(every|some|forEach)\(" src` 只應有 `summarizeCells` 之 `[0, 1, 2, 3].some`,與下載端判定[整頁之時刻皆不可用]之 `res.trades.some`、`data.some`(對象為 JSON 解析所得,沒有空洞).
- 手算值為斷言依據(`unit-aggregate` A3、A5、A6、A13、A14;`api-download` D22),變異 A28、A29、W10,餘見下.

### R10 波動指數

- 每次回應之 `continuation` 為下一次可直接當迄(含)之時刻,直到無 `continuation`(未給、`null`)、為 0、該次沒有任何點,或 `continuation ≥ 本次之迄`(不前進即停止,防無窮續頁);`continuation` 先以 `isenum` 判定並轉為數值才比較與送出(兩個數字字串之比較為字典序),給了而不是者為回應格式不符(R4),此判定先於該次有沒有點;點之時刻不是有限之數字(含數字字串)者略過,其後才去重、排序、篩選;某次回應有點而沒有一點之時刻可用者為回應格式不符(不得當成無資料:`saveVolIndex` 會以只有欄名之檔取代既有檔;逐筆成交同,主控 2026-12-29);依時刻去重(重疊之頁)、遞增排序、範圍外之點濾除;區間為半開 `[tStart, tEnd)`(R13),送交易所之 `end_timestamp` 仍為 `tEnd`(交易所之迄為含,此請求形式已實連驗證;不改送 `tEnd − 1` 以免依賴未驗證之邊界行為),恰在 `tEnd` 之點於本端濾除(`p[0] < tEnd`).
- `resolution` 預設 3600,秒數(正整數)或 `'1D'`;`saveVolIndex` 先寫暫存檔再改名(R18),回傳之各值先組好才寫檔,整檔重寫,範圍內無資料時為只有欄名之檔.
- 測試:`api-download` D8(半開邊界、相鄰區間相接、`continuation` 各形)、D10、D17、D19、D27、D29;變異 V02、V03、V09~V12、V15~V20、V22~V26.

### R11 測試之配置與守則

- 前綴 `unit-`、`api-`;假伺服器只聽 `127.0.0.1` 之系統配發埠(`test/tools/fakeServer.mjs`),不連外;測試設 `NO_PROXY` 使內建之 `fetch` 於 `NODE_USE_ENV_PROXY=1` 之環境下不走代理.
- 環境變數之代理須另起行程,以手動工具核對(不入 `npm test`):`node test/tools/envProxy.mjs`.
- 暫存於 `test/_tmp/api-download/`,測完即刪;測試不寫 `./tmp/`.
- 實連(Deribit 公開端點)不入自動測試,只在需要核對時手動實跑一次,以最小樣本(不得大量下載).
- 假時鐘包一層 `globalThis.fetch`(用以分辨請求逾時之計時器),測試須替換 `fetch` 者一律用其 `mockFetch`,不得自行指定.
- 節流之迴圈、計時器之取消、起始權之交出屬底層,不在本套件重複測;本套件只驗經 `makeClient` 可觀察之結果.
- 變異:`test/tools/mutants.mjs`(鏡像副本,不改動套件內檔案;錨點不唯一報 ANCHOR-FAIL);每次改碼後重跑全部.

### R12 發布與建置(dspec〈自有套件之發布與建置腳本〉、〈自有套件之npm發布範圍〉)

- 型 A:`script.txt` 為使用者維護,agent 不改;`toolg/` 為標準寫法(`gDistRollup.mjs` 以 `./src`、`./dist`,入口 `WDwdataDeribit.mjs`,產出 `dist/w-dwdata-deribit.umd.js`;`external`/`globals` 為 `path`、`fs`、`zlib`、`crypto`:底層 `w-dwdata-source` 內嵌於產物,同家族各套件同一寫法).
- 本套件為 Node 端(用 `fs`、`zlib`),**仍產 `dist/`**:`script.txt` 之 `gDistRollup`、`genDocsDist` 列為標準 A 型,`package.json` 之 `main` 指向 `dist/w-dwdata-deribit.umd.js`(同 w-dwdata-binance 等 Node 端自有套件);`dist/`、`docs/` 於發布時由發布列自動產製,不列為待辦.
- 不提供 `.npmignore`(無外部執行檔、無 ≥10MB 之非程式碼資料夾).
- 公開庫:程式、測試、`sgud/`、README、註解不得含使用端之專案名、本機路徑、內網位址.
- 盤點:主控之去識別檢查工具(private-guard)應為 CLEAN;`git status` 不應有 `dist/`、`docs/` 以外之非預期產物.

### R13 區間語意:全套件統一為半開 `[tStart, tEnd)`(主控 2026-11-27 複審之要求;套件尚未發布,不相容舊行為)

- 凡以毫秒時間戳 `tStart`、`tEnd` 給區間者——`downloadTrades`、`readTrades`、`summarizeRange`、`downloadVolIndex`、`saveVolIndex`——一律半開:恰在 `tStart` 之資料入、恰在 `tEnd` 之資料不入;`tEnd` 須大於 `tStart`(`needRange`).
- 理由:原型之成交為半開而波動指數為含兩端,使用端以相同之日界呼叫兩者時,邊界點於相鄰兩日各出現一次.統一後相鄰區間 `[a, b)`、`[b, c)` 之結果相接,不重複、不遺漏.
- `saveTrades` 之 `dayStart`、`opt.dayEnd` 以 UTC 日為單位(含 `opt.dayEnd` 該日),不屬時間戳區間,不改.
- README 之區間語意只在〈Time ranges〉一處說明,各函式之列只寫「區間內」.
- 盤點(各函式之端點判定處,皆應為 `< tEnd` 或 `≤ tEnd − 1`):`Grep "needRange|endInc|r\.ts <|b - 1|p\[0\] <" src`(共 `trades.mjs` 之 `endInc`、`r.ts < b`、`readTrades` 之 `dayOfTs(b - 1)` 與 `volIndex.mjs` 之 `p[0] < b`);`Grep "<= b|\[tStart, tEnd\]" src README.md g-ETH.mjs`(應無;`<= endInc` 僅 `trades.mjs` 一處,`endInc` 即 `tEnd − 1`).
- 測試:`api-download` D1(成交下載之迄點與起點)、D3(讀取之迄點、起點與跨日界之缺日)、D8(波動指數之半開邊界、相鄰區間相接、相鄰兩檔之資料列相接);變異 T02、T03、T15、T16、T18、V02、V03、V09~V12(`V10` 為改回含迄點).

### R14 HTTP 用戶端:Node 內建之 `fetch`(主控 2026-11-30:以內建 fetch 取代 axios;1.0.6 之後之版本,破壞性變更)

- **單一擁有者**:`fetch` 之呼叫在底層之 `createRequester`(R4),本套件不自行呼叫;`headers` 只帶 `Accept: application/json`(底層不送 `User-Agent` 之設定,故為 `fetch` 之預設);回應本體為位元組,由 `parseBody` 以 UTF-8 解碼(去 BOM)後 `JSON.parse`.
- **查詢字串須與 1.0.6(axios)逐字相同**(`encodeQuery`、`withQuery`):`encodeURIComponent` 後 `:`、`$`、`,` 還原,空白為 `+`;值為 `undefined`／`null` 之參數不帶,全部不帶時網址不加 `?`;無法編碼之值(孤立之代理碼元)者 `withQuery` 回 `null`,底層據以不送出,分類為 `network`、`attempts` 為 0.**不用 `URLSearchParams`**(與 axios 差 `! $ ' ( ) , : ~` 8 個字元,且把孤立之代理碼元換成 U+FFFD 後照送).唯一之差異為單引號:`fetch` 之網址解析固定編為 `%27`.
- **逾時**:`timeRequest` 之逾時為 `timeout`;`fetch` 內建之閒置逾時(`UND_ERR_HEADERS_TIMEOUT`、`UND_ERR_BODY_TIMEOUT`,各 300 秒)亦歸 `timeout`;連線建立逾時(`UND_ERR_CONNECT_TIMEOUT`,10 秒,含 TLS 交握;`ETIMEDOUT` 同)亦歸 `timeout`(底層之分類;1.0.36 以前為 `network`.`saveTrades` 對兩者之處置相同,R5).內建之三個上限無法以不加依賴之方式調整;`timeRequest` 大於 300000 者以 300000 計(R4).
- **代理**:`opt.proxy` 已移除,`WDwdataDeribit` 於建立時以 `rejectProxy`(`src/opts.mjs`)拒絕非 `undefined`／`null` 之值與讀取拋錯者(R8),訊息固定 `invalid opt.proxy: not supported, use NODE_USE_ENV_PROXY=1 with HTTPS_PROXY`,先於連網;環境變數之代理只在 `NODE_USE_ENV_PROXY=1` 或 `--use-env-proxy` 時由 Node 套用(只認值 `1`;不讀 `ALL_PROXY`;只設 `HTTP_PROXY` 時 https 亦經該代理;經代理一律以 `CONNECT`).套件不得自行指定 `dispatcher` 或讀代理之環境變數.
- **已知差異(內建行為,不修)**:fetch 規格封鎖之埠不送出(`network`);407 為 `network`(1.0.6 為 `httpError`);421 由 fetch 自動重送一次;101、204／304 帶本體、`Content-Length` 之後有多餘位元組、`compress` 編碼之處置依 fetch;回應之 `continuation` 若為物件或陣列(不合規之回應),以回應格式不符 reject(R10;1.0.6 依 axios 之巢狀序列化而續頁).README〈Breaking changes〉同步載明使用端會遇到者.
- 盤點:`Grep "fetch\(" src`(只應為 `src/request.mjs` 之 `rq.fetch(` 一處);`Grep "redirect" src`(應無:依底層之預設 `'none'`);`Grep "dispatcher|HTTP_PROXY|undici|URLSearchParams" src`(只應有說明之註解與固定訊息).
- 測試:`api-request` Q10(代理之拒)、Q12 與 Q18(查詢字串)、Q13(轉址與狀態)、Q14(本體)、Q15(逾時涵蓋本體)、Q16(Retry-After)、Q17(內建逾時之分類,以拋出同形錯誤之替身)、Q27(本體上限);`api-download` D9;手動 `node test/tools/envProxy.mjs`(環境變數之代理,6 案);變異 R26、R35、R51、R62、Q01~Q10、W07、O01、O09~O11.
- 改本條之實作時,以改前版之 src 複本與**自建之發布檔**兩者對同一假伺服器逐案比對請求紀錄、回傳、事件、等待與落檔(對拍工具不入版控;作法見經驗檔).1.0.6 之發布檔(`main` 所指)打包 axios 之瀏覽器版(實際經內建 `fetch`),`opt.proxy` 與代理之環境變數在其中本就不生效,行為與其 src 不同.

### R15 日期處理用 wsemi 之日期函數(使用者 2026-12-03 裁示,第 846 項;dspec〈自有套件之共用依賴宣告〉二)

- 不自寫曆法運算:毫秒時間戳所屬之 UTC 日用 `date2dayTZ(ts, 'UTC')`(`dayOfTs`;範圍外與無效者為空字串);日字串之判定用 `isday`(`dayStart`、`opt.dayEnd`);日之清單用 `getTimeBetween(起, 迄, 'days')`(起訖相同回單一日、起晚於迄回空陣列,故 `wsemi` 須 `^1.9.97` 起);加減日用 `addDay`.日字串為固定寬度之標準寫法,先後以字串比較.
- 清單之兩端須為有效之日字串:`getTimeBetween` 遇無效回 `[]`(靜默得空清單).`readTrades` 以 `needRange` 限時間戳於年份 0000~9999,`dayOfTs(a)`、`dayOfTs(b − 1)` 恆為標準寫法;放寬時間戳之範圍前須先處理此點.
- 已知差異(不修):系統時鐘使 `now − timeGrace` 超出年份 9999 時,`dayOfTs`、`addDay` 回 `''`,`saveTrades` 視為沒有已完整之日(`days: 0`、不送請求);原毫秒算法此時仍會下載指定 `dayEnd` 內之日、未指定 `dayEnd` 則拋 `invalid tEnd`.實際環境不可達,不另加分支(D11 釘住).
- 日清單由 `getTimeBetween` 一次建出:10 年(3,653 日)約 3 ms;一萬年之極端範圍約數秒、約 280 MiB(逐日產生之舊寫法不需預先配置),不另處理.
- 維持自寫者與理由:`tsOfDay`(UTC 日之起點毫秒;輸入已通過 `isday`);`parseInstrument` 之到期日(`DDMONYY` 之月名,`Date.UTC`);`DAY`(一個 UTC 日之毫秒長度,`downloadTrades` 之迄與距到期日數,屬時間長度而非曆法);`saveVolIndex` 回傳之 ISO 時刻字串.
- 盤點:`Grep "Date\.|new Date|toISOString|getUTC|setUTC" src` 只應有:`trades.mjs` 之 `Date.UTC`(到期日;其上一行說明溢位之註解)、`tsOfDay`、`volIndex.mjs` 之 `toISOString`,以及 `WDwdataDeribit.mjs` JSDoc 範例;`Grep "from 'dayjs|isDayStr" src test package.json` 應無.
- 測試:`api-download` D11(跨月跨年、閏年與世紀年、起訖相同、起晚於迄、寬限跨年界、年份 0000~0099、時間戳兩端與超界、非真實存在之日)、D6;`unit-aggregate` A2;變異 T08、T09、T18、T26、T31~T39.

### R16 交易所供應範圍(Gitea #395,使用端需求:回空之日曾被存成「完整、0 筆」)

- **事實(2026-12-22 實連歷史主機)**:公開查詢只供應最近約 2 年(官方公告:日後停止供應);早於供應範圍回 200、`trades: []`、`has_more: false`,不是錯誤.抽查 ETH、BTC、USDC、USDT 之 `option`、`future`、`spot`、`option_combo`、`future_combo` 共 10 種組合,現存最早成交皆在 2024-11-21 UTC(00:00:00.708 ~ 00:33:10),前一日回空 ⇒ 界在 UTC 日界,界線當日之首筆成交晚於 00:00.波動指數走即時主機,不受此限.
- **單一判定**(`src/trades.mjs` 之 `isBeforeServed`):`start`=來源現存最早成交之時刻(`getTradesStart`),`ts` 早於供應範圍 ⇔ `start` 為 `null`,或 `start` 所屬 UTC 日之起點晚於 `ts`.`downloadTrades`、`saveTrades` 共用,不各寫.
- **`getTradesStart(currency, kind)`**:`start_timestamp: 0`、`count: 1`、遞增;回毫秒時間戳(數字,`iseint` 之 `use: 'timestamp'`)或 `null`;回應格式不符 reject `kind: 'invalidResponse'`.
- **`downloadTrades`**:第 1 頁之首筆有效成交不在 `tStart` 所屬 UTC 日(含整頁無有效成交)才查 1 次,於續頁之前;早於供應範圍 reject `outOfRange`(固定訊息,不帶輸入值,指明 `getTradesStart`).首筆即在起點當日者不多送請求.
- **`saveTrades`**:只於回空之日查;每次執行至多**成功**查 1 次(查詢失敗者該日照其失敗種類列入 `failed`,下一個回空之日再查);查詢結果與該次之 `downloadTrades` 共用(內部參數 `getStart`,不對同一事查兩次);早於供應範圍之日不寫檔、列 `outOfRange`,其後同類之日不送請求;範圍內確實無成交之日寫 0 筆檔;`halted` 之後為 `notRequested`;回空之日而 `start` 在同日(矛盾)⇒ `outOfRange`.
- **已知限制**:界線改為非 UTC 日界時,界線當日可能只取得部分而存成完整;查得之 `start` 於一次執行內沿用,執行期間界線越過某日者該日仍可能寫 0 筆.舊版已寫下之不實 0 筆檔由使用端依 README〈History range〉處理(套件不自動刪檔);最早成交晚於界線之幣別與種類,其最早成交之前、仍在供應範圍內之日亦列 `outOfRange`(分不出「尚未有成交」與「已不供應」,從嚴).
- 盤點:`Grep "isBeforeServed|outOfRange\(\)|getStart|startOfSource" src`(只應在 `src/trades.mjs`:定義各 1,`isBeforeServed` 呼叫 2 處〔`downloadTrades`、`saveTrades`〕,`outOfRange()` 拋出 2 處).
- 測試:`api-download` D1、D12~D16;變異 T40~T71、W09.

### R17 欄值之型別與形狀(第 1490 項併修:靜默得錯值四處)

- `tradesOfCsv`:時刻欄與其餘數值欄(`amount`、`price`、`iv`、`index`、`mark`)同一判準:不是十進位之有限數字(wsemi `isenum`;純空白、`0x10`、`abc`、`Infinity`、溢位與下溢者皆不是)⇒ 拋 `invalid trade file: unexpected row`;空字串於時刻欄亦拋,於其餘數值欄為無值(`null`).不直接用 `Number(…)`(`' '` 為 0、`'0x10'` 為 16).
- `parseInstrument`:到期日不存在(`31FEB24`、`0JAN24`)⇒ `null`(wsemi `isday`;`Date.UTC` 會溢位成另一日).
- `summarizeCells`:只收一般物件(wsemi `isPlainObj`;可為空物件),`Map`、`Date`、類別實例、自訂原型 ⇒ 拋 `invalid cells`(其無自有鍵,逐鍵檢查一項都不做而得 `total: 0`).
- `aggregateTrades`、`cellKeyOf`:`ts`、`amount`、`index` 須為有限數字(`Number.isFinite`,數字字串不收;`amount`、`index` 另須為正),否則無從歸格;`price`、`iv` 非正之有限數字者視同無值.
- 查過之 wsemi 判定函數(`isnum`、`isnbr`、`ispnum`、`isint`、`iseint` 等)皆接受數字字串,無「有限之數字型別」者,故用原生 `Number.isFinite`.
- 測試:`unit-aggregate` A7~A10、A12、`api-download` D4;變異 T72~T76、T81、A05~A07、A20~A25.

### R18 寫檔:原子寫入、占用重試、固定訊息

- `src/files.mjs` 之固定訊息錯誤以 wsemi `genErr(<碼>, <訊息>)` 建立;只有 `attempt`(轉換原生錯誤)不用,因其碼可能沒有而 `genErr` 之碼須為非空字串.
- 套件寫出之檔只有兩種,各一站點:每日檔(`src/trades.mjs` 之 `writeDayFile`,wsemi `fsWriteBufferAtomic`)與波動指數檔(`src/volIndex.mjs` 之 `saveVolIndex`,wsemi `fsWriteTextAtomic`);結果一律經 wsemi `chkFsResult` 轉為拋錯.不自寫暫存檔、改名與清除.
- **下載前先查位置能否寫**(`src/files.mjs` 之 `chkTarget`;`saveVolIndex` 1 處、`saveTrades` 對範圍內尚無檔之每一日):判準、訊息、錯誤碼同寫檔函數,不能寫即不送請求;最近之既存上層由 `chkParent` 以原路徑之 `path.dirname` 逐層交作業系統判定(不先化簡 `..`:`連結/..` 於 POSIX 為連結所指之上層,Windows 先以字面消去),某層跟進連結為不存在而其本身為連結(懸空)者 `ENOENT`;寫檔函數於寫檔當下另查一次(兩者之間位置可能改變).最末段為空、`.`、`..` 或只有磁碟代號者,與 Windows 上不得建立之名稱(wsemi `chkPath` 之 `winName`,以絕對路徑判)無 `code`.不用 wsemi `fsChkFileTarget`:它回說明字串而無錯誤碼,且拒收寫檔函數照寫之帶副檔名保留名(如 `con.csv`),會改變既有行為.檔名含不合法字元或過長者不先查,仍於寫檔時失敗(`ENOENT`).
- **輸出位置於呼叫當下定案**(dspec〈輸入參數之檢測機制〉V25;`src/toAbsPath.mjs`):檢測之後、任何等待之前轉為絕對路徑,其後之查檔與寫檔只用該值;回傳與訊息本就不帶路徑.含 `..` 者之擇一:Windows 以 `path.resolve`,其他平台只接上工作目錄而不消去 `..`(其前可能為連結,交系統判定,同 `chkParent`);已為完整路徑者原樣交回;取不到工作目錄者交回原字串,由其後之檔案操作回報.不用 wsemi `fsGetAbsPath`:以分隔字元結尾之相對路徑(如 `./data/`,為有效之 `fdTrades`)它保留該分隔字元而 `path.resolve` 去除,兩者之值不同(2027-01-02 對拍 49 種輸入,13 種不同,其中有效者 4 種).收路徑之對外入口全集 4 個:`saveTrades`(`fdTrades`)、`saveVolIndex`(`fp`)已套;`readTrades`、`summarizeRange`(`fdTrades`)刻意不套:兩者自呼叫至返回皆同步,其間沒有等待.盤點:`Grep "toAbsPath\(" src` 之呼叫 2 處(`trades.mjs`、`volIndex.mjs` 各 1);新增收路徑而含 `await` 之入口時同形套用並加切換工作目錄之案.
- 暫存檔在同資料夾,名為 `<檔名>.<pid>-<時間>-<隨機碼>.tmp`,每次寫入各異:同一行程之多個執行緒(`process.pid` 相同、模組層之序號各自自 1 起)存同一檔時不共用暫存檔.只以 `pid` 或 `pid` 加序號命名者會互相改走對方之檔(得 `ENOENT`,或存下對方之內容).
- 改名遇占用類錯誤(`EPERM`、`EBUSY`、`EACCES`)重試至多 3 次(50、100、150 毫秒,同步等待);重試用盡、磁碟已滿等 ⇒ 拋固定訊息(`failed to write the trade file`、`failed to write the volatility index file`),只帶 `code`(系統錯誤碼;`wsemi` 1.9.128 起,位置為資料夾者 `EISDIR`、為連結者 `EINVAL`、上層為檔案者 `ENOTDIR`,原依序為無、無、`EEXIST`;Windows 上路徑含保留裝置名或以點、空白結尾之名稱者拒寫,無 `code`),不帶路徑、無 `kind`;目標維持原內容,暫存檔清除(清除亦重試;仍被占用者留下).
- 兩方同時寫同一檔:結果為其中一方之完整內容;互搶目標仍可能於重試用盡時失敗(占用類),不保證雙方皆成功.
- 盤點:`Grep "fsWrite|chkFsResult\(" src`(`import` 之外只應有上列兩處,與 `src/files.mjs` 之 `chkFsResult(fsGetEntryKind(…), msg)` 3 處);`Grep "writeFileSync|renameSync|unlinkSync|mkdirSync|\.tmp" src` 應無.
- 測試:`api-download` D4(年份夾之位置為檔案,`ENOTDIR`)、D17(波動指數:短暫占用、持續占用、位置為資料夾〔`EISDIR`〕)、D18(每日檔:短暫占用、持續占用且首次清除亦被占用、下次執行補存)、D19(兩個執行緒同時存同一檔,`test/tools/volWorker.mjs`:每輪於改名前會合並回報等不到對方之次數,先斷言該次數為 0〔到場計數在一前一後執行時亦滿,不足以證明同時〕,再斷言 0 次 `ENOENT` 而非 0 次失敗);D23(下載前即拒、寫檔當下另查)、D31(上層為懸空之連結)、D33(路徑含 `..`;先化簡 `..` 之改法只在 POSIX 可觀察,故不列入變異表,改本處時須於 Windows 與 Linux 各跑一次)、D37、D38(呼叫後立即切換至有同名項目之資料夾,`test/tools/chdirWorker.mjs`;切換只在子行程內)、`unit-toAbsPath` P1~P3(兩種平台之規則,以指定之路徑模組驗);變異 T103、T104、V27、V28、B01~B04、F03~F05、F07、F09、F13、T28、T78、V15、V16(T28、V16 之直接寫入照常建立上層資料夾,只改「非原子、不重試」一項).占用以真的開著檔重現(Windows;其他平台改名不受開檔影響,改拋同形之錯誤).
