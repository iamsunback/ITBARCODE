'use strict';
const baseCsvUrl = "https://docs.google.com/spreadsheets/d/e/2PACX-1vQYyPBlLXkACLnL0ARuWllgFKEC9iG_qBT8KVenBzneY3gNU6Ccl4kAv9gR5_t8_eAkr7Q11bGm77vQ/pub?gid=0&single=true&output=csv";
const $ = id => document.getElementById(id);
const input = $('barcodeInput');
let db, catalog, state, limit = 40;
const channel = typeof BroadcastChannel === 'function' && new BroadcastChannel('itbarcode-v4');
const focusInput = () => input.focus();
const failure = e => { $('failure').textContent = 'ทำรายการไม่สำเร็จ • ' + e.message; };

function openDatabase() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open('itbarcode-v4', 1);
        req.onupgradeneeded = () => {
            req.result.createObjectStore('rows', {keyPath:'barcode'}).createIndex('order','order');
            req.result.createObjectStore('meta');
            req.result.createObjectStore('catalog');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

function read(req) {
    return new Promise((resolve,reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

// Keep reads and writes in one transaction so scans from other tabs serialize.
async function transaction(stores, mode, work) {
    const tx = db.transaction(stores, mode);
    const done = new Promise((resolve,reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error || Error('ยกเลิกการบันทึก'));
    });
    try {
        const result = await work(...stores.map(name => tx.objectStore(name)));
        await done;
        return result;
    } catch (e) {
        try { tx.abort(); } catch {}
        await done.catch(() => {});
        throw e;
    }
}

const historyTx = (mode, work) => transaction(['rows','meta'],mode,work);
async function migrate() {
    await historyTx('readwrite', async (rows,meta) => {
        if (await read(meta.get('state'))) return;
        const old = JSON.parse(localStorage.getItem('stock_scan_history') ?? '[]');
        if (!Array.isArray(old)) throw Error('ประวัติ V3 ไม่ถูกต้อง');
        let total = 0;
        old.forEach((item,i) => {
            if (typeof item.barcode !== 'string' || !item.barcode.trim() ||
                !Number.isSafeInteger(item.qty) || item.qty < 1) throw Error('ประวัติ V3 ไม่ถูกต้อง');
            total += item.qty;
            rows.add({...item,order:old.length-i});
        });
        meta.put({revision:old.length,total,count:old.length},'state');
    });
}

function parseCatalog(csv) {
    const result = Papa.parse(csv, {header:true,skipEmptyLines:'greedy',delimiter:',',
        transformHeader: h => h.trim().toUpperCase()});
    const fields = ['BARCODE','PRODUCT_CODE','PRODUCT_NAME','GROUP_CODE','CLASS_CODE','BRAND_CODE'];
    if (result.errors.length || fields.some(f => !result.meta.fields.includes(f)))
        throw Error('ตรวจสอบรูปแบบ CSV และหัวตาราง ' + fields.join(', '));
    const products = new Map();
    for (const row of result.data) {
        const code = row.BARCODE.trim();
        if (!code) continue;
        if (products.has(code)) throw Error('บาร์โค้ดซ้ำ ' + code);
        products.set(code, {productCode:row.PRODUCT_CODE,productName:row.PRODUCT_NAME,
            groupCode:row.GROUP_CODE,classCode:row.CLASS_CODE,brandCode:row.BRAND_CODE});
    }
    if (!products.size) throw Error('ไม่มีข้อมูลบาร์โค้ด');
    return {products,time:Date.now()};
}

function useCatalog(data) {
    catalog = data;
    input.disabled = false;
    $('status').textContent = data.products.size.toLocaleString() + ' รายการ • อัปเดต ' +
        new Date(data.time).toLocaleString('th-TH');
    focusInput();
}

async function fetchDatabase() {
    if (!state) return;
    $('refreshBtn').disabled = true;
    $('warning').textContent = 'กำลังอัปเดต…';
    try {
        const response = await fetch(baseCsvUrl + '&t=' + Date.now(), {signal:AbortSignal.timeout(20000)});
        if (!response.ok) throw Error('HTTP ' + response.status);
        const next = parseCatalog(await response.text());
        await transaction(['catalog'],'readwrite', store => store.put(next,'latest'));
        useCatalog(next);
        $('warning').textContent = '';
        if (channel) channel.postMessage('catalog');
    } catch (e) {
        $('warning').textContent = 'อัปเดตไม่ได้ • ' + e.message +
            (catalog ? ' • ใช้ฐานข้อมูลเดิม' : ' • กรุณาเชื่อมต่อแล้วกด Refresh');
    } finally {
        $('refreshBtn').disabled = false;
        focusInput();
    }
}

async function change(action,barcode,product,qty) {
    const revision = state.revision;
    try {
        await historyTx('readwrite', async (rows,meta) => {
            const s = await read(meta.get('state'));
            if (action !== 'scan' && revision !== s.revision)
                throw Error('ยอดเปลี่ยนแล้ว กรุณาตรวจสอบอีกครั้ง');
            s.revision++;
            if (action === 'clear') {
                rows.clear();
                s.count = s.total = 0;
                s.undo = null;
            } else {
                if (action === 'undo') barcode = s.undo.barcode;
                const before = await read(rows.get(barcode));
                const amount = action === 'scan' ? (before?.qty || 0)+1 : qty;
                const after = action === 'undo' ? s.undo.before : amount ? {
                    ...(before || product),barcode,qty:amount,order:s.revision,time:Date.now()
                } : null;
                s.total += (after?.qty || 0) - (before?.qty || 0);
                if (!Number.isSafeInteger(s.total)) throw Error('ยอดรวมสูงเกินไป');
                s.count += Number(!!after) - Number(!!before);
                s.undo = action === 'undo' ? null : {barcode,before};
                if (after) rows.put(after);
                else rows.delete(barcode);
            }
            meta.put(s,'state');
        });
        if (channel) channel.postMessage('history');
        if (action === 'scan') {
            for (const [key,value] of Object.entries({ProductCode:product.productCode,
                ProductName:product.productName,Brand:product.brandCode,Group:product.groupCode,
                Class:product.classCode,Barcode:barcode})) $('res'+key).textContent = value || '-';
        }
        $('resultArea').classList.toggle('hidden',action !== 'scan');
        $('errorArea').classList.add('hidden');
    } catch (e) {
        failure(Error((action === 'scan' ? 'ไม่ได้บันทึก ' + barcode + ' • ' : '') + e.message));
        $('resultArea').classList.add('hidden');
    }
    await render().catch(failure);
}

// Thai Kedmanee number row, including the combining vowels on 6 and 7.
const thaiKeys = 'จๅ/-ภถุึคต';
function resolveBarcode(raw, products) {
    if (products.has(raw) || !/[ก-๙]/.test(raw)) return raw;
    const digits = Array.from(raw, ch => {
        if (/[๐-๙]/.test(ch)) return String(ch.charCodeAt(0) - 0x0e50);
        const key = thaiKeys.indexOf(ch);
        return key < 0 ? ch : String(key);
    }).join('');
    if (!/^\d+$/.test(digits)) return raw;
    if (products.has(digits)) return digits;

    // Some Thai input methods suppress an initial standalone ุ (6) or ึ (7).
    // Never infer a prefix for English input or a literal Thai numeral string.
    if (digits.length === 12 && /[จๅภถุึคต]/.test(raw)) {
        const matches = ['6','7'].map(prefix => prefix + digits)
            .filter(code => products.has(code));
        if (matches.length === 1) {
            const sum = Array.from(matches[0]).reduce((total, digit, i) =>
                total + Number(digit) * (i % 2 ? 3 : 1), 0);
            if (sum % 10 === 0) return matches[0];
        }
    }
    return digits;
}

input.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing) return;
    const raw = input.value.trim();
    input.value = '';
    if (!raw) return;
    const code = resolveBarcode(raw, catalog.products);
    const product = catalog.products.get(code);
    if (product) change('scan',code,product);
    else {
        $('resultArea').classList.add('hidden');
        $('errorArea').textContent = '❌ ไม่พบข้อมูล ' + code + ' • กรุณาสแกนใหม่';
        $('errorArea').classList.remove('hidden');
    }
});

