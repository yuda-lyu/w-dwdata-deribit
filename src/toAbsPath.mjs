import path from 'path'


//reFull, Windows之完整路徑: 磁碟代號加分隔字元, 或以兩個分隔字元起首(網路分享與\\?\)
let reFull = /^(?:[A-Za-z]:[\\/]|[\\/]{2})/


//toAbsPath, 輸出位置於呼叫當下轉為絕對路徑(帳本R18), 供非同步之寫檔函數於檢測之後、任何等待之前呼叫, 其後只用該值, 不受期間工作目錄改變之影響
//已為完整路徑者原樣交回; Windows之其餘者以path.resolve: 只給根或磁碟代號者(/a、C:a)亦須定案, 而系統本即以字面消去..;
//其他平台只接上工作目錄而不消去..: 其前為目錄連結者, 系統由連結之目標往上, 以字面消去會指到他處
//取不到工作目錄者(如該資料夾已被刪除)交回原字串而不拋錯, 由其後之檔案操作回報
//p為路徑模組, 只供測試指定平台
let toAbsPath = (f, p = path) => {
    try {
        if (p.sep === '\\') {
            return reFull.test(f) ? f : p.resolve(f)
        }
        return p.isAbsolute(f) ? f : `${p.resolve()}/${f}`
    }
    catch (err) {
        return f
    }
}


export default toAbsPath
