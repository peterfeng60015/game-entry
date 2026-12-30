// 網頁版 PWA 的 service worker（取代 Godot 匯出的 index.service.worker.js）。
// run.ps1 的 Format-WebBuild 把 Godot 的檔案搬到 engine/、game/、images/ 之後，Godot 產的快取清單還是舊檔名，
// 所以改用這份：匯出時依 build/web 實際的檔案填入清單，版本號是全部檔案內容的雜湊（內容沒變就不會讓玩家重新下載）。
//
// 快取規則：
// - 每個版本一個快取（CACHE_PREFIX＋版本號）。新版 service worker 安裝時先把小檔案（PRECACHE）全部抓好，
//   啟用時刪掉舊版快取，所以同一個版本的檔案不會和舊版混在一起。
// - 大檔案（LAZY：引擎 wasm、遊戲 pck）不在安裝時抓，第一次被頁面要求時才存進快取，避免和頁面同時重複下載。
// - 清單裡的檔案先讀快取、沒有才上網；向網路要的請求一律 cache: 'no-cache'（要伺服器確認過，不用瀏覽器 HTTP 快取裡可能過期的檔）。
// - 打開頁面（navigate）時：快取不齊就先上網，上不了網才給離線頁（index.offline.html）；快取齊了就直接用快取，可以離線玩。
// - 有新版時：打開頁面（navigate）那一刻舊版先向伺服器確認（registration.update()），有新版就等它裝好、傳 'claim' 叫它接手，
//   先回一個同底色的過場頁，新版一接手就重新整理，玩家第一次打開就是新版（舊版從快取開很快，以前常在新版裝好前就進遊戲）。
//   沒網路或等太久就照目前這版開；之後 web/extras.js 在載入頁發現新版裝好時一樣會傳 'claim' 並重新整理，遊戲已經開始就不打斷。
// 上傳 GCS 時這個檔要最後傳（run.ps1 -Deploy），不然新清單可能抓到還沒上傳完的舊檔。
'use strict';

/** @type {string} */
const VERSION = '827de406c5306301';
const CACHE_PREFIX = 'lumen-keeper-';
const CACHE_NAME = CACHE_PREFIX + VERSION;
const INDEX = 'index.html';
const OFFLINE_PAGE = 'index.offline.html';
/** 安裝時就抓的檔案（相對於 service worker 所在的資料夾） @type {string[]} */
const PRECACHE = ["engine/godot.audio.position.worklet.js","engine/godot.audio.worklet.js","engine/godot.js","images/apple-touch-icon.png","images/icon-144.png","images/icon-180.png","images/icon-512.png","images/icon.png","images/splash.png","index.html","index.manifest.json","index.offline.html","shell/extras.js","shell/loading.mp3"];
/** 第一次被要求時才存的大檔案 @type {string[]} */
const LAZY = ["engine/godot.wasm","game/lumen-keeper.pck"];
const ALL = new Set(PRECACHE.concat(LAZY));
/** 打開頁面時向伺服器確認新版最多等多久（沒網路通常馬上失敗） */
const UPDATE_CHECK_MS = 3000;
/** 有新版時等它把小檔案裝好最多多久；逾時就先開目前這版（新版在背景照樣裝完，下次打開時已是 waiting，不用再等） */
const INSTALL_WAIT_MS = 4000;
/** 過場頁等新版接手最多多久就自己重新整理 */
const RELOAD_FALLBACK_MS = 3000;
/** 送過 'claim' 之後這段時間內不再送（新版沒啟用時避免一直重新整理） */
const RECLAIM_AFTER_MS = 15000;

// service worker 所在的資料夾（例如 https://storage.googleapis.com/…/WebGL/），清單裡的路徑都相對於這裡
const BASE = new URL('./', self.location.href).href;

function fresh(path) {
	return new Request(new URL(path, BASE).href, { cache: 'no-cache' });
}

self.addEventListener('install', (event) => {
	event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE.map(fresh))));
});

self.addEventListener('activate', (event) => {
	event.waitUntil(caches.keys()
		.then((keys) => Promise.all(keys
			.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
			.map((key) => caches.delete(key))))
		.then(() => self.clients.claim()));
});

/** 請求的網址換成清單裡的相對路徑；不是這個資料夾底下的回傳 null */
function localPath(url) {
	const u = new URL(url);
	const href = u.origin + u.pathname;
	if (!href.startsWith(BASE)) {
		return null;
	}
	return decodeURIComponent(href.slice(BASE.length));
}

/** 從網路抓（要伺服器確認過），成功就在背景存進快取。
 *  不能等 cache.put 完才回傳：put 要讀完整個檔案，wasm、pck 的下載進度條會停在 0 再一次跳滿 */
async function fetchAndCache(event, cache, path) {
	const response = await fetch(fresh(path));
	if (response.ok) {
		event.waitUntil(cache.put(path, response.clone()).catch(() => {}));
	}
	return response;
}

async function cacheComplete(cache) {
	const hits = await Promise.all([...ALL].map((path) => cache.match(path)));
	return hits.every((hit) => hit !== undefined);
}

