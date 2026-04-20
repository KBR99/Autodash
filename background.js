// ============================================
// A. SERVICE WORKER LOGIC
// ============================================
async function triggerNextBatch(tabId) {
    if (!tabId) return;
    try {
        await chrome.scripting.executeScript({
            target: { tabId: tabId },
            func: runBatchAutofill,
            world: 'MAIN'
        });
    } catch (e) {
        console.error('[Service Worker] executeScript error:', e);
    }
}

chrome.action.onClicked.addListener(async (tab) => {
    if (!tab.id) return;
    triggerNextBatch(tab.id);
});

// ✅ FIX: Terima pesan dari window.postMessage via content script relay
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === 'BATCH_COMPLETED' && sender.tab) {
        console.log(`[Service Worker] Batch ${message.batchIndex} selesai.`);
        setTimeout(() => triggerNextBatch(sender.tab.id), 800);
        sendResponse({ status: "ACK" });
        return true;
    }
    if (message.action === 'ALL_BATCHES_COMPLETED') {
        console.log('[Service Worker] Semua batch selesai.');
        sendResponse({ status: "ACK" });
        return true;
    }
});

// ✅ FIX: Relay window.postMessage → chrome.runtime.sendMessage
// Ini harus ada di content_scripts (bukan world:MAIN) agar punya akses chrome API
// Tambahkan ini di manifest.json sebagai content_script terpisah,
// atau inject via executeScript tanpa world:'MAIN'
chrome.scripting.executeScript && (() => {
    // Listener relay di setiap tab yang aktif
    // (dihandle otomatis oleh content script di bawah)
})();

// ============================================
// RELAY CONTENT SCRIPT
// Simpan sebagai file terpisah: relay.js
// Dan daftarkan di manifest.json content_scripts
// ============================================
/*
  manifest.json tambahkan:
  "content_scripts": [{
    "matches": ["<all_urls>"],
    "js": ["relay.js"]
  }]
  
  relay.js isinya:
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    if (e.data?.type === 'AUTOFILL_MSG') {
      chrome.runtime.sendMessage(e.data.payload);
    }
  });
*/

