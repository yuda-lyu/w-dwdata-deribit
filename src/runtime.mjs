import { realTimers } from 'w-dwdata-source/src/WDwdataSource.mjs'


//runtime, 本套件執行時之時鐘(測試之注入接縫): timers為可替換之物件屬性, 預設為w-dwdata-source之真時鐘; 日終之判定(牆鐘)於使用當下取用, 請求端(節流、停抓、重試之等待與請求之逾時)於建立時取用
let runtime = {
    timers: realTimers,
}


export default runtime
