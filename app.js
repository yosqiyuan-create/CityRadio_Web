/* シティラジオ by Urushihara — Web版 */
(() => {
  'use strict';

  const VERSION = 'v1.0.15';
  const APP_TITLE = 'シティラジオ by Urushihara';
  const START_TIMEOUT_MS = 15000;   // これ以内に音が出なければ次の配信先へ
  const STALL_LIMIT_MS = 25000;     // 再生中にこれ以上止まったら再接続
  const LS = { favsOld: 'cr.favs.v1', favs: 'cr.favs.v2', boostOld: 'cr.boost.v1', noBoostOld: 'cr.noBoost.v1', checks: 'cr.checks.v4', boost: 'cr.boost.v2', noBoost: 'cr.noBoost.v2', custom: 'cr.genres.v1' };

  // ---------- 保存 ----------
  const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { report('保存できませんでした', describe(e)); } };

  let favorites = load(LS.favs, []);   // [{ k: 配信アドレスの鍵, name, sub, url }]（配信アドレスで覚える）
  let checks = load(LS.checks, {});          // id -> { ok, url, reason, at }

  // ---------- 局 ----------
  const categories = window.CR_CATEGORIES || [];
  const stationsOf = key => categories.find(c => c.key === key)?.stations || [];
  const allStations = () => categories.flatMap(c => stationsOf(c.key));
  for (const c of categories) for (const s of c.stations) s.cat = c.key;
  const byId = id => allStations().find(s => s.id === id) || favExtra().find(s => s.id === id);
  // 星と音量アップは配信アドレスで覚える（アプリが探してきた局でも、次に開いた時に残る）
  const skey = s => urlKey((s && s.urls && s.urls[0]) || '');
  const byKey = k => allStations().find(s => s.urls.some(u => urlKey(u) === k));
  const favExtra = () => favorites.filter(f => !byKey(f.k)).map(f => ({ id: `fav-${f.k}`, name: f.name, sub: f.sub || '', urls: [f.url], fav: true }));
  const isFav = s => favorites.some(f => f.k === skey(s) || s.urls.some(u => urlKey(u) === f.k));

  // ---------- エラー（全文） ----------
  const errors = [];
  const describe = e => {
    if (!e) return '（詳細なし）';
    if (typeof e === 'string') return e;
    const parts = [];
    if (e.name) parts.push(`種類: ${e.name}`);
    if (e.message) parts.push(`内容: ${e.message}`);
    if (e.code !== undefined) parts.push(`コード: ${e.code}`);
    if (e instanceof MediaError || (e.code && e.MEDIA_ERR_NETWORK !== undefined)) {
      const names = { 1: '再生が中止されました(MEDIA_ERR_ABORTED)', 2: 'ネットワークエラー(MEDIA_ERR_NETWORK)', 3: '音声を解読できません(MEDIA_ERR_DECODE)', 4: 'この形式・配信先には対応していないか、配信先が見つかりません(MEDIA_ERR_SRC_NOT_SUPPORTED)' };
      parts.push(`説明: ${names[e.code] || '不明'}`);
    }
    if (e.stack) parts.push(`スタック: ${e.stack}`);
    if (!parts.length) { try { parts.push(JSON.stringify(e)); } catch { parts.push(String(e)); } }
    return parts.join('\n');
  };
  const stamp = () => {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  function report(title, detail) {
    errors.unshift({ at: stamp(), title, detail: String(detail ?? '') });
    if (errors.length > 100) errors.length = 100;
    renderErrors();
  }
  window.addEventListener('error', ev => {
    // 曲名取得で読んだ他サイトのスクリプトの失敗は無視（曲名なしと表示するだけ）
    if (!ev.filename || !ev.filename.startsWith(location.origin) || ev.message === 'Script error.') return;
    report('アプリ内でエラーが起きました', `${ev.message}\n場所: ${ev.filename}:${ev.lineno}:${ev.colno}\n${ev.error?.stack || ''}`);
  });
  window.addEventListener('unhandledrejection', ev => report('アプリ内で処理されなかったエラー', describe(ev.reason)));

  const quietLog = [];
  const quiet = (title, detail) => { quietLog.push(`[${stamp()}] ${title}\n${detail}`); };
  const hiddenText = () => {
    const list = allStations().filter(s => session[s.id] && !session[s.id].ok);
    if (!list.length) return '';
    return '【鳴らせなかったため一覧に並べていない局】\n' + list.map(s => `・${s.name}（${s.sub}）\n${session[s.id].reason || ''}`).join('\n');
  };
  const allErrorText = () => [
    `${APP_TITLE} ${VERSION} エラー全文`,
    `端末: ${navigator.userAgent}`,
    `表示: ${isStandalone() ? 'ホーム画面のアプリ' : 'ブラウザ'}`,
    `時刻: ${stamp()}`,
    '',
    ...errors.map(e => `[${e.at}] ${e.title}\n${e.detail}\n`),
    hiddenText(),
    ...quietLog,
  ].join('\n');

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
      let ok = false; try { ok = document.execCommand('copy'); } catch { ok = false; }
      ta.remove();
      return ok;
    }
  }

  const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

  // ---------- 再生 ----------
  const audio = document.getElementById('player');
  let current = null;        // 再生中（または接続中）の局
  let lastStation = null;    // ロック画面の▶で再開する局
  let state = 'idle';        // idle | connecting | playing
  let statusText = '';
  let gen = 0;               // 古い処理を無視するための番号
  let reconnects = 0;
  let userStopped = true;
  let stallTimer = null;
  let resumeTimer = null;
  let playingUrl = null;
  let song = null;           // { title, artist } または null（曲名なし）
  let songInfo = '';

  function setState(s, text = '') { state = s; statusText = text; renderNowPlaying(); renderLists(); updateMediaSession(); }

  function stopAudio() {
    clearTimeout(stallTimer);
    audio.pause();
    audio.removeAttribute('src');
    try { audio.load(); } catch { /* 無視 */ }
  }

  function stopMeta() {
    if (window.CRMeta) window.CRMeta.stop();
    song = null; songInfo = '';
  }
  function startMeta(station, url) {
    stopMeta();
    if (!window.CRMeta) return;
    window.CRMeta.start(url, (m, info) => {
      if (!current || current.id !== station.id) return;
      song = m; songInfo = info || '';
      renderNowPlaying();
      updateMediaSession();
    });
  }

  // ---------- 音量アップ（切 → 150% → 200% → 切） ----------
  // 本体のプレーヤーには手を付けず、同じ配信を2台目のプレーヤーで受けて Web Audio で大きくする。
  // 2台目から音が出たのを確かめてから本体を消音にするので、無音の時間は作らない。
  // 局によっては他サイトからの増幅を許していない（無音になる）ため、その局は覚えて次から試さない。
  let boostPref = load(LS.boost, {});     // id -> 1.5 | 2（効いた音量）
  let noBoost = load(LS.noBoost, {});     // id -> true（音量アップ不可）
  let boostState = 'off';                 // off | trying | on
  let boostLevel = 0;
  let boostGen = 0;
  let actx = null, bEl = null, gainNode = null, analyser = null;

  function ensureGraph() {
    if (actx) return true;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    actx = new AC();
    bEl = new Audio();
    // 増幅するには配信側の許可（CORS）が要るため、この音量アップ用プレーヤーだけ crossOrigin を付ける。
    // 本体の再生と局の確認には付けない
    bEl.crossOrigin = 'anonymous';
    bEl.setAttribute('playsinline', '');
    bEl.preload = 'auto';
    const src = actx.createMediaElementSource(bEl);
    analyser = actx.createAnalyser(); analyser.fftSize = 2048;
    gainNode = actx.createGain(); gainNode.gain.value = 0;
    // 音が割れないよう、大きくなり過ぎた所を抑える（リミッター）
    const limiter = actx.createDynamicsCompressor();
    limiter.threshold.value = -3; limiter.knee.value = 0; limiter.ratio.value = 20;
    limiter.attack.value = 0.002; limiter.release.value = 0.2;
    src.connect(analyser);
    src.connect(gainNode); gainNode.connect(limiter); limiter.connect(actx.destination);
    return true;
  }
  // 局を押した時（ユーザー操作の中）に準備だけしておく
  function boostWarm() {
    try { if (ensureGraph() && actx.state !== 'running') actx.resume().catch(() => {}); } catch { /* 無視 */ }
  }
  function boostOff() {
    boostGen++;
    if (gainNode) gainNode.gain.value = 0;
    if (bEl) { try { bEl.pause(); bEl.removeAttribute('src'); bEl.load(); } catch { /* 無視 */ } }
    audio.muted = false;   // 本体の音は止めずに、そのまま通常再生へ
    boostState = 'off'; boostLevel = 0;
  }
  function peakNow(buf) {
    analyser.getFloatTimeDomainData(buf);
    let p = 0; for (let i = 0; i < buf.length; i++) { const v = Math.abs(buf[i]); if (v > p) p = v; }
    return p;
  }
  function boostStart(level) {
    const station = current;
    if (!station || state !== 'playing' || !playingUrl || document.hidden || noBoost[skey(station)]) return;
    if (!ensureGraph()) return;
    if (actx.state !== 'running') actx.resume().catch(() => {});
    boostOff();
    const my = ++boostGen;
    boostState = 'trying'; boostLevel = level;
    renderNowPlaying();
    const t0 = Date.now();
    let playingAt = 0, silentSince = 0;
    const onPlaying = () => { if (!playingAt) playingAt = Date.now(); };
    const onBroken = () => {
      if (my !== boostGen) return;
      if (boostState === 'trying' && !audio.paused) {
        // 配信側が増幅を許していない → この局は音量アップ不可として覚える
        cleanup(); boostOff();
        noBoost[skey(station)] = true; save(LS.noBoost, noBoost); delete boostPref[skey(station)]; save(LS.boost, boostPref);
        renderNowPlaying(); return;
      }
      if (boostState === 'on') { cleanup(); boostOff(); renderNowPlaying(); }
    };
    bEl.addEventListener('playing', onPlaying);
    bEl.addEventListener('error', onBroken);
    bEl.addEventListener('ended', onBroken);
    bEl.src = playingUrl;
    const p = bEl.play(); if (p && p.catch) p.catch(() => {});
    const buf = new Float32Array(analyser.fftSize);
    const cleanup = () => { clearInterval(iv); bEl.removeEventListener('playing', onPlaying); bEl.removeEventListener('error', onBroken); bEl.removeEventListener('ended', onBroken); };
    const iv = setInterval(() => {
      if (my !== boostGen || !current || current.id !== station.id) { cleanup(); return; }
      const peak = peakNow(buf);
      const now = Date.now();
      if (boostState === 'trying') {
        if (peak > 0.0005 && actx.state === 'running') {
          gainNode.gain.value = boostLevel;
          audio.muted = true;          // 2台目の大きい音に切り替え
          boostState = 'on';
          boostPref[skey(station)] = boostLevel; save(LS.boost, boostPref);
          renderNowPlaying();
        } else if (playingAt && now - playingAt > 2500) {
          // 再生は始まったのに無音 → この局は音量アップ不可として覚える
          cleanup();
          const silent = actx.state === 'running';
          boostOff();
          if (silent) { noBoost[skey(station)] = true; save(LS.noBoost, noBoost); delete boostPref[skey(station)]; save(LS.boost, boostPref); }
          renderNowPlaying();
        } else if (now - t0 > 8000) {
          cleanup(); boostOff(); renderNowPlaying(); // つながらない時は通常再生のまま
        }
        return;
      }
      // 増幅中に2台目が黙ったら、すぐ通常再生へ戻す
      if (peak > 0.0005) silentSince = 0;
      else if (!silentSince) silentSince = now;
      else if (now - silentSince > 2500) { cleanup(); boostOff(); renderNowPlaying(); }
    }, 100);
  }
  function boostCycle() {
    if (!current || noBoost[skey(current)]) return;
    boostWarm();
    const cur = boostState === 'off' ? 0 : boostLevel;
    const next = cur === 0 ? 1.5 : cur === 1.5 ? 2 : 0;
    if (next === 0) { boostOff(); delete boostPref[skey(current)]; save(LS.boost, boostPref); renderNowPlaying(); return; }
    if (boostState === 'on') { boostLevel = next; gainNode.gain.value = next; boostPref[skey(current)] = next; save(LS.boost, boostPref); renderNowPlaying(); return; }
    boostStart(next);
  }
  function boostAuto() {
    if (current && boostPref[skey(current)] && !noBoost[skey(current)]) boostStart(boostPref[skey(current)]);
  }
  function boostButton() {
    if (!current || state !== 'playing') return '';
    if (noBoost[skey(current)]) return '<button id="boostBtn" class="boost ng" disabled>音量アップ不可</button>';
    const label = boostState === 'trying' ? `音量アップ ${Math.round(boostLevel * 100)}%…`
      : boostState === 'on' ? `音量アップ ${Math.round(boostLevel * 100)}%` : '音量アップ 切';
    return `<button id="boostBtn" class="boost${boostState === 'on' ? ' on' : ''}">${label}</button>`;
  }
  // 画面を閉じたり他のアプリを開いた時は、通常再生に戻して音だけ続ける
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (boostState !== 'off') { boostOff(); renderNowPlaying(); } }
    else if (current && state === 'playing' && boostState === 'off') boostAuto();
  });
  window.addEventListener('pagehide', () => { if (boostState !== 'off') boostOff(); });

  function stop() {
    gen++;
    stopMeta();
    boostOff();
    userStopped = true;
    clearInterval(resumeTimer); resumeTimer = null;
    stopAudio();
    current = null;
    setState('idle');
  }

  function toggle(id) {
    const s = byId(id);
    if (!s) return;
    if (current && current.id === s.id) { stop(); return; }
    boostWarm();
    reconnects = 0;
    play(s);
  }

  function play(station) {
    const my = ++gen;
    userStopped = false;
    clearInterval(resumeTimer); resumeTimer = null;
    stopMeta();
    boostOff();
    current = station;
    lastStation = station;
    setState('connecting', '接続中…');
    // iPhoneは押した瞬間にplay()を呼ばないと音を出させてくれないため、最初の候補はここで同期的に開始する
    const preferred = checks[station.id]?.ok && checks[station.id].url ? [checks[station.id].url] : [];
    const urls = [...new Set([...preferred, ...station.urls])].filter(u => !blocked(u));
    run(station, urls, my);
  }

  function attempt(url, my) {
    return new Promise(resolve => {
      let done = false;
      const finish = v => {
        if (done) return; done = true;
        audio.removeEventListener('playing', onPlaying);
        audio.removeEventListener('error', onError);
        clearTimeout(timer);
        resolve(v);
      };
      const onPlaying = () => finish(null);
      const onError = () => finish(describe(audio.error) || '再生エラー');
      audio.addEventListener('playing', onPlaying);
      audio.addEventListener('error', onError);
      const timer = setTimeout(() => finish(`${START_TIMEOUT_MS / 1000}秒以内に音が出ませんでした（応答なし）`), START_TIMEOUT_MS);
      clearTimeout(stallTimer);
      audio.src = url;
      const p = audio.play();
      if (p && p.catch) p.catch(e => {
        if (e && e.name === 'AbortError') return; // src切替によるもの。errorイベント側で判断
        if (e && e.name === 'NotAllowedError') finish('iPhoneが自動再生を止めました。もう一度局を押してください。\n' + describe(e));
        else finish(describe(e));
      });
      if (my !== gen) finish('（別の局に切り替えました）');
    });
  }

  async function run(station, urls, my) {
    const failures = [];
    const tryList = async list => {
      for (let i = 0; i < list.length; i++) {
        if (my !== gen) return true;
        setState('connecting', `接続中…（${i + 1}/${list.length}）`);
        const err = await attempt(list[i], my);
        if (my !== gen) return true;
        if (!err) { playingUrl = list[i]; return true; }
        failures.push(`${list[i]}\n   → ${err}`);
      }
      return false;
    };
    let ok = await tryList(urls);
    if (!ok && station.lookup && my === gen) {
      setState('connecting', '別の配信先を検索中…');
      try {
        const found = (await radioBrowser(station.lookup)).filter(u => !urls.includes(u) && !blocked(u));
        if (!found.length) failures.push(`radio-browser.info で「${station.lookup}」の別の配信先（https）は見つかりませんでした`);
        ok = await tryList(found);
      } catch (e) {
        failures.push('radio-browser.info の検索に失敗: ' + describe(e));
      }
    }
    if (my !== gen) return;
    if (ok) {
      setState('playing');
      startMeta(station, playingUrl);
      boostAuto();
      return;
    }
    stopAudio();
    current = null;
    userStopped = true;
    // 鳴らせなかった局は一覧から外す（次に開いた時にもう一度確認します）
    checks[station.id] = { ok: false, reason: failures.join('\n'), at: Date.now() };
    save(LS.checks, checks);
    setState('idle');
    report(`「${station.name}」を再生できませんでした${station.exact ? '（別の局には変えていません）' : ''}`,
      `試した配信先と理由（全${failures.length}件）:\n` + failures.map((f, i) => `${i + 1}. ${f}`).join('\n'));
  }

  // 再生中の途切れ・停止の見張り
  audio.addEventListener('playing', () => {
    clearTimeout(stallTimer);
    clearInterval(resumeTimer); resumeTimer = null;
    if (current && state !== 'playing' && gen) { state = 'playing'; statusText = ''; renderNowPlaying(); renderLists(); updateMediaSession(); }
  });
  const onStall = () => {
    if (!current || state !== 'playing') return;
    statusText = '電波待ち（バッファ中）…'; renderNowPlaying();
    clearTimeout(stallTimer);
    const my = gen;
    stallTimer = setTimeout(() => { if (my === gen && audio.paused === false && audio.readyState < 3) dropped('25秒間音が止まったままでした'); }, STALL_LIMIT_MS);
  };
  audio.addEventListener('waiting', onStall);
  audio.addEventListener('stalled', onStall);
  audio.addEventListener('error', () => { if (current && state === 'playing') dropped(describe(audio.error)); });
  audio.addEventListener('ended', () => { if (current && state === 'playing') dropped('配信側で放送が終了しました'); });

  // 電話などで止められた時：止まった理由が自分の操作でなければ、少しずつ再開を試みる
  audio.addEventListener('pause', () => {
    if (userStopped || !current || state !== 'playing' || resumeTimer) return;
    const station = current;
    statusText = '一時停止中（電話など）— 終わったら自動で再開します'; renderNowPlaying();
    let tries = 0;
    clearInterval(resumeTimer);
    resumeTimer = setInterval(() => {
      tries++;
      if (userStopped || current !== station || tries > 180) { clearInterval(resumeTimer); resumeTimer = null; return; }
      if (!audio.paused) { clearInterval(resumeTimer); resumeTimer = null; return; }
      // ライブ配信なので、つなぎ直して最新の音から再開する
      const src = audio.currentSrc || audio.src;
      if (src) { audio.src = src; }
      audio.play().catch(() => { /* 通話中はまだ鳴らせない。次の回に再試行 */ });
    }, 5000);
  });

  function dropped(reason) {
    const s = current;
    if (!s) return;
    if (reconnects < 2) {
      reconnects++;
      report(`「${s.name}」が途切れたので再接続します（${reconnects}回目）`, reason);
      play(s);
    } else {
      report(`「${s.name}」が何度も途切れたため停止しました`, reason);
      stop();
    }
  }

  async function radioBrowser(name) {
    const hosts = ['https://de1.api.radio-browser.info', 'https://de2.api.radio-browser.info', 'https://fi1.api.radio-browser.info', 'https://all.api.radio-browser.info'];
    let last;
    for (const h of hosts) {
      try {
        const r = await fetchWithTimeout(`${h}/json/stations/byname/${encodeURIComponent(name)}?hidebroken=true&order=clickcount&reverse=true&limit=10`, {}, 8000);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const arr = await r.json();
        const urls = [];
        for (const it of arr) for (const k of ['url_resolved', 'url']) {
          const u = it[k];
          if (u && u.startsWith('https://') && !urls.includes(u)) urls.push(u);
        }
        return urls.slice(0, 6);
      } catch (e) { last = e; }
    }
    throw last || new Error('radio-browser.info に接続できませんでした');
  }

  // ---------- ロック画面・コントロールセンター ----------
  function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const s = current || lastStation;
    try {
      if (s) {
        const hasSong = current && song && (song.title || song.artist);
        navigator.mediaSession.metadata = new MediaMetadata({
          title: hasSong ? (song.title || song.artist) : s.name,
          artist: hasSong ? `${song.artist ? song.artist + '・' : ''}${s.name}` : s.sub,
          album: APP_TITLE,
          artwork: [
            { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
            { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          ],
        });
      }
      navigator.mediaSession.playbackState = current ? (state === 'playing' ? 'playing' : 'paused') : 'paused';
    } catch (e) { /* 古いiOSでは一部未対応 */ }
  }
  if ('mediaSession' in navigator) {
    const set = (a, h) => { try { navigator.mediaSession.setActionHandler(a, h); } catch { /* 未対応 */ } };
    set('play', () => { if (!current && lastStation) { reconnects = 0; play(lastStation); } else if (current && audio.paused) { audio.play().catch(e => report('再生を再開できませんでした', describe(e))); } });
    set('pause', () => stop());
    set('stop', () => stop());
    for (const a of ['seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack']) set(a, null);
  }

  // ---------- 通信 ----------
  function fetchWithTimeout(url, opts, ms) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    return fetch(url, { ...opts, signal: ctl.signal, cache: 'no-store' }).finally(() => clearTimeout(t));
  }

  // ---------- 局の確認（再生とは完全に別。音は出さない） ----------
  // ・同時に2局まで。再生・停止・局の切り替えで止めたり、やり直したりしない
  // ・1局8秒。終わらなければ後でもう1回だけ確認し、先の局へ進む
  // ・2回とも確認できなかった局は、今回だけ一覧に出さない（データは消さない。次に開いた時にまた確認）
  // ・確認の失敗はメイン画面に出さない
  const CHECK_SLOTS = 2;
  const CHECK_MS = 8000;
  let probeMode = 'play';            // play: 消音で再生して確かめる / load: 読み込みだけで確かめる
  let needGesture = false;
  const session = {};                // id -> { ok, reason }（今回の確認結果）
  const pending = new Set();         // まだ確認が終わっていない局
  let checkRunning = false;

  function makeProbe() {
    const a = new Audio();
    a.muted = true; a.volume = 0; a.defaultMuted = true;
    a.setAttribute('muted', ''); a.setAttribute('playsinline', '');
    a.preload = 'auto';
    return a;
  }
  const probes = Array.from({ length: CHECK_SLOTS }, makeProbe);

  // 確認のせいで再生中の音が止まった時は、すぐ戻して、以後は読み込みだけで確かめる
  function guardMain() {
    if (current && state === 'playing' && !userStopped && audio.paused) {
      probeMode = 'load';
      audio.play().catch(() => {});
    }
  }

  function probeUrl(a, url, ms) {
    return new Promise(resolve => {
      let done = false, start = null;
      const mode = probeMode;
      const finish = v => {
        if (done) return; done = true;
        clearTimeout(t);
        a.removeEventListener('timeupdate', tick);
        a.removeEventListener('canplay', ready);
        a.removeEventListener('loadedmetadata', ready);
        a.removeEventListener('error', err);
        try { a.pause(); a.removeAttribute('src'); a.load(); } catch { /* 無視 */ }
        guardMain();
        resolve(v);
      };
      const tick = () => {
        const ct = a.currentTime;
        if (start === null) { start = ct; return; }
        if (ct - start >= 0.3 || ct > 0.5) finish({ ok: true });
      };
      const ready = () => { if (mode === 'load' || needGesture) finish({ ok: true }); };
      const err = () => finish({ ok: false, reason: 'audio要素で再生できませんでした。' + describe(a.error).replace(/\n/g, ' ') });
      const t = setTimeout(() => finish({ ok: null, reason: `${Math.round(ms / 1000)}秒以内に確認できませんでした` }), ms);
      a.addEventListener('timeupdate', tick);
      a.addEventListener('canplay', ready);
      a.addEventListener('loadedmetadata', ready);
      a.addEventListener('error', err);
      a.muted = true; a.volume = 0;
      a.src = url;
      if (mode === 'load') { try { a.load(); } catch (e) { finish({ ok: false, reason: describe(e) }); } return; }
      const p = a.play();
      if (p && p.catch) p.catch(e => {
        if (!e || done) return;
        if (e.name === 'NotAllowedError') { needGesture = true; return; } // 読み込みだけで確かめる
        if (e.name !== 'AbortError') finish({ ok: false, reason: `audio要素で再生できませんでした（${e.name}）。${e.message || ''}` });
      });
      setTimeout(guardMain, 300);
    });
  }

  async function checkStation(a, s) {
    if (!usableUrls(s).length) return { ok: false, reason: 'Live365や広告が割り込む配信、またはhttpsでない配信のため使いません' };
    const deadline = Date.now() + CHECK_MS;
    const reasons = [];
    let timedOut = false;
    for (const u of usableUrls(s)) {
      const left = deadline - Date.now();
      if (left < 500) { timedOut = true; break; }
      if (!u.startsWith('https://')) { reasons.push(`${u}\n   → httpsではないため使いません`); continue; }
      const r = await probeUrl(a, u, left);
      if (r.ok) return { ok: true, url: u };
      if (r.ok === null) timedOut = true;
      reasons.push(`${u}\n   → ${r.reason}`);
    }
    return { ok: timedOut ? null : false, reason: reasons.join('\n') || `${CHECK_MS / 1000}秒以内に確認できませんでした` };
  }

  const queue = [];
  const collectingKeys = new Set();   // 候補を集めている分類（集め終わるまで確認係は待つ）
  function enqueue(list) {
    for (const s of list) {
      if (pending.has(s.id)) continue;
      pending.add(s.id); delete session[s.id];
      queue.push({ s, round: 1 });
    }
    renderListsSoon();
    if (list.length && !checkRunning && typeof startWorkers === 'function') startWorkers();
  }
  const okCount = key => stationsOf(key).filter(x => session[x.id]?.ok).length;
  function checkAll() {
    // 内蔵の局を先に、集めた候補は分類をまたいで人気順に交互に並べる
    const fixed = allStations().filter(s => !s.dyn);
    const dyn = [];
    const lists = categories.map(c => c.stations.filter(s => s.dyn));
    for (let i = 0; lists.some(l => i < l.length); i++) for (const l of lists) if (l[i]) dyn.push(l[i]);
    enqueue([...fixed, ...dyn]);
    startWorkers();
  }
  async function startWorkers() {
    if (checkRunning) return;
    checkRunning = true;
    const worker = async a => {
      for (;;) {
        if (!queue.length) { if (!collectingKeys.size) break; await new Promise(r => setTimeout(r, 400)); continue; }
        const job = queue.shift();
        const { s } = job;
        // その分類が20局に達したら、残りの候補は試さない
        if (s.dyn && okCount(s.cat) >= PER_CATEGORY) { pending.delete(s.id); session[s.id] = { ok: false, reason: '分類の上限（20局）に達したため' }; renderListsSoon(); continue; }
        let r;
        try { r = await checkStation(a, s); } catch (e) { r = { ok: false, reason: describe(e) }; }
        if (r.ok === null && job.round === 1) { queue.push({ s, round: 2 }); continue; } // 後でもう1回だけ
        session[s.id] = { ok: r.ok === true, reason: r.reason };
        pending.delete(s.id);
        if (r.ok === true) { checks[s.id] = { ok: true, url: r.url, at: Date.now() }; save(LS.checks, checks); }
        else if (r.ok === false) { checks[s.id] = { ok: false, reason: r.reason, at: Date.now() }; save(LS.checks, checks); }
        // 2回とも時間切れの局は、端末の記録はそのままにして今回だけ出さない
        renderListsSoon();
      }
    };
    await Promise.all(probes.map(worker));
    checkRunning = false;
    renderListsSoon();
  }


  // iPhoneが消音の再生も止めた時は、画面に触れた時に確認用プレーヤーの許可を取る（確認は止めない）
  document.addEventListener('pointerdown', () => {
    if (!needGesture) return;
    for (const a of probes) if (!a.src) a.play().catch(() => {});
  }, true);

  // 今回確認が終わった局はその結果、まだの局は前回覚えた結果で出す
  const visible = s => (current && current.id === s.id)
    || (usableUrls(s).length > 0 && (session[s.id] ? session[s.id].ok : checks[s.id]?.ok === true));
  const categoryPending = key => stationsOf(key).some(s => pending.has(s.id)) || collectingKeys.has(key);

  // ---------- 画面 ----------
  const $ = sel => document.querySelector(sel);
  const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function rowHTML(s) {
    const active = current && current.id === s.id;
    const fav = isFav(s);
    const icon = !active ? '▶' : (state === 'connecting' ? '…' : '■');
    return `<li class="row${active ? ' active' : ''}">
      <button class="play" data-id="${esc(s.id)}" aria-label="${esc(s.name)}を${active ? '止める' : '再生'}">
        <span class="icon">${icon}</span>
        <span class="text"><span class="name">${esc(s.name)}</span><span class="sub">${esc(s.sub)}${s.pref ? '・' + esc(s.pref) : ''}</span></span>
      </button>
      <button class="fav${fav ? ' on' : ''}" data-fav="${esc(s.id)}" aria-label="${fav ? 'お気に入りから外す' : 'お気に入りに入れる'}">${fav ? '★' : '☆'}</button>
    </li>`;
  }

  let listTimer = null;
  const renderListsSoon = () => { if (!listTimer) listTimer = setTimeout(() => { listTimer = null; renderLists(); }, 250); };

  // 検索：言葉を消すと元の一覧に戻る。見つからない時も検索欄はそのまま使える
  let search = '';
  const norm = t => String(t || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  const matches = (s, q) => norm(`${s.name} ${s.sub || ''}`).includes(q);

  function renderLists() {
    const q = norm(search);
    // お気に入り
    const favStations = favorites.map(f => byKey(f.k) || favExtra().find(x => x.id === `fav-${f.k}`)).filter(Boolean).filter(s => !q || matches(s, q));
    $('#favorites').innerHTML = favStations.length
      ? `<h2>★ お気に入り</h2><ul>${favStations.map(rowHTML).join('')}</ul>` : '';

    const html = [];
    for (const c of categories) {
      const list = stationsOf(c.key).filter(visible).slice(0, PER_CATEGORY);
      if (q) {
        const hits = norm(c.title).includes(q) ? list : list.filter(s => matches(s, q));
        if (hits.length) html.push(`<section><h2>${esc(c.title)}</h2><ul>${hits.map(rowHTML).join('')}</ul></section>`);
        continue;
      }
      const busy = categoryPending(c.key);
      const del = c.custom ? ` <button class="delgenre" data-delgenre="${esc(c.key)}">${armedGenre === c.key ? 'もう一度押すと消えます' : '消す'}</button>` : '';
      html.push(`<section><h2>${esc(c.title)}${busy && list.length ? ' <span class="checking">確認中…</span>' : ''}${del}</h2>${list.length ? `<ul>${list.map(rowHTML).join('')}</ul>` : `<p class="note">${busy ? '確認中…' : '今は鳴らせる局がありません'}</p>`}</section>`);
    }
    if (q && !html.length && !favStations.length) html.push('<p class="note notfound">見つかりませんでした</p>');
    $('#lists').innerHTML = html.join('');
  }
  document.addEventListener('input', ev => {
    if (ev.target.id === 'search') { search = ev.target.value; renderLists(); }
  });
  document.addEventListener('search', ev => {
    if (ev.target.id === 'search') { search = ev.target.value; renderLists(); }
  }, true);

  function renderNowPlaying() {
    const el = $('#now');
    document.body.classList.toggle('playing', !!current);
    if (!current) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    const label = state === 'playing' ? (statusText || '再生中') : (statusText || '接続中…');
    const songLine = state !== 'playing' ? ''
      : (song ? `<div class="song"><div class="songtext" id="songText"><span class="songtitle">♪ ${esc(song.title || '（曲名なし）')}</span><span class="songartist">${esc(song.artist || '（歌手名なし）')}</span></div>
          <button id="copySong" class="copysong">曲名をコピー</button></div>`
        : `<div class="song"><div class="songtext"><span class="songtitle none">曲名なし</span></div></div>`);
    el.innerHTML = `<div class="nowtop"><div class="nowtext"><div class="nowname">${esc(current.name)}</div><div class="nowstate ${state}">${esc(label)}</div></div>
      <button id="stopBtn" aria-label="停止">■ 停止</button></div>${songLine}${boostButton()}`;
  }

  function renderProgress() { $('#progress').hidden = true; }


  function renderErrors() {
    const el = $('#errors');
    if (!errors.length) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.innerHTML = `<h2>エラー・聞けない局（全文）</h2>
      <div class="errbtns"><button id="copyErr">エラーを全部コピー</button><button id="clearErr" class="ghost">消す</button></div>
      ${errors.map(e => `<pre>[${esc(e.at)}] ${esc(e.title)}\n${esc(e.detail)}</pre>`).join('')}`;
  }

  // ---------- 操作 ----------
  document.addEventListener('click', async ev => {
    const t = ev.target.closest('button');
    if (!t) return;
    if (t.dataset.id) { toggle(t.dataset.id); return; }
    if (t.dataset.fav) {
      const id = t.dataset.fav;
      const st = byId(id);
      if (!st) return;
      favorites = isFav(st) ? favorites.filter(f => f.k !== skey(st) && !st.urls.some(u => urlKey(u) === f.k))
        : [...favorites, { k: skey(st), name: st.name, sub: st.sub || '', url: st.urls[0] }];
      save(LS.favs, favorites);
      renderLists();
      return;
    }
    if (t.id === 'stopBtn') { stop(); return; }
    if (t.id === 'boostBtn') { boostCycle(); return; }
    if (t.id === 'copyErr') {
      const ok = await copyText(allErrorText());
      t.textContent = ok ? 'コピーしました' : 'コピーできませんでした（長押しで選んでください）';
      setTimeout(() => { t.textContent = 'エラーを全部コピー'; }, 2500);
      return;
    }
    if (t.id === 'copySong') {
      const text = song ? `${song.title || '曲名なし'} / ${song.artist || '歌手名なし'}（${current ? current.name : ''}）` : '';
      const ok = text && await copyText(text);
      t.textContent = ok ? 'コピーしました' : 'コピーできませんでした';
      setTimeout(() => { const b = document.getElementById('copySong'); if (b) b.textContent = '曲名をコピー'; }, 2000);
      return;
    }
    if (t.id === 'clearErr') { errors.length = 0; renderErrors(); return; }
    if (t.id === 'updateBtn') { await updateApp(t); return; }
  });

  // ---------- 更新ボタン ----------
  async function updateApp(btn) {
    btn.disabled = true;
    btn.textContent = '更新中…';
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) {
          await reg.update();
          const w = reg.waiting || reg.installing;
          if (w) w.postMessage('skipWaiting');
        }
      }
      if ('caches' in window) {
        for (const k of await caches.keys()) if (k.startsWith('cityradio-')) await caches.delete(k);
      }
      // お気に入りと確認の記録は残す（確認は開いた後に裏でやり直す）
      location.reload();
    } catch (e) {
      report('更新に失敗しました', describe(e));
      btn.disabled = false;
      btn.textContent = '更新';
    }
  }

  // ---------- 公開されている無料局リスト（radio-browser.info）から局を足す ----------


  // ---------- 名前が完全一致する局を Radio Browser から取る（似た別の局には変えない） ----------
  // ---------- 局集め（アプリが Radio Browser から分類ごとに候補を集める。鍵・登録・料金なし） ----------
  const RB_HOSTS = ['https://de1.api.radio-browser.info', 'https://de2.api.radio-browser.info', 'https://fi1.api.radio-browser.info', 'https://all.api.radio-browser.info'];
  const RB_QUERIES = {
    citypop: [{ tags: ['city pop'] }],
    rock80s: [{ tags: ['80s rock'] }],
    mellowrnb: [{ tags: ['r&b'] }, { tags: ['soul'] }, { name: 'Sade', match: /\bsade\b/i }],
    michaeljackson: [{ name: 'Michael Jackson', match: /michael\s*jackson/i }],
    prince: [{ name: 'Prince', match: /\bprince\b/i }],
    milesdavis: [{ name: 'Miles Davis', match: /miles\s*davis/i }],
    jazz: [{ tags: ['jazz'] }],
    fusion: [{ tags: ['fusion'] }],
    reggae: [{ tags: ['reggae'] }],
    loversrock: [{ tags: ['lovers rock'] }],
    hawaiianreggae: [{ tags: ['hawaii', 'reggae'] }],   // 両方のタグが付いた局
  };
  const PER_CATEGORY = 20;     // 1つの分類で出す局は20局まで
  const CANDIDATES = 60;       // 1つの分類で取る候補（人気順）。鳴る局が20局になったら確認を止める
  const DYN_KEY = key => `cr.dyn.${key}.v3`;
  // Live365 と、長い広告を差し込む配信サービスは使わない
  const BLOCKED = /(^|\.)(live365\.com|streamtheworld\.com|adswizz\.com|ihrhls\.com|tunein\.com|radiotime\.com|zeno\.fm|zenomedia\.com|spreaker\.com)$/i;
  const blocked = u => { try { return BLOCKED.test(new URL(u).hostname) || /live365|adswizz/i.test(u); } catch { return true; } };
  const usableUrls = s => (s.urls || []).filter(u => u.startsWith('https://') && !blocked(u));
  const urlKey = u => { try { const x = new URL(u); return (x.hostname + x.pathname).toLowerCase().replace(/\/+$/, '').replace(/;$/, ''); } catch { return u; } };
  const dynStats = {}; // key -> { fetched, candidates }

  function addDynamic(c, list) {
    const known = new Set(allStations().flatMap(s => s.urls.map(urlKey)));
    const added = [];
    for (const d of list) {
      if (!d.urls.length || d.urls.some(u => known.has(urlKey(u)))) continue; // 同じ配信は1つにまとめる
      d.urls.forEach(u => known.add(urlKey(u)));
      d.cat = c.key;
      c.stations.push(d); added.push(d);
    }
    return added;
  }

  async function rbSearch(q) {
    // https で配信している局・壊れていない局だけ。タグは完全一致（reggae でレゲトンが混じらない）
    const params = new URLSearchParams({ hidebroken: 'true', is_https: 'true', order: 'clickcount', reverse: 'true', limit: '200' });
    if (q.tags) { params.set('tag', q.tags[0]); params.set('tagExact', 'true'); }
    if (q.name) params.set('name', q.name);
    let last;
    for (const h of RB_HOSTS) {
      try {
        const r = await fetchWithTimeout(`${h}/json/stations/search?${params}`, {}, 9000);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return await r.json();
      } catch (e) { last = e; }
    }
    throw last || new Error('radio-browser.info に接続できませんでした');
  }

  async function collect(c) {
    const qs = RB_QUERIES[c.key];
    const raw = [];
    for (const q of qs) {
      const arr = await rbSearch(q);
      for (const it of arr) {
        const tags = String(it.tags || '').toLowerCase().split(',').map(t => t.trim());
        if (q.tags && !q.tags.every(t => tags.includes(t.toLowerCase()))) continue;
        if (q.match && !q.match.test(String(it.name || ''))) continue;
        raw.push(it);
      }
    }
    raw.sort((a, b) => (b.clickcount || 0) - (a.clickcount || 0)); // 人気のある順
    const seen = new Set(), out = [];
    for (const it of raw) {
      const url = [it.url_resolved, it.url].find(u => u && u.startsWith('https://') && !blocked(u));
      const name = String(it.name || '').trim();
      if (!url || !name || seen.has(urlKey(url))) continue;
      seen.add(urlKey(url));
      out.push({ id: `rb-${it.stationuuid || urlKey(url)}`, name, sub: [it.country, (it.tags || '').split(',').slice(0, 2).join('・')].filter(Boolean).join('・') || c.title, urls: [url], dyn: true, pop: it.clickcount || 0 });
      if (out.length >= CANDIDATES) break;
    }
    return out;
  }

  // 前回集めた候補はすぐに出す（確認済みの局がすぐ一覧に並ぶ）
  function loadCachedDynamic() {
    for (const c of categories) if (RB_QUERIES[c.key]) addDynamic(c, load(DYN_KEY(c.key), []));
  }

  async function loadDynamic() {
    const targets = categories.filter(c => RB_QUERIES[c.key]);
    targets.forEach(c => collectingKeys.add(c.key));
    await Promise.all(targets.map(async c => {
      try {
        const list = await collect(c);
        save(DYN_KEY(c.key), list);
        dynStats[c.key] = { fetched: true, candidates: list.length };
        const added = addDynamic(c, list);
        enqueue(added);
      } catch (e) {
        dynStats[c.key] = { fetched: false, candidates: 0 };
        quiet(`「${c.title}」の候補を集められませんでした（前回の候補と内蔵の局で表示します）`, describe(e));
      } finally { collectingKeys.delete(c.key); renderListsSoon(); }
    }));
  }

  // ---------- ジャンル追加（端末に覚える。最初からある分類は消せない） ----------
  const JA_TERMS = {
    'ボサノバ': 'bossa nova', 'ボサノヴァ': 'bossa nova', 'サルサ': 'salsa', 'ブルース': 'blues', 'カントリー': 'country',
    'クラシック': 'classical', '演歌': 'enka', 'ロック': 'rock', 'ポップ': 'pop', 'ポップス': 'pop', 'ヒップホップ': 'hip hop',
    'ハウス': 'house', 'テクノ': 'techno', 'ソウル': 'soul', 'ファンク': 'funk', 'ディスコ': 'disco', 'ゴスペル': 'gospel',
    'ラテン': 'latin', 'アニソン': 'anime', 'ハワイアン': 'hawaiian', 'ラウンジ': 'lounge', 'チルアウト': 'chillout', 'チル': 'chillout',
    'アンビエント': 'ambient', 'ローファイ': 'lofi', 'ケルト': 'celtic', 'シャンソン': 'chanson', 'タンゴ': 'tango',
    'フラメンコ': 'flamenco', 'オールディーズ': 'oldies', 'メタル': 'metal', 'ヘビーメタル': 'heavy metal', 'ヘヴィメタル': 'heavy metal',
    'パンク': 'punk', 'エレクトロ': 'electronic', 'ダンス': 'dance', 'kポップ': 'k-pop', 'jポップ': 'j-pop', '歌謡曲': 'kayokyoku',
    'フォーク': 'folk', 'ブルーグラス': 'bluegrass', 'ジャズ': 'jazz', 'レゲエ': 'reggae', 'スカ': 'ska', 'クリスマス': 'christmas',
    'ピアノ': 'piano', 'ギター': 'guitar', 'サントラ': 'soundtrack', '映画音楽': 'soundtrack', 'イージーリスニング': 'easy listening',
    'ニューエイジ': 'new age', 'ヨットロック': 'yacht rock', 'ネオソウル': 'neo soul', 'スムースジャズ': 'smooth jazz',
    'スムーズジャズ': 'smooth jazz', 'ゴスペル音楽': 'gospel', 'ワールド': 'world music', 'アフロビート': 'afrobeat',
    'レゲトン': 'reggaeton', 'クンビア': 'cumbia', 'サンバ': 'samba', 'ドラムンベース': 'drum and bass', 'トランス': 'trance',
    'ラップ': 'rap', 'グランジ': 'grunge', 'オルタナ': 'alternative', 'オルタナティブ': 'alternative', 'インディー': 'indie',
    'バロック': 'baroque', 'オペラ': 'opera', 'ムード音楽': 'easy listening', 'ラジオドラマ': 'drama', '70年代': '70s', '80年代': '80s', '90年代': '90s',
  };
  const toTerm = t => {
    const k = String(t || '').normalize('NFKC').trim().toLowerCase().replace(/[\s・]/g, '');
    for (const [ja, en] of Object.entries(JA_TERMS)) if (k === ja.normalize('NFKC').toLowerCase()) return en;
    return String(t || '').normalize('NFKC').trim();
  };
  const escRe = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let armedGenre = null, armTimer = null;   // 消す時は2回押す（1回目で確認の表示）
  let customGenres = load(LS.custom, []);   // [{ key, title, term }]
  function registerGenre(g) {
    if (categories.some(c => c.key === g.key)) return categories.find(c => c.key === g.key);
    const c = { key: g.key, title: g.title, stations: [], custom: true };
    categories.push(c);
    RB_QUERIES[g.key] = [{ tags: [g.term.toLowerCase()] }, { name: g.term, match: new RegExp(escRe(g.term), 'i') }]; // タグの完全一致と局名の両方
    return c;
  }
  async function collectInto(c) {
    collectingKeys.add(c.key); renderListsSoon(); startWorkers();
    try {
      const list = await collect(c);
      save(DYN_KEY(c.key), list);
      enqueue(addDynamic(c, list));
    } catch (e) {
      quiet(`「${c.title}」の候補を集められませんでした`, describe(e));
    } finally { collectingKeys.delete(c.key); renderListsSoon(); }
  }
  function addGenre(title, word) {
    title = String(title || '').trim(); word = String(word || '').trim() || title;
    if (!title) return '名前を入れてください';
    const term = toTerm(word);
    const g = { key: `u-${Date.now().toString(36)}`, title, term };
    customGenres.push(g); save(LS.custom, customGenres);
    const c = registerGenre(g);
    renderLists();
    collectInto(c);
    return '';
  }
  function removeGenre(key) {
    customGenres = customGenres.filter(g => g.key !== key); save(LS.custom, customGenres);
    const i = categories.findIndex(c => c.key === key && c.custom);
    if (i >= 0) {
      for (const s of categories[i].stations) { pending.delete(s.id); if (current && current.id === s.id) stop(); }
      categories.splice(i, 1);
    }
    delete RB_QUERIES[key];
    try { localStorage.removeItem(DYN_KEY(key)); } catch { /* 無視 */ }
    renderLists();
  }
  function renderGenreForm(open) {
    const el = $('#genreAdd');
    el.innerHTML = open
      ? `<div class="genreform"><input id="genreTitle" type="text" placeholder="ジャンル名（例：ボサノバ）" autocomplete="off">
         <input id="genreWord" type="text" placeholder="探す言葉（歌手名も可。空なら名前で探す）" autocomplete="off">
         <div class="genrebtns"><button id="genreOk">追加</button><button id="genreCancel" class="ghost">やめる</button></div><div id="genreMsg" class="note"></div></div>`
      : '<button id="genreOpen" class="genreopen">＋ ジャンル追加</button>';
    if (open) $('#genreTitle').focus();
  }
  document.addEventListener('click', ev => {
    const t = ev.target.closest('button');
    if (!t) return;
    if (t.id === 'genreOpen') renderGenreForm(true);
    else if (t.id === 'genreCancel') renderGenreForm(false);
    else if (t.id === 'genreOk') {
      const msg = addGenre($('#genreTitle').value, $('#genreWord').value);
      if (msg) $('#genreMsg').textContent = msg; else renderGenreForm(false);
    } else if (t.dataset.delgenre) {
      const k = t.dataset.delgenre;
      if (armedGenre === k) { armedGenre = null; removeGenre(k); }
      else { armedGenre = k; renderLists(); clearTimeout(armTimer); armTimer = setTimeout(() => { armedGenre = null; renderLists(); }, 4000); }
    }
  });

  // ---------- 起動 ----------
  function start() {
    $('#version').textContent = VERSION;
    $('#appname').textContent = 'by Urushihara';
    renderLists();
    renderErrors();
    renderNowPlaying();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(e => report('オフライン用の準備（Service Worker）に失敗しました', describe(e)));
      let reloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded && document.visibilityState === 'visible' && !current) { reloaded = true; location.reload(); } });
    }
    for (const g of customGenres) registerGenre(g);
    renderGenreForm(false);
    loadCachedDynamic();
    // 前の版の星・音量アップ（局の番号で覚えていた物）を配信アドレスに移す
    try {
      const old = load(LS.favsOld, null);
      if (Array.isArray(old) && old.length && !localStorage.getItem(LS.favs)) {
        favorites = old.map(id => allStations().find(x => x.id === id)).filter(Boolean).map(st => ({ k: skey(st), name: st.name, sub: st.sub || '', url: st.urls[0] }));
        save(LS.favs, favorites);
      }
      for (const [o, n, obj] of [[LS.boostOld, LS.boost, boostPref], [LS.noBoostOld, LS.noBoost, noBoost]]) {
        const m = load(o, null);
        if (m && !localStorage.getItem(n)) { for (const [id, v] of Object.entries(m)) { const st = allStations().find(x => x.id === id); if (st) obj[skey(st)] = v; } save(n, obj); }
      }
    } catch { /* 無視 */ }
    renderLists();
    checkAll();   // 前回の結果ですぐ一覧を出し、裏で確認し直す
    loadDynamic().catch(e => quiet('候補集めでエラー', describe(e))).finally(() => renderListsSoon());
  }
  start();
})();