// ============================================
// B. CONTENT SCRIPT LOGIC (world: MAIN)
// ============================================
function runBatchAutofill() {
    (async () => {
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const log  = (...a) => console.log('[Autofill]', ...a);
        const warn = (...a) => console.warn('[Autofill]', ...a);

        const DROPDOWN_SELECTOR = '.css-13cymwt-control, .select2__control';
        const BETTING_SELECTOR  = 'input[type="number"][placeholder="#######"]';

        // ✅ FIX: Ganti chrome.runtime.sendMessage dengan window.postMessage
        function sendToBackground(payload) {
            window.postMessage({ type: 'AUTOFILL_MSG', payload }, '*');
        }

        function showNotif(msg) {
            // Hapus notif lama jika ada
            document.querySelectorAll('.__autofill_notif').forEach(n => n.remove());
            const n = document.createElement('div');
            n.className = '__autofill_notif';
            n.textContent = msg;
            n.style.cssText = `
                position:fixed;top:20px;right:20px;
                background:#4ade80;color:#000;
                padding:15px 25px;border-radius:8px;
                box-shadow:0 4px 10px rgba(0,0,0,.3);
                z-index:9999;font-size:16px;font-weight:bold;
                transition: opacity 0.3s;
            `;
            document.body.appendChild(n);
            setTimeout(() => n.remove(), 3500);
        }

        async function waitForSpace() {
            return new Promise(resolve => {
                const h = e => {
                    if (e.code === 'Space') {
                        window.removeEventListener('keydown', h);
                        resolve();
                    }
                };
                window.addEventListener('keydown', h);
            });
        }

        function setNativeValue(el, value) {
            if (!el || value === undefined) return;
            const tag = el.tagName.toLowerCase();
            try {
                const proto  = tag === 'input'    ? window.HTMLInputElement.prototype
                             : tag === 'textarea' ? window.HTMLTextAreaElement.prototype
                             : null;
                const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                setter ? setter.call(el, value) : (el.value = value);
                el.dispatchEvent(new Event('input',  { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
            } catch(e) { warn('setNativeValue gagal', e); }
        }

        async function typeIntoField(el, value, delayMs = 15) {
            if (!el || value === undefined) return;
            el.focus();
            await sleep(60);
            setNativeValue(el, '');
            await sleep(30);
            const str = String(value);
            for (const char of str) {
                setNativeValue(el, el.value + char);
                el.dispatchEvent(new KeyboardEvent('keypress', { key: char, bubbles: true }));
                await sleep(delayMs);
            }
            el.dispatchEvent(new Event('input',  { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.blur();
            el.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
            await sleep(60);
        }

        async function waitForOptions(timeout = 1500) {
            const start = Date.now();
            while (Date.now() - start < timeout) {
                const opts = Array.from(document.querySelectorAll('[role="option"], .select2__option'))
                    .filter(o => o.offsetParent !== null);
                if (opts.length > 0) return opts;
                await sleep(15);
            }
            return [];
        }

        async function openAndChooseFirst(ctrl) {
            try {
                const inner = ctrl.querySelector('input, [role="combobox"]');
                if (inner) {
                    inner.focus();
                    inner.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
                } else {
                    ctrl.click();
                }
                const opts = await waitForOptions(700);
                if (opts.length) { opts[0].click(); return true; }
            } catch(e) { warn('openAndChooseFirst gagal', e); }
            return false;
        }

        async function waitForScatterEnabled(timeout = 4000) {
            const start = Date.now();
            while (Date.now() - start < timeout) {
                const enabled = Array.from(document.querySelectorAll('.select2__control'))
                    .filter(c =>
                        !c.classList.contains('select2__control--is-disabled') &&
                        c.offsetParent !== null
                    );
                if (enabled.length > 0) {
                    log('Scatter enabled:', enabled.length, 'dropdown aktif');
                    return enabled[enabled.length - 1];
                }
                await sleep(50);
            }
            return null;
        }

        async function chooseByValue(ctrl, targetValue) {
            if (!ctrl) { warn('chooseByValue: ctrl null'); return false; }
            try {
                const inner   = ctrl.querySelector('input, [role="combobox"]');
                const trigger = inner || ctrl;
                trigger.focus();
                trigger.click();
                await sleep(150);
                trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));

                const opts = await waitForOptions(1500);
                if (!opts.length) { warn('Tidak ada opsi scatter'); return false; }

                log('Opsi scatter:', opts.map(o => o.textContent.trim()));

                const target = String(targetValue).trim().toLowerCase();
                const match  = opts.find(o => o.textContent.trim().toLowerCase() === target)
                            || opts.find(o => o.textContent.trim().toLowerCase().includes(target));

                if (match) { match.click(); log('Scatter dipilih:', match.textContent.trim()); return true; }
                warn(`"${targetValue}" tidak ditemukan, pilih pertama`);
                opts[0].click();
                return false;
            } catch(e) { warn('chooseByValue gagal', e); return false; }
        }

        // ══════════════════════════════════════════════════════════
        // CLIPBOARD & BATCH STATE
        // ══════════════════════════════════════════════════════════
        let raw = '';
        try {
            raw = await navigator.clipboard.readText();
            raw = raw.replace(/\uFEFF/g, '').replace(/"/g, '').replace(/\r/g, '');
        } catch(e) {
            showNotif('❌ Gagal Baca Clipboard!'); return;
        }

        let lines = raw.split('\n')
            .map(l => l.replace(/\u200B/g, '').trim())
            .filter(l => l.length > 0);

        const is2D = lines.some(l => l.includes('\t'));
        if (is2D) {
            lines = lines
                .map(l => l.split('\t').map(v => v.replace(/\u200B/g, '').trim()).filter(v => v))
                .filter(r => r.length > 0);
        } else {
            lines = [lines];
        }

        // ✅ FIX: Clipboard baru → reset state TAPI langsung jalankan batch pertama
        if (!window._lastClipboard || window._lastClipboard !== raw) {
            window._clipboardBatches = lines;
            window._batchIndex       = 0;
            window._lastClipboard    = raw;
            log('Clipboard baru,', lines.length, 'batch — langsung jalankan baris pertama');
            showNotif(`✅ ${lines.length} Baris terdeteksi, memulai baris 1...`);
            // ✅ TIDAK return — lanjut eksekusi langsung
        }

        // ✅ FIX: Semua batch selesai → reset total agar bisa copy data baru
        if (window._batchIndex >= window._clipboardBatches.length) {
            showNotif('🎉 Semua baris selesai! Copy data baru lalu klik lagi.');
            // ✅ Reset penuh agar klik berikutnya siap terima clipboard baru
            window._lastClipboard    = null;
            window._clipboardBatches = [];
            window._batchIndex       = 0;
            sendToBackground({ action: "ALL_BATCHES_COMPLETED" });
            return;
        }

        const currentBatch      = window._clipboardBatches[window._batchIndex];
        const currentBatchIndex = window._batchIndex + 1;
        const totalBatches      = window._clipboardBatches.length;
        window._batchIndex++;

        log(`Baris ${currentBatchIndex}/${totalBatches}:`, currentBatch);
        showNotif(`Baris ${currentBatchIndex}/${totalBatches} diproses...`);

        // ══════════════════════════════════════════════════════════
        // AUTOFILL UTAMA
        // [0]=UserID [1]=KodeTiket [2]=LinkBukti [3]=Bettingan [4]=Scatter
        // ══════════════════════════════════════════════════════════
        async function executeAutofill(batch, batchIdx, total) {

            // ── 1. Klik Tambah Data ───────────────────────────────
            const addBtn = document.querySelector(
                '.p-2.rounded-md.border.text-xs.font-semibold.bg-slate-500.text-white'
            );
            if (addBtn) {
                addBtn.click();
                for (let i = 0; i < 30; i++) {
                    if (document.querySelectorAll('input, textarea, [role="combobox"]').length > 5) break;
                    await sleep(50);
                }
            } else warn('Tombol Tambah Data tidak ditemukan');

            await sleep(300);

            // ── 2. Dropdown awal ──────────────────────────────────
            const initDropdowns = Array.from(document.querySelectorAll(DROPDOWN_SELECTOR))
                .filter(d => d.offsetParent !== null);
            log('Dropdown awal:', initDropdowns.length);
            for (let i = 0; i < initDropdowns.length; i++) {
                await openAndChooseFirst(initDropdowns[i]);
                await sleep(200);
            }

            await sleep(300);

            // ── 3. Isi field teks ─────────────────────────────────
            const allInputs = Array.from(document.querySelectorAll(
                'input[type="text"], input[type="search"], textarea'
            )).filter(el => el.offsetParent !== null);

            log('Input teks visible:', allInputs.map((e, i) => `[${i}] placeholder="${e.placeholder}"`));

            // [0]=Search [1]="" [2]="" [3]=User ID [4]=Kode Tiket [5]=Link Bukti
            const OFFSET = 3;
            const fieldMap = [
                { clipIdx: 0, inputIdx: OFFSET + 0, label: 'UserID'    },
                { clipIdx: 1, inputIdx: OFFSET + 1, label: 'KodeTiket' },
                { clipIdx: 2, inputIdx: OFFSET + 2, label: 'LinkBukti' },
            ];

            for (const { clipIdx, inputIdx, label } of fieldMap) {
                const val = batch[clipIdx];
                const el  = allInputs[inputIdx];
                if (!el)  { warn(`Field ${label} tidak ada di index ${inputIdx}`); continue; }
                if (!val && val !== 0) { warn(`Nilai ${label} kosong`); continue; }
                log(`Mengetik ${label} [${inputIdx}]: "${val}"`);
                await typeIntoField(el, val, 15);
            }

            // ── 4. Isi Bettingan ──────────────────────────────────
            const rawBetting = String(batch[3] ?? '');
            const bettingVal = rawBetting.replace(/,/g, '').replace(/\./g, '').replace(/[^\d]/g, '');
            log(`Bettingan raw="${rawBetting}" → bersih="${bettingVal}"`);

            let bettingInput = document.querySelector(BETTING_SELECTOR);
            if (!bettingInput) {
                bettingInput = Array.from(document.querySelectorAll('input[type="number"]'))
                    .find(el => el.offsetParent !== null);
            }

            if (bettingInput && bettingVal) {
                bettingInput.scrollIntoView({ block: 'center' });
                await typeIntoField(bettingInput, bettingVal, 10);
                log('Bettingan terisi:', bettingInput.value);
            } else {
                warn('Input Bettingan tidak ditemukan! raw:', rawBetting);
            }

            // ── 5. Isi Scatter ────────────────────────────────────
            const scatterVal = batch[4];
            log('Scatter target:', scatterVal);

            if (scatterVal !== undefined && scatterVal !== '') {
                log('Menunggu dropdown Scatter aktif...');
                const scatterCtrl = await waitForScatterEnabled(4000);
                if (scatterCtrl) {
                    log('Dropdown Scatter aktif, memilih nilai...');
                    await sleep(100);
                    await chooseByValue(scatterCtrl, scatterVal);
                } else {
                    warn('Scatter tetap disabled setelah 4 detik!');
                    showNotif('⚠️ Scatter tidak aktif — cek Bettingan');
                }
            }

            await sleep(100);

            // ── 6. Simpan setelah tekan Spasi ────────────────────
            let saveBtn = null;
            for (let i = 0; i < 20; i++) {
                saveBtn = [...document.querySelectorAll('button')]
                    .reverse()
                    .find(b => b.innerText.trim().toLowerCase() === 'simpan');
                if (saveBtn) break;
                await sleep(50);
            }

            if (saveBtn) {
                saveBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
                saveBtn.focus();
                saveBtn.style.outline = '3px solid #f97316';
                showNotif(`Baris ${batchIdx}/${total} ✅ Tekan SPASI untuk Simpan`);
                log(`Menunggu SPASI untuk simpan baris ${batchIdx}/${total}...`);

                await waitForSpace();
                saveBtn.click();

                // ✅ FIX: Gunakan window.postMessage bukan chrome.runtime.sendMessage
                sendToBackground({ action: 'BATCH_COMPLETED', batchIndex: batchIdx });

            } else {
                warn('Tombol Simpan tidak ditemukan!');
                showNotif('❌ Tombol Simpan tidak ditemukan!');
            }
        }

        executeAutofill(currentBatch, currentBatchIndex, totalBatches);
    })();
}