function card(item) {
    const el = document.createElement('div');
    el.className = 'history-item';
    function add(parent,cls,text='') {
        const node = document.createElement('div');
        node.className = cls;
        node.textContent = text;
        parent.append(node);
        return node;
    }
    add(el,'hist-count',item.qty);
    const info = add(el,'hist-info');
    add(info,'hist-code',item.productCode);
    add(info,'hist-name',item.productName);
    add(info,'hist-name',item.barcode);
    const controls = add(el,'controls');
    function button(label,amount) {
        const btn = document.createElement('button');
        btn.textContent = label;
        btn.onclick = () => {
            focusInput();
            let n = amount;
            if (n === undefined) {
                const value = prompt('จำนวนใหม่',item.qty);
                if (value === null) return;
                n = Number(value);
                if (!Number.isSafeInteger(n) || n < 1) return alert('กรอกจำนวนเต็มบวก');
            }
            if (n === 0 && !confirm('ลบ ' + item.barcode + ' ทั้งหมด ' + item.qty + ' ชิ้น?')) return;
            change('set',item.barcode,null,n);
        };
        controls.append(btn);
    }
    button('−',item.qty-1);
    button('+',item.qty+1);
    button('แก้ไข');
    button('ลบ',0);
    return el;
}

let generation = 0;
async function render() {
    const id = ++generation;
    const [next,items] = await historyTx('readonly',async (rows,meta) => {
        const s = await read(meta.get('state'));
        const items = [];
        const cursor = rows.index('order').openCursor(null,'prev');
        for (let c = await read(cursor); c; c = await read(cursor)) {
            items.push(c.value);
            if (items.length >= limit) break;
            c.continue();
        }
        return [s,items];
    });
    if (id !== generation) return;
    state = next;
    $('totalItemsCount').textContent = state.count + ' รายการ • ' + state.total + ' ชิ้น';
    $('undo').disabled = !state.undo;
    $('more').hidden = items.length >= state.count;
    $('historyList').replaceChildren(...items.map(card));
    if (!items.length) $('historyList').textContent = 'ยังไม่มีรายการสแกน';
}
$('more').onclick = () => { limit += 40; render().catch(failure); };
$('undo').onclick = () => { focusInput(); change('undo'); };
function clearHistory() {
    focusInput();
    if (state?.count && confirm('ลบประวัติทั้งหมดทุกแท็บในเครื่องนี้? ย้อนกลับไม่ได้'))
        change('clear');
}

