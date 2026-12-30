// 網頁版外掛：給遊戲設定畫面切換全螢幕用的 window.lkFullscreen；手機直拿時蓋上「請轉為橫向」提示；載入頁的下載資訊與載入曲。
// 全螢幕原本是右上角的 HTML 按鈕，2026-11-07 使用者決定搬進遊戲設定的「畫面」選單（game/world/display_mode.gd、game/ui/web_shell.gd）。
// 由 export_presets.cfg 的 html/head_include 載入，run.ps1 匯出後複製到 build/web/shell/。
// 網頁只有在全螢幕時才能鎖定方向（目前只有 Android Chrome 支援）；iPhone Safari 兩者都不支援，只會看到提示。
// 加入主畫面（PWA）後：Android 照 manifest 全螢幕、固定橫向；iPhone 沒有網址列但不能鎖方向，直拿時同樣蓋提示。
(function () {
	'use strict';

	const CSS = `
#lk-rotate {
	position: fixed;
	inset: 0;
	z-index: 20;
	display: none;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	gap: 24px;
	padding: 24px;
	background: #141a29;
	color: #ffd98c;
	font: 18px/1.6 system-ui, "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif;
	text-align: center;
}
#lk-rotate svg { width: 80px; height: 80px; animation: lk-turn 2.4s ease-in-out infinite; }
#lk-rotate button {
	padding: 12px 24px;
	border: 2px solid #ffd98c;
	border-radius: 999px;
	background: transparent;
	color: inherit;
	font: inherit;
	cursor: pointer;
}
/* 放在進度條下方剩下的 10% 高度裡置中（進度條是 bottom: 10%），矮的手機橫向也不會被切到 */
#lk-load-info {
	position: absolute;
	bottom: 0;
	left: 0;
	right: 0;
	height: 10%;
	display: flex;
	align-items: center;
	justify-content: center;
	color: #e0e0e0;
	font: 15px/1.5 system-ui, "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif;
	font-variant-numeric: tabular-nums;
	text-align: center;
	white-space: pre;
}
/* 載入曲提示：進度條（bottom: 10%）正上方，玩家點過畫面、音樂開始後移除 */
#lk-music-hint {
	position: absolute;
	bottom: calc(10% + 28px);
	left: 0;
	right: 0;
	color: #ffd98c;
	font: bold clamp(16px, 2.2vw, 26px)/1.4 system-ui, "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif;
	text-align: center;
	text-shadow: 0 0 6px #0a0d1a, 0 1px 3px #0a0d1a;
	pointer-events: none;
	animation: lk-blink 2.2s ease-in-out infinite;
}
@keyframes lk-blink {
	0%, 100% { opacity: 1; }
	50% { opacity: 0.55; }
}
@keyframes lk-turn {
	0%, 25% { transform: rotate(0deg); }
	50%, 75% { transform: rotate(-90deg); }
	100% { transform: rotate(0deg); }
}
@media (orientation: portrait) and (pointer: coarse) {
	#lk-rotate { display: flex; }
}
`;

	const ICON_PHONE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/></svg>';

	const root = document.documentElement;
	const requestFullscreen = root.requestFullscreen || root.webkitRequestFullscreen;
	const exitFullscreen = document.exitFullscreen || document.webkitExitFullscreen;
	const canLockOrientation = !!(screen.orientation && screen.orientation.lock);

	function isFullscreen() {
		return !!(document.fullscreenElement || document.webkitFullscreenElement);
	}

	function focusCanvas() {
		// 點了 HTML 按鈕後焦點會離開遊戲，電腦上鍵盤就沒反應
		const canvas = document.getElementById('canvas');
		if (canvas) {
			canvas.focus();
		}
	}

	async function enterFullscreen() {
		await requestFullscreen.call(root, { navigationUI: 'hide' });
		if (canLockOrientation) {
			await screen.orientation.lock('landscape').catch(() => {});
		}
	}

	async function toggleFullscreen() {
		// 先把焦點還給遊戲：瀏覽器若一直不回應全螢幕請求，await 會停住，鍵盤就會失效
		focusCanvas();
		try {
			if (isFullscreen()) {
				await exitFullscreen.call(document);
			} else {
				await enterFullscreen();
			}
		} catch (err) {
			console.warn('全螢幕切換失敗', err);
		}
	}

	function formatMB(bytes) {
		return (bytes / 1048576).toFixed(1);
	}

	// 載入頁的下載資訊：Godot 預設 shell 的 onProgress 只更新 #status-progress 的 value／max，
	// 這裡定時讀它算百分比、速度和容量。載入完 shell 會把整個 #status 移除，計時器跟著停
	function watchLoading() {
		const status = document.getElementById('status');
		const progress = document.getElementById('status-progress');
		if (!status || !progress) {
			return;
		}
		const info = document.createElement('div');
		info.id = 'lk-load-info';
		status.appendChild(info);

		// 最近 2 秒的 [時間, 已下載] 取樣，用來算速度
		const samples = [];
		const timer = setInterval(() => {
			if (!status.isConnected) {
				clearInterval(timer);
				return;
			}
			// 失敗時 shell 會藏起進度條改顯示錯誤訊息，之後不會再載入
			if (progress.style.display === 'none') {
				info.style.display = 'none';
				clearInterval(timer);
				return;
			}
			if (progress.position < 0) {
				// 重試時載入器會先回報 0，進度條變成不確定狀態；之後重新取樣
				samples.length = 0;
				info.textContent = '正在連線…';
				return;
			}
			const loaded = progress.value;
			const total = progress.max;
			if (loaded >= total) {
				info.textContent = `下載完成（${formatMB(total)} MB），正在啟動…`;
				return;
			}
			const now = performance.now();
			// 載入器重試時那個檔案的已下載量會歸零，舊的取樣就不能拿來算速度
			if (samples.length > 0 && loaded < samples[samples.length - 1][1]) {
				samples.length = 0;
			}
			samples.push([now, loaded]);
			while (now - samples[0][0] > 2000) {
				samples.shift();
			}
			const [t0, l0] = samples[0];
			const speed = now - t0 >= 400 ? `${formatMB((loaded - l0) / ((now - t0) / 1000))} MB/s` : '— MB/s';
			const percent = Math.floor(loaded / total * 100);
			info.textContent = `下載中 ${percent}%　${formatMB(loaded)} / ${formatMB(total)} MB　${speed}`;
		}, 250);
	}

	// 載入曲（使用者 2026-11-05）：下載 shell/loading.mp3 循環播放。瀏覽器通常要等玩家操作過才准出聲：
	// 一進頁面先試一次（使用者 2026-12-31：從前導頁按進來時多半已經准了），不准就顯示提示，等玩家點畫面或按鍵。
	// 遊戲標題畫面開始放標題曲時呼叫 window.lkStopLoadingMusic() 淡出；
	// 遊戲啟動（#status 被移除）後 STOP_AFTER_START 毫秒還沒收到（例如網址帶 ?room= 直接進房間）就自己淡出。
	// 用 Web Audio 不用 <audio>：iPhone Safari 不能改 <audio> 的音量，做不了淡入淡出
	const MUSIC_URL = 'shell/loading.mp3';
	const MUSIC_GAIN = 0.9;  // 這首比標題曲小聲約 7 dB，放大到兩首聽起來一樣大（標題曲再壓 Audio.MUSIC_DB 的 8 dB）；原本 0.4 幾乎聽不到
	const MUSIC_FADE = 1.5;  // 秒：淡出，和 Audio.MUSIC_FADE 一樣
	const MUSIC_FADE_IN = 0.6;  // 秒：載入頁可能很短，快點聽得到
	const STOP_AFTER_START = 15000;

	function loadingMusic() {
		const status = document.getElementById('status');
		const AudioContextClass = window.AudioContext || window.webkitAudioContext;
		if (!status || !AudioContextClass) {
			window.lkStopLoadingMusic = () => {};
			return;
		}
		const hint = document.createElement('div');
		hint.id = 'lk-music-hint';
		hint.textContent = '點擊畫面播放音樂';
		status.appendChild(hint);

		let ctx = null;
		let gain = null;
		let stopped = false;

		const stop = () => {
			if (stopped) {
				return;
			}
			stopped = true;
			removeListeners();
			hint.remove();
			document.removeEventListener('visibilitychange', onVisibility);
			if (!ctx) {
				return;
			}
			const now = ctx.currentTime;
			gain.gain.cancelScheduledValues(now);
			gain.gain.setValueAtTime(gain.gain.value, now);
			gain.gain.linearRampToValueAtTime(0, now + MUSIC_FADE);
			const closing = ctx;
			setTimeout(() => closing.close().catch(() => {}), MUSIC_FADE * 1000 + 100);
		};
		window.lkStopLoadingMusic = stop;

		// 分頁切到背景時暫停，回來再繼續
		const onVisibility = () => {
			if (!ctx || stopped) {
				return;
			}
			if (document.hidden) {
				ctx.suspend().catch(() => {});
			} else {
				ctx.resume().catch(() => {});
			}
		};

		// 每次操作都試著 resume；第一次操作不一定被瀏覽器認可（例如按 Esc、修飾鍵，或滑動後放開），
		// 這時 AudioContext 還是 suspended，提示和監聽器都留著，等真的跑起來才開始下載播放
		let loading = false;
		const start = () => {
			// 遊戲已經啟動才點的不放：標題曲馬上就要接手
			if (stopped || !status.isConnected) {
				removeListeners();
				return;
			}
			// 還不准出聲時，要在玩家操作的事件裡 resume 才會通過
			if (!ctx) {
				ctx = new AudioContextClass();
				gain = ctx.createGain();
				gain.gain.value = 0;
				gain.connect(ctx.destination);
				document.addEventListener('visibilitychange', onVisibility);
			}
			ctx.resume().catch(() => {}).then(() => {
				if (stopped || loading || !status.isConnected || ctx.state !== 'running') {
					return;
				}
				loading = true;
				removeListeners();
				hint.remove();
				play();
			});
		};

		const play = () => {
			fetch(MUSIC_URL)
				.then((response) => {
					if (!response.ok) {
						throw new Error(`HTTP ${response.status}`);
					}
					return response.arrayBuffer();
				})
				// 舊版 Safari 只支援 callback 形式；新版傳了 callback 仍會回傳 promise，失敗時也要接住，不然 console 出現 unhandled rejection
				.then((data) => new Promise((resolve, reject) => {
					const decoding = ctx.decodeAudioData(data, resolve, reject);
					if (decoding && decoding.catch) {
						decoding.catch(() => {});
					}
				}))
				.then((buffer) => {
					if (stopped) {
						return;
					}
					const source = ctx.createBufferSource();
					source.buffer = buffer;
					source.loop = true;
					source.connect(gain);
					source.start();
					const now = ctx.currentTime;
					gain.gain.setValueAtTime(0, now);
					gain.gain.linearRampToValueAtTime(MUSIC_GAIN, now + MUSIC_FADE_IN);
				})
				.catch((err) => console.warn('載入曲播放失敗', err));
		};

		// 瀏覽器認可的「使用者操作」：觸控的 pointerdown 不算（要放開時的 pointerup／touchend），滑鼠的 mousedown 算
		const events = ['pointerup', 'touchend', 'mousedown', 'keydown'];
		const removeListeners = () => {
			for (const name of events) {
				window.removeEventListener(name, start, true);
			}
		};
		for (const name of events) {
			window.addEventListener(name, start, true);
		}
		// 沒有操作就先試：准的話直接播、提示拿掉；不准時 AudioContext 停在 suspended，等上面的操作事件。
		// 在背景分頁打開時（例如從前導頁按中鍵）等切過來再試，免得看不到的分頁出聲
		const autoStart = () => {
			if (document.hidden) {
				document.addEventListener('visibilitychange', autoStart, { once: true });
				return;
			}
			try {
				start();
			} catch (err) {
				console.warn('載入曲播放失敗', err);  // 沒有音樂就算了，不能擋到後面的全螢幕、轉向提示
			}
		};
		autoStart();

		// 遊戲啟動後 Godot shell 會移除 #status；之後一段時間還沒被標題畫面叫停就自己停
		const watcher = setInterval(() => {
			if (stopped) {
				clearInterval(watcher);
			} else if (!status.isConnected) {
				clearInterval(watcher);
				removeListeners();
				setTimeout(stop, STOP_AFTER_START);
			}
		}, 250);
	}

	// 從主畫面打開的 PWA（manifest 的 display: fullscreen；iPhone 是 standalone）：已經沒有網址列，
	// 不用切換全螢幕（遊戲設定不顯示「畫面」那列）；Android 照 manifest 固定橫向，iPhone 不支援鎖方向，直拿時一樣蓋轉向提示
	function isInstalledApp() {
		return window.navigator.standalone === true
			|| window.matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches;
	}

	// PWA 更新（service worker 是 web/service-worker.js，run.ps1 匯出時產生）：新版上傳後，玩家打開時先跑舊版快取，
	// 瀏覽器同時在背景裝好新版 service worker（waiting）。還在載入頁就叫新版接手（'claim'）並重新整理，玩家直接拿到新版；
	// 遊戲已經開始就不打斷，下次打開時瀏覽器會自己換成新版
	function watchUpdates() {
		const status = document.getElementById('status');
		if (!status || !('serviceWorker' in navigator)) {
			return;
		}
		const sw = navigator.serviceWorker;
		// 第一次安裝（原本沒有 service worker 管這頁）時 controller 是 null，那不算更新，不用重新整理
		const hadController = !!sw.controller;
		let reloading = false;
		sw.addEventListener('controllerchange', () => {
			if (hadController && !reloading && status.isConnected) {
				reloading = true;
				window.location.reload();
			}
		});
		const claim = (worker) => {
			if (worker && hadController && status.isConnected) {
				worker.postMessage('claim');
			}
		};
		const whenInstalled = (installing) => {
			if (!installing) {
				return;
			}
			installing.addEventListener('statechange', () => {
				if (installing.state === 'installed') {
					claim(installing);
				}
			});
		};
		const watch = (reg) => {
			if (!reg) {
				return;
			}
			// 打開頁面時瀏覽器就會去檢查新版，查到時可能已經裝好（waiting）或正在裝（installing）
			claim(reg.waiting);
			whenInstalled(reg.installing);
			reg.addEventListener('updatefound', () => whenInstalled(reg.installing));
		};
		sw.getRegistration().then(watch).catch(() => {});
	}

	function init() {
		const style = document.createElement('style');
		style.textContent = CSS;
		document.head.appendChild(style);
		watchLoading();
		loadingMusic();
		watchUpdates();

		const rotate = document.createElement('div');
		rotate.id = 'lk-rotate';
		rotate.innerHTML = `${ICON_PHONE}<div>請將手機轉為橫向遊玩</div>`;
		document.body.appendChild(rotate);

		// 遊戲設定畫面的「畫面」選單（game/ui/web_shell.gd 用 JavaScriptBridge 呼叫）。
		// 遊戲在玩家點擊或按鍵後的下一幀才呼叫，仍在瀏覽器允許要求全螢幕的時間內
		const supported = !!requestFullscreen && !isInstalledApp();
		window.lkFullscreen = {
			supported: () => (supported ? 1 : 0),
			isOn: () => (isFullscreen() ? 1 : 0),
			set: (on) => {
				if (!supported || !!on === isFullscreen()) {
					return;
				}
				toggleFullscreen();
			},
		};
		if (!supported) {
			return;
		}

		if (canLockOrientation) {
			const landscape = document.createElement('button');
			landscape.type = 'button';
			landscape.textContent = '全螢幕橫向遊玩';
			landscape.addEventListener('click', toggleFullscreen);
			rotate.appendChild(landscape);
		}
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', init);
	} else {
		init();
	}
})();
