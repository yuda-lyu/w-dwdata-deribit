//範例(手動執行, 會連線至Deribit之公開端點): 下載ETH選擇權之逐筆成交至每日檔, 再以使用端之日界取用
import WDwdataDeribit from './src/WDwdataDeribit.mjs'


async function test() {

    //wdd
    let wdd = WDwdataDeribit()

    //下載ETH選擇權之逐筆成交至每日檔(UTC日, 已有檔之日不重抓); 歷史主機只供應最近約2年, 故取近期之日
    let day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10) //現在之前第n日(UTC)
    let r = await wdd.saveTrades('ETH', 'option', './data/ETH/option', day(3), { dayEnd: day(2) })
    console.log(r.saved.map((v) => [v.day, v.n]))

    //以使用端之日界取用(此例為台北時間之一日 = [前一UTC日16:00Z, 當日16:00Z)): 讀檔 → 格 → 每日基本量
    let tStart = Date.parse(`${day(3)}T16:00:00Z`)
    let s = wdd.summarizeRange('./data/ETH/option', tStart, tStart + 86400000)
    console.log(s.complete, s.n, s.summary.pcr)

}
test()
