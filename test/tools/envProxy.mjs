//手動工具(不入npm test): 核對環境變數之代理(Node內建之fetch只在NODE_USE_ENV_PROXY=1或--use-env-proxy時讀代理之環境變數)
//執行(Node 24): node test/tools/envProxy.mjs ; 全部相符時離開碼0
//只用127.0.0.1之本機假伺服器(目標)與本機假代理(支援CONNECT通道與絕對網址兩式, 記錄收到之請求); 各案另起子行程(隱藏視窗)以本套件下載一次, 代理之環境變數僅設於該子行程
import http from 'http'
import net from 'net'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'


let SELF = fileURLToPath(import.meta.url)


//child, 子行程: 以本套件向目標下載一次, 印出結果
let child = async (host) => {
    let { default: WDwdataDeribit } = await import('../../src/WDwdataDeribit.mjs')
    let wdd = WDwdataDeribit({ minGapMs: 0, retryTimes: 0, timeRequest: 8000, hostHistory: host })
    try {
        let r = await wdd.downloadTrades('ETH', 'option', 1000, 2000)
        console.log(JSON.stringify({ ok: true, pages: r.pages }))
    }
    catch (e) {
        console.log(JSON.stringify({ ok: false, kind: e.kind }))
    }
}


//runChild, 起子行程: 先移除繼承之代理相關環境變數, 再套用本案者
let runChild = (host, env, args) => new Promise((resolve) => {
    let base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(http_proxy|https_proxy|no_proxy|all_proxy|node_use_env_proxy|node_options)$/i.test(k)))
    let c = spawn(process.execPath, [...args, SELF, 'child', host], { env: { ...base, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    c.stdout.on('data', (d) => {
        out += d
    })
    let guard = setTimeout(() => c.kill(), 20000)
    c.on('close', () => {
        clearTimeout(guard)
        resolve(out.trim())
    })
})


let main = async () => {
    let seenTarget = []
    let seenProxy = []
    let socks = new Set()
    let keep = (s) => {
        socks.add(s)
        s.on('close', () => socks.delete(s))
    }
    let ok = (res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', result: { trades: [], has_more: false } }))
    }
    let target = http.createServer((req, res) => {
        seenTarget.push(req.url)
        ok(res)
    })
    let proxy = http.createServer((req, res) => {
        seenProxy.push(`${req.method} ${req.url}`)
        ok(res)
    })
    proxy.on('connect', (req, sock, head) => {
        seenProxy.push(`CONNECT ${req.url}`)
        let up = net.connect(target.address().port, '127.0.0.1', () => {
            sock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
            up.write(head)
            up.pipe(sock)
            sock.pipe(up)
        })
        keep(up)
        up.on('error', () => sock.destroy())
        sock.on('error', () => up.destroy())
    })
    target.on('connection', keep)
    proxy.on('connection', keep)
    await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve))
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    let host = `http://127.0.0.1:${target.address().port}`
    let px = `http://127.0.0.1:${proxy.address().port}`

    //viaProxy為是否應經代理
    let cases = [
        { name: 'NODE_USE_ENV_PROXY=1 + HTTP_PROXY', env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: px }, viaProxy: true },
        { name: '--use-env-proxy + HTTP_PROXY', env: { HTTP_PROXY: px }, args: ['--use-env-proxy'], viaProxy: true },
        { name: '只設HTTP_PROXY(未啟用)', env: { HTTP_PROXY: px }, viaProxy: false },
        { name: 'NODE_USE_ENV_PROXY=true + HTTP_PROXY', env: { NODE_USE_ENV_PROXY: 'true', HTTP_PROXY: px }, viaProxy: false },
        { name: 'NODE_USE_ENV_PROXY=1 + ALL_PROXY', env: { NODE_USE_ENV_PROXY: '1', ALL_PROXY: px }, viaProxy: false },
        { name: 'NODE_USE_ENV_PROXY=1 + HTTP_PROXY + NO_PROXY=127.0.0.1', env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: px, NO_PROXY: '127.0.0.1' }, viaProxy: false },
    ]
    let bad = 0
    for (let c of cases) {
        seenTarget.length = 0
        seenProxy.length = 0
        let out = await runChild(host, c.env, c.args || [])
        let via = seenProxy.length > 0
        let pass = via === c.viaProxy && seenTarget.length === (seenProxy.some((s) => !s.startsWith('CONNECT')) ? 0 : 1) && out === JSON.stringify({ ok: true, pages: 1 })
        bad += pass ? 0 : 1
        console.log(`${pass ? 'PASS' : 'FAIL'} ${c.name}: 應${c.viaProxy ? '經代理' : '直連'}; 假代理收到 ${JSON.stringify(seenProxy)}; 目標收到 ${seenTarget.length} 筆; 子行程 ${out}`)
    }
    for (let s of socks) {
        s.destroy()
    }
    target.close()
    proxy.close()
    console.log(bad ? `FAIL ${bad}/${cases.length}` : `PASS ${cases.length}/${cases.length} (node ${process.version})`)
    process.exitCode = bad ? 1 : 0
}


if (process.argv[2] === 'child') {
    await child(process.argv[3])
}
else {
    await main()
}
