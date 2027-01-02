//w-dwdata-deribit: 合約名之解析、成交之正規化與CSV、價性與日數之分級、格之彙整、基本量; 資料為手造(各值相異)
import assert from 'assert'
import vm from 'vm'
import { parseInstrument, normalizeTrade, csvOfTrades, tradesOfCsv, fpOfDay, dayOfTs, tsOfDay } from '../src/trades.mjs'
import { M_EDGES_PCT, M_EDGES_STD, D_EDGES, binOf, readCfg, cellKeyOf, aggregateTrades, cellSum, summarizeCells } from '../src/aggregate.mjs'
import { toNum, needTs } from '../src/opts.mjs'


describe('unit-aggregate', function() {

    let near = (a, b) => Math.abs(a - b) < 1e-9
    let ts = Date.UTC(2023, 4, 30, 8)
    let mk = (name, dir, amount, price, iv, index = 2000, at = ts) => ({ ts: at, id: `${name}-${dir}-${amount}`, name, dir, amount, price, iv, index, mark: price })

    it('A1 parseInstrument、normalizeTrade: 合約名之解析與成交之正規化', function() {

        //到期日08:00 UTC; 履約價可帶小數(. 或d)
        let p = parseInstrument('ETH-9JUN23-1850-P')
        assert.ok(p.base === 'ETH' && p.expiry === Date.UTC(2023, 5, 9, 8) && p.strike === 1850 && p.type === 'P', `解析不符 ${JSON.stringify(p)}`)
        assert.ok(parseInstrument('ETH-27DEC24-2500.5-C').strike === 2500.5 && parseInstrument('XRP_USDC-27DEC24-0d5-C').strike === 0.5 && parseInstrument('XRP_USDC-27DEC24-0d5-C').base === 'XRP_USDC', '小數履約價不符')
        assert.ok(parseInstrument('ETH-27DEC24-2500-C').type === 'C' && parseInstrument('ETH-1JAN25-100-C').expiry === Date.UTC(2025, 0, 1, 8), '買權或日期不符')
        assert.ok(parseInstrument('ETH-PERPETUAL') === null && parseInstrument('ETH-9XXX23-1850-P') === null && parseInstrument(undefined) === null && parseInstrument(7) === null && parseInstrument('ETH-9JUN23-1850-X') === null, '不合之名稱應為null')

        //正規化: 欄名對應; 缺隱含波動率者為null; 主動方不明者dir為null; 缺時刻、編號或合約名者整筆為null
        let raw = { trade_seq: 5, trade_id: 'ETH-77', timestamp: ts + 123, tick_direction: 1, price: 0.0125, mark_price: 0.0121, iv: 61.5, instrument_name: 'ETH-9JUN23-1850-P', index_price: 1901.25, direction: 'buy', amount: 3.5 }
        assert.deepStrictEqual(normalizeTrade(raw), { ts: ts + 123, id: 'ETH-77', name: 'ETH-9JUN23-1850-P', dir: 'buy', amount: 3.5, price: 0.0125, iv: 61.5, index: 1901.25, mark: 0.0121 })
        let n2 = normalizeTrade({ ...raw, iv: undefined, direction: 'zero_minus' })
        assert.ok(n2.iv === null && n2.dir === null && n2.amount === 3.5, '缺欄之處置不符')
        assert.ok(normalizeTrade({ ...raw, trade_id: 12345 }).id === '12345', '數字編號應轉為字串')
        assert.ok(normalizeTrade({ ...raw, trade_id: undefined }) === null && normalizeTrade({ ...raw, timestamp: NaN }) === null && normalizeTrade({ ...raw, instrument_name: 7 }) === null && normalizeTrade(null) === null && normalizeTrade('x') === null, '缺必要欄者應為null')

        //編號或合約名含逗號、換行者無法存為CSV, 整筆為null
        assert.ok(normalizeTrade({ ...raw, trade_id: 'a,b' }) === null && normalizeTrade({ ...raw, trade_id: 'a\nb' }) === null && normalizeTrade({ ...raw, instrument_name: 'ETH,1' }) === null, '含逗號或換行者應為null')

    })

    it('A2 csvOfTrades、tradesOfCsv、fpOfDay、日字串: 每日檔之內容來回一致', function() {
        let rows = [
            { ts: ts + 1, id: 'ETH-1', name: 'ETH-9JUN23-1850-P', dir: 'buy', amount: 3.5, price: 0.0125, iv: 61.5, index: 1901.25, mark: 0.0121 },
            { ts: ts + 2, id: 'ETH-2', name: 'ETH-30JUN23-2300-C', dir: 'sell', amount: 12, price: 0.0005, iv: null, index: 1899.01, mark: null },
            { ts: ts + 2, id: 'ETH-3', name: 'ETH-9JUN23-1700-P', dir: null, amount: 0.1, price: 0.2, iv: 102.33, index: 1899.02, mark: 0.1987 },
        ]
        let text = csvOfTrades(rows)
        assert.ok(text.split('\n')[0] === 'ts,id,name,dir,amount,price,iv,index,mark' && text.split('\n').length === 5, 'CSV之欄名或列數不符')
        assert.deepStrictEqual(tradesOfCsv(text), rows)
        assert.deepStrictEqual(tradesOfCsv(csvOfTrades([])), [])
        assert.throws(() => tradesOfCsv('a,b,c\n1,2,3\n'), /unexpected header/)

        //列之欄數不符或時刻非數字: 檔案損毀, 拋錯且訊息不帶內容
        let head = 'ts,id,name,dir,amount,price,iv,index,mark\n'
        assert.throws(() => tradesOfCsv(`${head}1,ETH-1,ETH-9JUN23-1850-P,buy,1,2,3\n`), (e) => /unexpected row/.test(e.message) && !/ETH-1/.test(e.message))
        assert.throws(() => tradesOfCsv(`${head}abc,ETH-1,ETH-9JUN23-1850-P,buy,1,2,3,4,5\n`), /unexpected row/)
        assert.throws(() => tradesOfCsv(`${head}1,ETH-1,ETH-9JUN23-1850-P,buy,1,2,3,4,5,6\n`), /unexpected row/)
        assert.ok(fpOfDay('/x/trades', '2024-03-01').replace(/\\/g, '/') === '/x/trades/2024/2024-03-01.csv.gz', `每日檔之路徑不符 ${fpOfDay('/x/trades', '2024-03-01')}`)

        //日之起點與時間戳所屬之UTC日(日字串之判定由wsemi之isday, 於saveTrades之dayStart、dayEnd核對, 見api-download D6、D11)
        assert.ok(tsOfDay('2024-03-01') === Date.UTC(2024, 2, 1) && tsOfDay('0099-12-31') === -59011545600000, '日之起點不符')
        assert.ok(dayOfTs(Date.UTC(2024, 2, 1) - 1) === '2024-02-29' && dayOfTs(Date.UTC(2024, 2, 1)) === '2024-03-01' && dayOfTs(-1) === '1969-12-31', '時間戳所屬之日不符')
        assert.deepEqual([NaN, Infinity, Date.UTC(10000, 0, 1), undefined, null].map(dayOfTs), ['', '', '', '', ''])
    })

    it('A3 binOf、cellKeyOf: 價性級(百分比與標準化)與日數級', function() {

        //恰在界上歸較高之級; 最低級0、最高級=界數
        assert.ok(binOf(-0.3, M_EDGES_PCT) === 0 && binOf(-0.20, M_EDGES_PCT) === 1 && binOf(0, M_EDGES_PCT) === 4 && binOf(0.02, M_EDGES_PCT) === 5 && binOf(0.5, M_EDGES_PCT) === 8, '價性級不符')
        assert.ok(binOf(0.5, D_EDGES) === 0 && binOf(1, D_EDGES) === 1 && binOf(29.9, D_EDGES) === 4 && binOf(30, D_EDGES) === 5 && binOf(500, D_EDGES) === 7, '日數級不符')
        assert.ok(binOf(-2, M_EDGES_STD) === 1 && binOf(-2.01, M_EDGES_STD) === 0 && binOf(0.19, M_EDGES_STD) === 4 && binOf(2, M_EDGES_STD) === 8, '標準化之價性級不符')

        //百分比: 指數價2000、履約價1800之賣權(ln(0.9)= −0.105 ⇒ 第1級)、距到期10日(第3級)、主動賣
        let t = mk('ETH-9JUN23-1800-P', 'sell', 5, 0.01, 60)
        assert.ok(cellKeyOf(t) === 'PS|1|3' && cellKeyOf(t, { moneyness: 'pct' }) === 'PS|1|3', `格之鍵不符 ${cellKeyOf(t)}`)
        assert.ok(cellKeyOf(mk('ETH-9JUN23-2300-C', 'buy', 5, 0.01, 60)) === 'CB|7|3', '買權之鍵不符')

        //到期當刻(08:00:00.000)入格(日數級0)、其後1毫秒即不入格
        assert.ok(cellKeyOf({ ...t, ts: Date.UTC(2023, 5, 9, 8) }) === 'PS|1|0' && cellKeyOf({ ...t, ts: Date.UTC(2023, 5, 9, 8) + 1 }) === null, '到期當刻之處置不符')

        //已過到期、主動方不明、口數非正、指數價非正、名稱不合、非物件 ⇒ null
        assert.ok(cellKeyOf({ ...t, ts: Date.UTC(2023, 5, 10) }) === null && cellKeyOf({ ...t, dir: null }) === null && cellKeyOf({ ...t, amount: 0 }) === null && cellKeyOf({ ...t, index: null }) === null && cellKeyOf({ ...t, name: 'ETH-PERPETUAL' }) === null && cellKeyOf(null) === null, '無從歸格者應為null')

        //標準化: ln(0.9)÷(iv × √(10 ÷ 365)); iv 60% ⇒ −1.06(第1級)、30% ⇒ −2.12(第0級)、120% ⇒ −0.53(第2級): 同一百分比於高波動時較接近價平
        let std = (iv) => Math.log(0.9) / ((iv / 100) * Math.sqrt(10 / 365))
        assert.ok(Math.abs(std(60) + 1.0609) < 1e-3 && Math.abs(std(30) + 2.1218) < 1e-3 && Math.abs(std(120) + 0.5305) < 1e-3, `手算值不符 ${std(60)}`)
        assert.ok(cellKeyOf(t, { moneyness: 'std' }) === 'PS|1|3' && cellKeyOf({ ...t, iv: 30 }, { moneyness: 'std' }) === 'PS|0|3' && cellKeyOf({ ...t, iv: 120 }, { moneyness: 'std' }) === 'PS|2|3', '標準化之價性級不符')

        //標準化須有正之隱含波動率; 百分比不需要
        assert.ok(cellKeyOf({ ...t, iv: null }, { moneyness: 'std' }) === null && cellKeyOf({ ...t, iv: 0 }, { moneyness: 'std' }) === null && cellKeyOf({ ...t, iv: null }) === 'PS|1|3', '無隱含波動率之處置不符')

        //到期前1分鐘、履約價高於指數價0.1%、iv 50%: 日數以下限1/24計 ⇒ 0.19(第4級); 下限改為1分鐘 ⇒ 1.45(第7級); 下限可給數字字串
        let nearExp = { ...t, name: 'ETH-9JUN23-2002-C', dir: 'buy', iv: 50, ts: Date.UTC(2023, 5, 9, 8) - 60000 }
        assert.ok(cellKeyOf(nearExp, { moneyness: 'std' }) === 'CB|4|0' && cellKeyOf(nearExp, { moneyness: 'std', minDte: 1 / 1440 }) === 'CB|7|0', `距到期日數之下限不符 ${cellKeyOf(nearExp, { moneyness: 'std' })} ${cellKeyOf(nearExp, { moneyness: 'std', minDte: 1 / 1440 })}`)
        assert.ok(cellKeyOf(nearExp, { moneyness: 'std', minDte: String(1 / 1440) }) === 'CB|7|0', '下限之數字字串應轉為數值')
    })

    it('A4 口徑選項: 給了而無效、讀取拋錯即拋(不改用預設), opt非一般物件即拋, 訊息不帶輸入值; undefined與null為未給', function() {
        let t = mk('ETH-9JUN23-1800-P', 'sell', 5, 0.01, 60)
        let secret = 'sec-ret-value'

        //moneyness、priceInCoin、minDte決定格之歸屬與權利金之意義: 給了而無效即拋
        assert.throws(() => cellKeyOf(t, { moneyness: 'delta' }), (e) => e.message === 'invalid opt.moneyness: must be one of pct, std')
        assert.throws(() => cellKeyOf(t, { moneyness: secret }), (e) => !e.message.includes(secret) && /invalid opt\.moneyness/.test(e.message))
        assert.throws(() => cellKeyOf(t, { moneyness: 'std', minDte: 0 }), (e) => e.message === 'invalid opt.minDte: must be a positive number')
        assert.throws(() => cellKeyOf(t, { moneyness: 'std', minDte: 'abc' }), /invalid opt\.minDte/)
        assert.throws(() => aggregateTrades([], { priceInCoin: 'yes' }), (e) => e.message === 'invalid opt.priceInCoin: must be a boolean')
        assert.throws(() => aggregateTrades([], { priceInCoin: 1 }), /invalid opt\.priceInCoin/)
        assert.throws(() => aggregateTrades([], { moneyness: 'delta' }), /invalid opt\.moneyness/)

        //undefined、null視為未給(用預設); opt本身為null亦可
        assert.ok(cellKeyOf(t, { moneyness: null, minDte: undefined }) === 'PS|1|3' && cellKeyOf(t, null) === 'PS|1|3', 'null與undefined應視為未給')
        assert.ok(aggregateTrades([t], { priceInCoin: null }).n === 1 && aggregateTrades([t], null).n === 1, 'priceInCoin之null應視為未給')

        //必須參數: 非陣列即拋
        assert.throws(() => aggregateTrades(null), (e) => e.message === 'invalid trades: must be an array')
        assert.throws(() => aggregateTrades({ length: 1 }), /invalid trades/)

        //口徑選項之讀取一律經rd.strict(dspec 輸入參數之檢測機制 §4 V4, 使用者2026-11-30裁示丙): 以iv 30之成交區分'std'與'pct'(前提: 兩者之格不同)
        let t30 = { ...t, iv: 30 }
        assert.ok(cellKeyOf(t30, { moneyness: 'std' }) === 'PS|0|3' && cellKeyOf(t30) === 'PS|1|3', '前提不成立: iv 30之成交於std與pct之格應不同')

        //V4: opt非一般物件(已撤銷之Proxy、陣列、類別實例、Map、自訂原型之物件、函數、原始值)即拋, 不改用預設(口徑選項為K3例外之鍵)
        let pr = Proxy.revocable({}, {})
        pr.revoke()
        class Cfg {
            constructor() {
                this.moneyness = 'std'
            }
        }
        let fnOpt = () => 0
        fnOpt.moneyness = 'std'
        let nonPlain = [pr.proxy, [], new Cfg(), new Map([['moneyness', 'std']]), Object.create({ moneyness: 'std' }), fnOpt, 'std', 5]
        for (let i = 0; i < nonPlain.length; i++) {
            assert.throws(() => aggregateTrades([t30], nonPlain[i]), (e) => e.message === 'invalid opt: must be a readable object', `第${i}種非一般物件之opt應拒(aggregateTrades)`)
            assert.throws(() => cellKeyOf(t30, nonPlain[i]), (e) => e.message === 'invalid opt: must be a readable object', `第${i}種非一般物件之opt應拒(cellKeyOf)`)
        }

        //一般物件: 無原型之物件與不可列舉之自有屬性照讀
        let np = Object.create(null)
        np.moneyness = 'std'
        assert.ok(cellKeyOf(t30, np) === 'PS|0|3', '無原型之物件應照讀')
        assert.ok(cellKeyOf(t30, Object.defineProperty({}, 'moneyness', { value: 'std', enumerable: false })) === 'PS|0|3', '不可列舉之自有屬性應照讀')

        //V4鍵層: 讀取拋錯(存取器拋錯)即拋該鍵之訊息, 不改用預設, 訊息不帶拋出之內容
        let boom = (k) => Object.defineProperty({}, k, {
            enumerable: true,
            get() {
                throw new Error(secret)
            },
        })
        assert.throws(() => cellKeyOf(t30, boom('moneyness')), (e) => e.message === 'invalid opt.moneyness: must be one of pct, std')
        assert.throws(() => aggregateTrades([t30], boom('priceInCoin')), (e) => e.message === 'invalid opt.priceInCoin: must be a boolean')
        assert.throws(() => cellKeyOf(t30, boom('minDte')), (e) => e.message === 'invalid opt.minDte: must be a positive number')

        //通過檢測之數值之轉換(帳本R8, src/opts.mjs之toNum): 數字字串去頭尾空白後轉數值, -0以0計(含必須參數之時間戳)
        assert.ok(toNum(' 7 ') === 7 && Object.is(toNum('-0'), 0) && Object.is(toNum(-0), 0) && Object.is(needTs('tStart', ' -0 '), 0), '-0應以0計')
    })

    it('A5 aggregateTrades: 各格之口數、權利金、隱含波動率之加權與筆數', function() {
        let g = aggregateTrades([
            mk('ETH-9JUN23-1800-P', 'sell', 5, 0.01, 55),
            mk('ETH-9JUN23-1800-P', 'sell', 3, 0.012, 57),
            mk('ETH-9JUN23-1800-P', 'buy', 2, 0.011, null),
            mk('ETH-9JUN23-2300-C', 'buy', 7, 0.02, 60),
            mk('ETH-PERPETUAL', 'buy', 1, 1, 1),
            null,
        ])

        //同格累加: 口數8、權利金(0.01 × 5 + 0.012 × 3)× 2000、Σ iv × 口數 = 55 × 5 + 57 × 3、筆數2; 無從歸格者(含非物件)計入skipped
        assert.ok(g.n === 4 && g.skipped === 2 && Object.keys(g.cells).length === 3, `筆數或格數不符 ${JSON.stringify(g)}`)
        let c = g.cells['PS|1|3']
        assert.ok(near(c[0], 8) && near(c[1], (0.05 + 0.036) * 2000) && near(c[2], 55 * 5 + 57 * 3) && near(c[3], 8) && c[4] === 2, `賣權主動賣之格不符 ${c}`)

        //無隱含波動率者不入加權(口數與權利金仍計)
        let b = g.cells['PB|1|3']
        assert.ok(near(b[0], 2) && near(b[1], 0.011 * 2 * 2000) && b[2] === 0 && b[3] === 0 && b[4] === 1, `無隱含波動率之格不符 ${b}`)

        //權利金之報價非以標的幣計者: 價 × 口數(不乘指數價)
        let lin = aggregateTrades([mk('ETH-9JUN23-1800-P', 'sell', 5, 12.5, 55)], { priceInCoin: false })
        assert.ok(near(lin.cells['PS|1|3'][1], 62.5), `線性報價之權利金不符 ${lin.cells['PS|1|3'][1]}`)

        //價為0或負: 權利金以0計(口數與筆數仍計)
        let z = aggregateTrades([mk('ETH-9JUN23-1800-P', 'sell', 5, 0, 55)])
        assert.ok(z.cells['PS|1|3'][1] === 0 && z.cells['PS|1|3'][0] === 5, '價為0之權利金不符')
        let z2 = aggregateTrades([mk('ETH-9JUN23-1800-P', 'sell', 5, -3, 55), mk('ETH-9JUN23-1800-P', 'sell', 2, 0.5, 55)])
        assert.ok(near(z2.cells['PS|1|3'][1], 0.5 * 2000 * 2) && z2.cells['PS|1|3'][0] === 7, `價為負之權利金不符 ${z2.cells['PS|1|3']}`)

        //標準化之價性: 無隱含波動率者不入格
        let s = aggregateTrades([mk('ETH-9JUN23-1800-P', 'sell', 5, 0.01, 55), mk('ETH-9JUN23-1800-P', 'buy', 2, 0.011, null)], { moneyness: 'std' })
        assert.ok(s.n === 1 && s.skipped === 1, '標準化時無隱含波動率者應略過')
    })

    it('A6 cellSum、summarizeCells: 買賣權比、主動買賣差、偏斜、價平、期限與各類占比之手算值', function() {

        //鍵 = 類別 + 方向 | 價性級 | 日數級; 值 = [口數, 權利金, Σ iv × 口數, 有iv之口數, 筆數]
        let cells = {
            'CB|7|3': [40, 400, 40 * 60, 40, 4],
            'CS|6|4': [10, 150, 10 * 58, 10, 2],
            'PB|1|3': [20, 300, 20 * 70, 20, 3],
            'PS|2|5': [30, 600, 30 * 66, 30, 5],
            'CB|4|4': [16, 800, 16 * 50, 16, 2],
            'PS|3|1': [4, 40, 4 * 80, 4, 1],
            'CS|5|6': [8, 900, 8 * 48, 8, 1],
            'PB|0|0': [12, 6, 0, 0, 2],
        }
        assert.ok(cellSum(cells, (t) => t === 'C')[0] === 74 && cellSum(cells, (t, d) => t === 'P' && d === 'B')[1] === 306, '格之加總不符')
        let b = summarizeCells(cells)

        //口數: 買權74、賣權66、合計140; 權利金: 賣權946、合計3196
        assert.ok(b.total === 140 && near(b.pcr, 66 / 140) && near(b.pcrPrem, 946 / 3196), `買賣權比不符 ${b.pcr} ${b.pcrPrem}`)

        //主動買賣差: 買權(40 + 16)−(10 + 8)= 38; 賣權(20 + 12)−(30 + 4)= −2; 偏多 =(38 −(−2))÷ 140; 權利金版(150 + 334)÷ 3196
        assert.ok(near(b.netCall, 38 / 74) && near(b.netPut, -2 / 66) && near(b.bullFlow, 40 / 140) && near(b.bullFlowPrem, 484 / 3196), `主動買賣差不符 ${b.netCall} ${b.netPut} ${b.bullFlow} ${b.bullFlowPrem}`)

        //偏斜: 價外賣權(第1、2級; 日數級3 ~ 5)67.6 − 價外買權(第6、7級)59.6; 價平50; 期限80 − 48
        assert.ok(near(b.skew, 8) && near(b.atmIv, 50) && near(b.term, 32), `偏斜、價平或期限不符 ${b.skew} ${b.atmIv} ${b.term}`)
        assert.ok(near(b.shortShare, 16 / 140) && near(b.otmCallShare, 50 / 140) && near(b.otmPutShare, 62 / 140), `占比不符 ${b.shortShare} ${b.otmCallShare} ${b.otmPutShare}`)

        //分母為0 ⇒ NaN
        let e = summarizeCells({ 'CB|4|4': [5, 10, 0, 0, 1] })
        assert.ok(Number.isNaN(e.netPut) && Number.isNaN(e.skew) && Number.isNaN(e.atmIv) && near(e.pcr, 0), '分母為0之處置不符')
        //分母為0而分子非0(格不一致): 仍為NaN, 不為Infinity
        let e1 = summarizeCells({ 'CB|4|4': [5, 10, 60, 0, 1] })
        assert.ok(Number.isNaN(e1.atmIv), '分母為0者應為NaN')
        let e0 = summarizeCells({})
        assert.ok(e0.total === 0 && Number.isNaN(e0.pcr) && Number.isNaN(e0.bullFlow), '空之格應為0與NaN')

        //格之格式不符: 拋錯, 訊息不帶內容
        assert.throws(() => summarizeCells(null), (e2) => e2.message === 'invalid cells: must be an object of cells')
        assert.throws(() => summarizeCells([]), /invalid cells/)
        assert.throws(() => summarizeCells({ 'XX|1|1': [1, 2, 3, 4, 5] }), /invalid cells/)
        assert.throws(() => summarizeCells({ 'CB|4|4': [5, 10, 'x', 0, 1] }), /invalid cells/)
        assert.throws(() => summarizeCells({ 'CB|4|4': [5, 10] }), /invalid cells/)
    })

    it('A7 tradesOfCsv: 時刻欄為空或非有限數字者為檔案損毀(不得以0計而在其後被區間濾掉)', function() {
        let head = 'ts,id,name,dir,amount,price,iv,index,mark\n'
        let row = (t) => `${head}${t},ETH-1,ETH-9JUN23-1850-P,buy,1,2,3,4,5\n`
        for (let t of ['', ' ', '  ', 'NaN', 'Infinity', '-Infinity', 'null', 'abc']) {
            assert.throws(() => tradesOfCsv(row(t)), (e) => e.message === 'invalid trade file: unexpected row', `時刻欄「${t}」應拋`)
        }

        //有限之數字照舊(含0、負數、以空白包圍、指數寫法)
        for (let [t, want] of [['0', 0], ['-1', -1], [' 7 ', 7], ['1e3', 1000], [String(ts), ts]]) {
            assert.strictEqual(tradesOfCsv(row(t))[0].ts, want, `時刻欄「${t}」`)
        }

        //其他欄之空字串仍為null(只有時刻欄為必填)
        assert.deepStrictEqual(tradesOfCsv(`${head}1,ETH-1,ETH-9JUN23-1850-P,,,,,,\n`)[0], { ts: 1, id: 'ETH-1', name: 'ETH-9JUN23-1850-P', dir: null, amount: null, price: null, iv: null, index: null, mark: null })
    })

    it('A8 parseInstrument: 不存在之到期日回null(不溢位成另一日); 閏年與月末照常', function() {
        for (let n of ['31FEB24', '30FEB24', '29FEB23', '29FEB25', '31APR24', '31JUN24', '32JAN24', '0JAN24', '00JAN24', '31SEP24', '31NOV24']) {
            assert.strictEqual(parseInstrument(`ETH-${n}-2000-C`), null, `${n}應為null`)
        }
        for (let [n, y, m, d] of [['29FEB24', 2024, 1, 29], ['29FEB00', 2000, 1, 29], ['28FEB23', 2023, 1, 28], ['31JAN24', 2024, 0, 31], ['30APR24', 2024, 3, 30], ['31DEC99', 2099, 11, 31], ['1JAN00', 2000, 0, 1], ['01JAN25', 2025, 0, 1]]) {
            assert.strictEqual(parseInstrument(`ETH-${n}-2000-C`).expiry, Date.UTC(y, m, d, 8), `${n}之到期日`)
        }

        //不存在之日之成交不入格
        let g = aggregateTrades([mk('ETH-31FEB24-2000-C', 'buy', 1, 0.01, 60)])
        assert.ok(g.n === 0 && g.skipped === 1, `不存在之日應略過 ${JSON.stringify(g)}`)
    })

    it('A9 summarizeCells: 只收一般物件(含空物件); Map、Date、類別實例、函數、自訂原型之物件等即拋', function() {
        class Cells {
            constructor() {
                this['CB|4|4'] = [5, 10, 0, 0, 1]
            }
        }
        class NoKeys {}
        let bad = [new Map([['CB|4|4', [5, 10, 0, 0, 1]]]), new Set(), new Date(0), new Cells(), new NoKeys(), Object.create({ 'CB|4|4': [5, 10, 0, 0, 1] }), () => {}, 'CB', 5, true, undefined, [], null]
        for (let i = 0; i < bad.length; i++) {
            assert.throws(() => summarizeCells(bad[i]), (e) => e.message === 'invalid cells: must be an object of cells', `第${i}種應拒`)
        }

        //一般物件照舊: 空物件、無原型之物件、他realm之物件、aggregateTrades之cells
        assert.strictEqual(summarizeCells({}).total, 0)
        let np = Object.create(null)
        np['CB|4|4'] = [5, 10, 0, 0, 1]
        assert.strictEqual(summarizeCells(np).total, 5)
        assert.strictEqual(summarizeCells(vm.runInNewContext('({ "CB|4|4": [5, 10, 0, 0, 1] })')).total, 5)
        assert.strictEqual(summarizeCells(aggregateTrades([mk('ETH-9JUN23-1800-P', 'sell', 3, 0.01, 60)]).cells).total, 3)
    })

    it('A10 cellKeyOf、aggregateTrades: ts、amount、index須為有限數字(數字字串不收, 不得使口數變字串串接); price、iv非有限正數者視同無值', function() {
        let base = mk('ETH-9JUN23-1800-P', 'sell', 2, 0.01, 60)
        let dflt = [undefined, null, NaN, Infinity, -Infinity, '2', '', true, [2]]
        for (let k of ['ts', 'amount', 'index']) {
            for (let v of [...dflt, k === 'ts' ? String(ts) : '2000']) {
                let t = { ...base, [k]: v }
                assert.strictEqual(cellKeyOf(t), null, `${k}為${String(v)}應無從歸格`)
                let g = aggregateTrades([t, base])
                assert.ok(g.n === 1 && g.skipped === 1 && g.cells['PS|1|3'][0] === 2 && typeof g.cells['PS|1|3'][0] === 'number', `${k}為${String(v)}之彙整 ${JSON.stringify(g)}`)
            }
        }
        assert.ok(cellKeyOf({ ...base, amount: 0 }) === null && cellKeyOf({ ...base, amount: -1 }) === null && cellKeyOf({ ...base, index: 0 }) === null, '非正者應無從歸格')

        //price: 非有限正數者權利金以0計(口數與筆數仍計)
        for (let v of [...dflt, '0.01', 0, -1]) {
            let c = aggregateTrades([{ ...base, price: v }]).cells['PS|1|3']
            assert.ok(c[0] === 2 && c[1] === 0 && c[4] === 1, `price為${String(v)}之權利金 ${c}`)
        }

        //iv: 非有限正數者不入加權; std口徑下無從歸格
        for (let v of [...dflt, '60', 0, -5]) {
            let c = aggregateTrades([{ ...base, iv: v }]).cells['PS|1|3']
            assert.ok(c[0] === 2 && c[2] === 0 && c[3] === 0, `iv為${String(v)}之加權 ${c}`)
            assert.strictEqual(cellKeyOf({ ...base, iv: v }, { moneyness: 'std' }), null, `std口徑iv為${String(v)}`)
        }

        //有效值照舊
        let ok = aggregateTrades([base]).cells['PS|1|3']
        assert.ok(ok[0] === 2 && near(ok[1], 0.01 * 2000 * 2) && near(ok[2], 120) && ok[3] === 2, `有效值 ${ok}`)
    })

    it('A11 cellKeyOf: 履約價須為正(0者無從歸格), 小於1之履約價(0d5)照歸格', function() {
        assert.strictEqual(cellKeyOf(mk('ETH-9JUN23-0-P', 'sell', 2, 0.01, 60)), null)
        assert.strictEqual(cellKeyOf(mk('ETH-9JUN23-0d5-P', 'sell', 2, 0.01, 60)), 'PS|0|3')
        assert.strictEqual(cellKeyOf(mk('ETH-9JUN23-1-P', 'sell', 2, 0.01, 60)), 'PS|0|3')
        assert.strictEqual(aggregateTrades([mk('ETH-9JUN23-0-C', 'buy', 2, 0.01, 60)]).skipped, 1)
    })

    it('A12 tradesOfCsv: 時刻與其餘數值欄同一判準(十進位之有限數字), 不合者為檔案損毀; 時刻以外者空字串為null; 寫出之值讀回相同', function() {
        let head = 'ts,id,name,dir,amount,price,iv,index,mark'
        let cols = head.split(',')
        let good = { ts: '1', id: 'ETH-1', name: 'ETH-9JUN23-1850-P', dir: 'buy', amount: '2', price: '3', iv: '4', index: '5', mark: '6' }
        let text = (o) => `${head}\n${cols.map((k) => ({ ...good, ...o })[k]).join(',')}\n`
        let nums = ['ts', 'amount', 'price', 'iv', 'index', 'mark']
        for (let k of nums) {
            for (let v of [' ', '0x10', '0b11', '0o7', 'abc', 'NaN', 'Infinity', '1e400', '1_000', 'null']) {
                assert.throws(() => tradesOfCsv(text({ [k]: v })), (e) => e.message === 'invalid trade file: unexpected row', `${k}欄「${v}」應拋`)
            }
            for (let [v, want] of [['0', 0], ['-1.5', -1.5], ['1e-7', 1e-7], ['1e+21', 1e21], ['5e-324', 5e-324]]) {
                assert.strictEqual(tradesOfCsv(text({ [k]: v }))[0][k], want, `${k}欄「${v}」`)
            }
            if (k !== 'ts') {
                assert.strictEqual(tradesOfCsv(text({ [k]: '' }))[0][k], null, `${k}欄為空字串應為null`)
            }
        }

        //寫出之值(含極大、極小、指數寫法與null)讀回相同
        let vals = [0, 1, 0.1 + 0.2, 1e21, 1.7976931348623157e308, 5e-324, 2.2250738585072014e-308, 123456789012345680000, -1e-7, null]
        let rows = vals.map((v, i) => ({ ts: i + 1, id: `E${i}`, name: 'ETH-9JUN23-1850-P', dir: i % 2 ? 'buy' : null, amount: v, price: v, iv: v, index: v, mark: v }))
        assert.deepStrictEqual(tradesOfCsv(csvOfTrades(rows)), rows)

        //換行為CRLF或帶BOM者照舊視為損毀(本套件不寫出此二種)
        assert.throws(() => tradesOfCsv(text({}).replace(/\n/g, '\r\n')), (e) => e.message === 'invalid trade file: unexpected header')
        assert.throws(() => tradesOfCsv(`\u{feff}${text({})}`), (e) => e.message === 'invalid trade file: unexpected header')
    })

    it('A13 cellKeyOf之std: 價平之標準化價性恆為0, 分母極小而下溢為0時亦同; 非價平者依正負歸最外級', function() {
        let expiry = Date.UTC(2023, 5, 9, 8)
        let key = (o, opt) => cellKeyOf({ ...mk('ETH-9JUN23-2000-C', 'buy', 1, 0.01, 60), ts: expiry, ...o }, { moneyness: 'std', ...opt })
        assert.strictEqual(key({}, {}), 'CB|4|0')
        for (let [o, opt] of [[{ iv: 5e-324 }, {}], [{}, { minDte: 1e-322 }], [{ iv: 5e-324, ts }, {}]]) {
            assert.strictEqual(key(o, opt).split('|')[1], '4', `價平應歸第4級 ${JSON.stringify([o, opt])}`)
            assert.strictEqual(key({ ...o, index: 1999 }, opt).split('|')[1], '8', '價在指數價之上應歸最高級')
            assert.strictEqual(key({ ...o, index: 2001 }, opt).split('|')[1], '0', '價在指數價之下應歸最低級')
        }
    })

    it('A14 summarizeCells: 格之值有空洞者拒收(陣列方法會略過空洞), 第5項(筆數)不檢查', function() {
        let bad = (c) => assert.throws(() => summarizeCells({ 'CB|4|4': c }), (e) => e.message === 'invalid cells: must be an object of cells')
        for (let i = 0; i < 4; i++) {
            let c = [5, 1, 300, 5, 1]
            delete c[i]
            bad(c)
            bad([5, 1, 300, 5, 1].slice(0, i))
        }
        bad(new Array(4))
        let c = [5, 1, 300, 5, 1]
        delete c[4]
        assert.ok(summarizeCells({ 'CB|4|4': c }).total === 5 && summarizeCells({ 'CB|4|4': [5, 1, 300, 5] }).atmIv === 60, '第5項為空洞或未給應可')
    })

    it('A15 口徑選項之預設(README選項表): moneyness為pct、priceInCoin為true、minDte為1/24日; minDte之數字字串轉為數值', function() {
        assert.deepStrictEqual(readCfg({}), { moneyness: 'pct', priceInCoin: true, minDte: 1 / 24 })
        assert.deepStrictEqual(readCfg({ moneyness: 'std', priceInCoin: false, minDte: ' 0.5 ' }), { moneyness: 'std', priceInCoin: false, minDte: 0.5 })

        //到期前1分鐘之成交以minDte計距到期日數: 標準化價性恰在0.5之兩側(0.495與0.505), 下限改為1/23或1/25日即有一筆越界
        let expiry = Date.UTC(2023, 5, 9, 8)
        let iv = 50
        let keyAt = (z, opt) => cellKeyOf(mk('ETH-9JUN23-3000-C', 'buy', 1, 0.01, iv, 3000 / Math.exp(z * (iv / 100) * Math.sqrt((1 / 24) / 365)), expiry - 60000), { moneyness: 'std', ...opt })
        assert.deepStrictEqual([keyAt(0.495), keyAt(0.505)], ['CB|5|0', 'CB|6|0'])
        assert.deepStrictEqual([keyAt(0.495, { minDte: 1 / 25 }), keyAt(0.505, { minDte: 1 / 23 })], ['CB|6|0', 'CB|5|0'], '前提: 兩筆之格分得出1/23、1/24與1/25')
    })
})
