import fs from 'fs'
import path from 'path'
import chkPath from 'wsemi/src/chkPath.mjs'
import chkFsResult from 'wsemi/src/chkFsResult.mjs'
import fsGetEntryKind from 'wsemi/src/fsGetEntryKind.mjs'


//本檔為輸出入檔之狀態判定(內部使用): 只有「不存在」才算沒有檔, 其餘讀不到或不能寫之情形一律拋錯; 錯誤之訊息為呼叫端給定之固定文字(不帶路徑), 系統錯誤碼設於code


//codeErr, 固定訊息之錯誤, 帶錯誤碼
let codeErr = (msg, code) => Object.assign(new Error(msg), { code })


//attempt, 執行檔案作業, 原生錯誤(訊息帶路徑)改為固定訊息並保留錯誤碼
let attempt = (f, msg) => {
    try {
        return f()
    }
    catch (err) {
        throw codeErr(msg, err.code)
    }
}


//statOf, 路徑之狀態(跟進連結), 不存在者為undefined
let statOf = (fp, msg) => attempt(() => fs.statSync(fp, { throwIfNoEntry: false }), msg)


//chkParent, 不存在之路徑fp, 其最近之既存上層須為資料夾, 否則拋錯(ENOTDIR): Windows上「上層為檔案」與「不存在」同為ENOENT, 須另查上層才分得出
let chkParent = (fp, msg) => {
    let p = path.resolve(fp)
    let st
    while (st === undefined) {
        let up = path.dirname(p)
        if (up === p) { //已到根
            return
        }
        p = up
        st = statOf(p, msg)
    }
    if (!st.isDirectory()) {
        throw codeErr(msg, 'ENOTDIR')
    }
}


//hasFile, 是否已有檔(跟進連結): 不存在為false; 位置為資料夾(EISDIR)、上層為檔案(ENOTDIR)、讀不到狀態者拋錯
let hasFile = (fp, msg) => {
    let st = statOf(fp, msg)
    if (st === undefined) {
        chkParent(fp, msg)
        return false
    }
    if (st.isDirectory()) {
        throw codeErr(msg, 'EISDIR')
    }
    return true
}


//chkTarget, 耗時之下載前先查輸出檔之位置, 不能寫即拋錯; 判定與錯誤碼同其後之寫檔函數(wsemi之原子寫入), 該函數於寫檔當下另查一次
//以分隔字元結尾、最末段為'.'或'..'、只有磁碟代號者, 與Windows上不得建立之名稱: 無錯誤碼; 資料夾EISDIR; 連結與特殊項目EINVAL; 上層為檔案ENOTDIR
let chkTarget = (fp, msg) => {
    if (/(^([A-Za-z]:)?|[\\/])\.{0,2}$/.test(fp) || chkPath(path.resolve(fp), 'fp', { winName: true }) !== '') {
        throw new Error(msg)
    }
    let kind = chkFsResult(fsGetEntryKind(fp), msg)
    if (kind === 'none') {
        chkParent(fp, msg)
    }
    else if (kind !== 'file') {
        throw codeErr(msg, kind === 'folder' ? 'EISDIR' : 'EINVAL')
    }
}


//readFile, 讀整個檔案
let readFile = (fp, msg) => attempt(() => fs.readFileSync(fp), msg)


export { hasFile, chkTarget, readFile }
