"""Run with Python Playwright, Chromium and local copies of the two CDN scripts."""
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from threading import Thread
import re, sys
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
assets = dict(zip(['/papa.js','/xlsx.js'],[Path(p).read_bytes() for p in sys.argv[1:]]))
csv = 'BARCODE,PRODUCT_CODE,PRODUCT_NAME,GROUP_CODE,CLASS_CODE,BRAND_CODE\n001,A,<b>Test</b>,G,C,B\n6940056135315,IP4-002036,RAPOO,G,C,B'
class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split('?')[0]
        if path in assets:
            body = assets[path]
        elif path in ['/', '/index.html','/app.js','/sw.js']:
            body = (root / (path[1:] or 'index.html')).read_text()
            body = re.sub(r'https://cdnjs[^"\']+papaparse.min.js','/papa.js',body)
            body = re.sub(r'https://cdnjs[^"\']+xlsx.full.min.js','/xlsx.js',body)
            body = body.encode()
        else:
            return self.send_error(404)
        self.send_response(200)
        self.send_header('Content-Type','text/javascript' if path.endswith('.js') else 'text/html')
        self.end_headers()
        self.wfile.write(body)

server = ThreadingHTTPServer(('127.0.0.1',0), Handler)
Thread(target=server.serve_forever,daemon=True).start()
url = 'http://127.0.0.1:%s/' % server.server_port
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path='/usr/bin/chromium',args=['--no-sandbox'])
    ctx = browser.new_context()
    ctx.set_default_timeout(5000)
    ctx.route('https://docs.google.com/**',lambda r:r.fulfill(body=csv,headers={'Access-Control-Allow-Origin':'*'}))
    ctx.add_init_script("""if (!localStorage.stock_scan_history)
        localStorage.stock_scan_history = JSON.stringify([{barcode:'002',qty:3,productCode:'Old',productName:'V3'}])""")
    a,b = ctx.new_page(),ctx.new_page()
    errors = []
    for page in [a,b]:
        page.on('pageerror',lambda e: errors.append(str(e)))
        page.goto(url)
        page.wait_for_selector('input:enabled')
        page.evaluate('navigator.serviceWorker.ready.then(()=>true)')
    def scan(page,code):
        page.fill('input',code)
        page.press('input','Enter')
    assert '3 ชิ้น' in a.inner_text('#totalItemsCount')
    scan(a,'constructor')
    a.wait_for_selector('#errorArea:visible')
    for i in range(10):
        scan([a,b][i%2],'001')
    for page in [a,b]:
        page.wait_for_selector('.hist-count:text-is("10")')
        assert page.inner_text('.hist-name') == '<b>Test</b>'
    a.click('button:text-is("−")')
    a.wait_for_selector('.hist-count:text-is("9")')
    a.click('#undo')
    a.wait_for_selector('.hist-count:text-is("10")')
    csv += '\n001,B,D,G,C,B'
    a.click('#refreshBtn')
    a.wait_for_selector('#warning:has-text("ซ้ำ")')
    ctx.unroute_all()
    ctx.set_offline(True)
    a.reload()
    scan(a,'001')
    a.wait_for_selector('.hist-count:text-is("11")')
    with a.expect_download() as download:
        a.click('.btn-export')
    assert download.value.path().read_bytes()[:2] == b'PK'
    import zipfile
    from xml.etree import ElementTree
    with zipfile.ZipFile(download.value.path()) as book:
        xml = ElementTree.fromstring(book.read('xl/worksheets/sheet1.xml'))
        values = {cell.get('r'):''.join(cell.itertext()) for cell in xml.findall('.//{*}c')}
        assert [values[k] for k in ('D2','E2','D3','E3')] == ['001','11','002','3']
    a.on('dialog',lambda d:d.accept())
    a.click('.btn-clear')
    a.wait_for_selector('#totalItemsCount:has-text("0 ชิ้น")')
    a.reload()
    a.wait_for_selector('input:enabled')
    assert '0 ชิ้น' in a.inner_text('#totalItemsCount')
    scan(a,'940056135315')
    a.wait_for_selector('#errorArea:visible')
    for qty, raw in enumerate(['ตภจจถุๅ-ถ-ๅถ','ุตภจจถุๅ-ถ-ๅถ','6940056135315','๖๙๔๐๐๕๖๑๓๕๓๑๕'],1):
        scan(a,raw)
        a.wait_for_selector(f'.hist-count:text-is("{qty}")')
        assert a.inner_text('#resBarcode') == '6940056135315'
    assert a.locator('.history-item').count() == 1
    scan(a,'จจๅ')
    a.wait_for_selector('#resBarcode:text-is("001")')
    assert a.evaluate('''() => {
        const raw = 'ตภจจถุๅ-ถ-ๅถ';
        const suffix = '940056135315';
        const resolve = (...codes) => resolveBarcode(raw,new Set(codes));
        return resolve('7'+suffix) === suffix &&
            resolve('6'+suffix,'7'+suffix) === suffix &&
            resolve('6'+suffix,suffix) === suffix &&
            resolve('6'+suffix,raw) === raw &&
            resolveBarcode('ๅ/-ภถุึคตจ',new Set()) === '1234567890';
    }''')
    assert not errors, errors
    print('PASS')
    browser.close()