async function exportExcel() {
    focusInput();
    try {
        const items = await historyTx('readonly',rows => read(rows.index('order').getAll()));
        if (!items.length) return alert('ไม่มีข้อมูลสำหรับส่งออก');
        const data = items.reverse().map((item,i) => ({
            'No.':i+1,'Product Code':item.productCode,'Product Name':item.productName,
            'Barcode':item.barcode,'Qty (จำนวน)':item.qty,
            'แก้ไขล่าสุด':item.time ? new Date(item.time).toLocaleString('th-TH') : ''
        }));
        const book = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(book,XLSX.utils.json_to_sheet(data),'Scan History');
        XLSX.writeFile(book,'Stock_Count_'+Date.now()+'.xlsx');
    } catch (e) { failure(e); }
}

async function restoreCatalog() {
    const saved = await transaction(['catalog'],'readonly',store => read(store.get('latest')));
    if (saved) useCatalog(saved);
}

async function start() {
    db = await openDatabase();
    await migrate();
    await render();
    await restoreCatalog();
    if (channel) channel.onmessage = e =>
        (e.data === 'catalog' ? restoreCatalog() : render()).catch(failure);
    window.addEventListener('focus',() => render().catch(failure));
    if (!catalog) $('status').textContent = 'ยังไม่มีฐานข้อมูลในเครื่อง';
    await fetchDatabase();
}
start().catch(e => {
    $('status').textContent = 'เปิดประวัติไม่ได้ กรุณาเก็บข้อมูลเดิมไว้';
    failure(e);
});
if ('serviceWorker' in navigator)
    navigator.serviceWorker.register('./sw.js').catch(() => {
        $('offline').textContent = 'ไม่สามารถเตรียมหน้าเว็บสำหรับเปิดออฟไลน์';
    });
