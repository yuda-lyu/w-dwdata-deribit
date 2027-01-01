//w-dwdata-deribit: 輸出位置轉為絕對路徑之規則(src/toAbsPath.mjs, 帳本R18); 兩種平台之規則皆以指定之路徑模組驗, 不切換工作目錄; 實際存檔之案見 api-download D37、D38
import assert from 'assert/strict'
import path from 'path'
import toAbsPath from '../src/toAbsPath.mjs'


describe('unit-toAbsPath', function() {

    //at, 以指定工作目錄cwd之路徑模組(其餘同原模組)
    let at = (base, cwd) => ({ ...base, resolve: (...a) => base.resolve(cwd, ...a) })

    it('P1 Windows: 已為完整路徑者原樣交回, 其餘(相對、只給根、只給磁碟代號)以工作目錄定案並以字面消去..', function() {
        let p = at(path.win32, 'D:\\w\\x')
        let cases = [
            ['C:\\a\\..\\b.csv', 'C:\\a\\..\\b.csv'],
            ['C:/a/b.csv', 'C:/a/b.csv'],
            ['\\\\host\\share\\b.csv', '\\\\host\\share\\b.csv'],
            ['//host/share/b.csv', '//host/share/b.csv'],
            ['\\\\?\\C:\\a\\b.csv', '\\\\?\\C:\\a\\b.csv'],
            ['b.csv', 'D:\\w\\x\\b.csv'],
            ['./a/b.csv', 'D:\\w\\x\\a\\b.csv'],
            ['a/../../b.csv', 'D:\\w\\b.csv'],
            ['/a/b.csv', 'D:\\a\\b.csv'],
            ['\\a\\b.csv', 'D:\\a\\b.csv'],
            ['D:b.csv', 'D:\\w\\x\\b.csv'],
        ]
        assert.deepEqual(cases.map(([f]) => [f, toAbsPath(f, p)]), cases)
    })

    it('P2 其他平台: 絕對路徑原樣交回, 其餘只接上工作目錄而不消去..(其前可能為連結)', function() {
        let p = at(path.posix, '/w/x')
        let cases = [
            ['/a/../b.csv', '/a/../b.csv'],
            ['b.csv', '/w/x/b.csv'],
            ['./a/b.csv', '/w/x/./a/b.csv'],
            ['lnk/../b.csv', '/w/x/lnk/../b.csv'],
            ['../b.csv', '/w/x/../b.csv'],
            ['C:\\a', '/w/x/C:\\a'],
        ]
        assert.deepEqual(cases.map(([f]) => [f, toAbsPath(f, p)]), cases)
    })

    it('P3 取不到工作目錄者交回原字串而不拋錯; 未指定路徑模組者為本機之規則', function() {
        let fail = () => {
            throw new Error('ENOENT: uv_cwd')
        }
        for (let base of [path.win32, path.posix]) {
            assert.equal(toAbsPath('a/b.csv', { ...base, resolve: fail }), 'a/b.csv')
        }
        assert.equal(path.resolve(toAbsPath('a/b.csv')), path.resolve('a/b.csv'))
        assert.ok(path.isAbsolute(toAbsPath('a/b.csv')))
    })
})