/** 等某個 promise，最多 ms 毫秒；逾時或失敗回傳 null */
function within(promise, ms) {
	return Promise.race([
		promise.catch(() => null),
		new Promise((resolve) => setTimeout(() => resolve(null), ms)),
	]);
}

/** 等正在安裝的新版 service worker 裝好（installed），裝失敗（redundant）回傳 null */
function whenInstalled(worker) {
	return new Promise((resolve) => {
		const check = () => {
			if (worker.state === 'installed' || worker.state === 'activating' || worker.state === 'activated') {
				resolve(worker);
			} else if (worker.state === 'redundant') {
				resolve(null);
			}
		};
		worker.addEventListener('statechange', check);
		check();
	});
}

/** 上一次叫新版接手的時間：接手後重新整理又看到同一個 waiting（新版遲遲沒啟用）時不再轉圈，照舊版開，避免一直重新整理 */
let claimSentAt = 0;

/** 打開頁面時先向伺服器確認有沒有新版（重新匯出後第一次打開就換新版）：
 *  有新版就等它裝好、叫它接手，回傳 true。沒網路、沒新版或等太久回傳 false，照目前這版開（之後由 extras.js 在載入頁補救）。
 *  不能在這裡等新版「啟用」：啟用要等舊版手上的請求（就是這個 navigate）結束，會互等，所以只送 'claim' 就回傳 */
async function claimNewVersion() {
	const reg = self.registration;
	if (!reg.waiting) {
		await within(reg.update(), UPDATE_CHECK_MS);
	}
	let next = reg.waiting;
	if (!next && reg.installing) {
		next = await within(whenInstalled(reg.installing), INSTALL_WAIT_MS);
	}
	if (!next || Date.now() - claimSentAt < RECLAIM_AFTER_MS) {
		return false;
	}
	// 別的分頁還開著舊版（可能正在玩）時不換：新版一接手就刪舊快取，舊分頁還沒載的檔會拿到新版。
	// 正在重新整理的這一頁，舊頁面在 navigate 時還算一個 client，所以超過一個才確定有別的分頁
	const windows = await self.clients.matchAll({ type: 'window' });
	if (windows.length > 1) {
		return false;
	}
	claimSentAt = Date.now();
	next.postMessage('claim');
	return true;
}

/** 新版接手前先給的過場頁：和載入頁同底色，新版一接手（controllerchange）就重新整理；萬一沒等到，過一下也重新整理 */
function reloadPage() {
	const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="theme-color" content="#0a0d1a">'
		+ '<style>html,body{margin:0;height:100%;background:#0a0d1a}</style></head><body><script>'
		+ 'var done=false;function go(){if(!done){done=true;location.reload();}}'
		+ 'if(navigator.serviceWorker){navigator.serviceWorker.addEventListener("controllerchange",go);}'
		+ 'setTimeout(go,' + RELOAD_FALLBACK_MS + ');'
		+ '</script></body></html>';
	return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

async function handleNavigate(path) {
	if (await claimNewVersion()) {
		return reloadPage();
	}
	const cache = await caches.open(CACHE_NAME);
	if (await cacheComplete(cache)) {
		return (await cache.match(path)) || fetch(fresh(path));
	}
	try {
		// 不寫回快取：index.html 安裝時就抓好了，這裡拿到的可能是伺服器上已經換掉的新版，存進來會和這版的腳本混用
		return await fetch(fresh(path));
	} catch (err) {
		// 快取不齊又上不了網：遊戲跑不起來，給離線說明頁
		return (await cache.match(OFFLINE_PAGE)) || Response.error();
	}
}

async function handleFile(event, path) {
	const cache = await caches.open(CACHE_NAME);
	const cached = await cache.match(path);
	if (cached) {
		return cached;
	}
	return fetchAndCache(event, cache, path);
}

self.addEventListener('fetch', (event) => {
	const request = event.request;
	if (request.method !== 'GET') {
		return;
	}
	let path = localPath(request.url);
	if (path === null) {
		return;
	}
	if (request.mode === 'navigate') {
		// 網址後面的 ?room=、?debug= 等參數、資料夾網址都當成 index.html（頁面本身由 JS 讀網址參數）
		if (path === '') {
			path = INDEX;
		}
		if (path !== INDEX) {
			return;
		}
		event.respondWith(handleNavigate(path));
	} else if (ALL.has(path)) {
		event.respondWith(handleFile(event, path));
	}
});

self.addEventListener('message', (event) => {
	// 'claim'：web/extras.js 在載入頁發現新版已裝好時傳來，叫新版馬上接手（activate 時 clients.claim()）。
	// 'update'：Godot 的 JavaScriptBridge.pwa_update() 傳的，同樣接手，並重新整理所有頁面
	if (event.data === 'claim') {
		self.skipWaiting();
	} else if (event.data === 'update') {
		self.skipWaiting()
			.then(() => self.clients.claim())
			.then(() => self.clients.matchAll({ type: 'window' }))
			.then((all) => all.forEach((client) => client.navigate(client.url)));
	}
});
