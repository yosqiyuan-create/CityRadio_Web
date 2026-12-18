/* シティラジオ by Urushihara — Web版 */
(() => {
  'use strict';

  const VERSION = 'v1.0.7';
  const APP_TITLE = 'シティラジオ by Urushihara';
  const START_TIMEOUT_MS = 15000;   // これ以内に音が出なければ次の配信先へ
  const STALL_LIMIT_MS = 25000;     // 再生中にこれ以上止まったら再接続
  const CHECK_PARALLEL = 6;
  const PROBE_AUDIO_MS = 9000;
  const LS = { favs: 'cr.favs.v1', area: 'cr.nhkArea.v1', checks: 'cr.checks.v3', open: 'cr.openPrefs.v1' };

  // ---------- 保存 ----------
  const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { report('保存できませんでした', describe(e)); } };

  let favorites = load(LS.favs, []);
  let nhkArea = load(LS.area, 'tokyo');
  let checks = load(LS.checks, {});          // id -> { ok, url, reason, at }
  let openPrefs = new Set(load(LS.open, ['沖縄県']));
  let checking = { done: 0, total: 0, running: false };
  let search = '';

  // ---------- 局 ----------
  const categories = window.CR_CATEGORIES || [];
  const areas = window.CR_NHK_AREAS || [];
  const OFFICIAL = window.CR_OFFICIAL;
  const communityLinks = window.CR_COMMUNITY_LINKS || [];
  // NHKとコミュニティFMは直接鳴らさない。公式の聴取ページを開くボタンだけ出す
  const nhkLinks = () => {
    const a = areas.find(x => x.key === nhkArea) || areas[0];
    return [['r1', 'NHKラジオ第1'], ['r2', 'NHKラジオ第2'], ['fm', 'NHK-FM']]
      .map(([ch, name]) => ({ name, sub: `らじる★らじる・${a.title}`, href: OFFICIAL.nhk(ch, a.key) }));
  };
  const linkOf = l => ({ name: l.name, sub: OFFICIAL.names[l.service], pref: l.pref, href: OFFICIAL[l.service](l.id) });
  const isLinkCat = key => key === 'nhk' || key === 'community';
  const stationsOf = key => isLinkCat(key) ? [] : (categories.find(c => c.key === key)?.stations || []);
  const allStations = () => categories.flatMap(c => stationsOf(c.key));
  const byId = id => allStations().find(s => s.id === id);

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

  const hiddenText = () => {
    const list = allStations().filter(s => checks[s.id] && !checks[s.id].ok);
    if (!list.length) return '';
    return '【鳴らせなかったため一覧に並べていない局】\n' + list.map(s => `・${s.name}（${s.sub}）\n${checks[s.id].reason}`).join('\n');
  };
  const allErrorText = () => [
    `${APP_TITLE} ${VERSION} エラー全文`,
    `端末: ${navigator.userAgent}`,
    `表示: ${isStandalone() ? 'ホーム画面のアプリ' : 'ブラウザ'}`,
    `時刻: ${stamp()}`,
    '',
    ...errors.map(e => `[${e.at}] ${e.title}\n${e.detail}\n`),
    hiddenText(),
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

  function stop() {
    gen++;
    stopMeta();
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
    reconnects = 0;
    play(s);
  }

  function play(station) {
    const my = ++gen;
    userStopped = false;
    clearInterval(resumeTimer); resumeTimer = null;
    stopMeta();
    current = station;
    lastStation = station;
    setState('connecting', '接続中…');
    // iPhoneは押した瞬間にplay()を呼ばないと音を出させてくれないため、最初の候補はここで同期的に開始する
    const preferred = checks[station.id]?.ok && checks[station.id].url ? [checks[station.id].url] : [];
    const urls = [...new Set([...preferred, ...station.urls])];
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
        const found = (await radioBrowser(station.lookup)).filter(u => !urls.includes(u));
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
      return;
    }
    stopAudio();
    current = null;
    userStopped = true;
    // 鳴らせなかった局は一覧から外す（次に開いた時にもう一度確認します）
    checks[station.id] = { ok: false, reason: failures.join('\n'), at: Date.now() };
    save(LS.checks, checks);
    setState('idle');
    report(`「${station.name}」を再生できませんでした${station.rbExact ? '（別の局には変えていません）' : ''}`,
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

  // ---------- 局の確認（鳴らせない局は並べない） ----------
  function fetchWithTimeout(url, opts, ms) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    return fetch(url, { ...opts, signal: ctl.signal, cache: 'no-store' }).finally(() => clearTimeout(t));
  }

  // 音声を実際に読み込めるかを、音を消した別のプレーヤーで確かめる（何も再生していない時だけ）
  const probeAudio = new Audio();
  probeAudio.muted = true;
  probeAudio.setAttribute('playsinline', '');
  probeAudio.preload = 'auto';
  let probeLock = Promise.resolve();
  const waitIdle = async () => { while (current) await new Promise(r => setTimeout(r, 1500)); };

  // 鳴るかどうかは fetch では決めない。音を消した audio 要素で実際に再生し、再生位置が進んだら「鳴る」
  let needGesture = false;
  function audioProbe(url) {
    const run = async () => {
      await waitIdle();
      return new Promise(resolve => {
        let done = false, start = null;
        const finish = v => {
          if (done) return; done = true;
          clearTimeout(t); clearInterval(watch);
          probeAudio.removeEventListener('timeupdate', tick);
          probeAudio.removeEventListener('error', errH);
          try { probeAudio.pause(); probeAudio.removeAttribute('src'); probeAudio.load(); } catch { /* 無視 */ }
          resolve(v);
        };
        const tick = () => {
          const ct = probeAudio.currentTime;
          if (start === null) { start = ct; return; }
          if (ct - start >= 0.5 || (ct > 0.5 && !probeAudio.paused)) finish({ ok: true });
        };
        const errH = () => finish({ ok: false, reason: 'audio要素で再生できませんでした。' + describe(probeAudio.error).replace(/\n/g, ' ') });
        const t = setTimeout(() => finish({ ok: false, reason: `${PROBE_AUDIO_MS / 1000}秒以内に音が出ませんでした（audio要素で再生して確認）` }), PROBE_AUDIO_MS);
        const watch = setInterval(() => { if (current) finish({ ok: null }); }, 500); // 再生を始めたら確認は後回し
        probeAudio.addEventListener('timeupdate', tick);
        probeAudio.addEventListener('error', errH);
        probeAudio.src = url;
        const p = probeAudio.play();
        if (p && p.catch) p.catch(e => {
          if (!e) return;
          if (e.name === 'NotAllowedError') { needGesture = true; finish({ ok: null }); }
          else if (e.name !== 'AbortError') finish({ ok: false, reason: `audio要素で再生できませんでした（${e.name}）。${e.message || ''}` });
        });
      });
    };
    const next = probeLock.then(run, run);
    probeLock = next.catch(() => {});
    return next;
  }

  async function probe(url) {
    if (!url.startsWith('https://')) return { ok: false, reason: 'httpsではないため、iPhoneのWeb版では鳴らせません' };
    return audioProbe(url);
  }

  async function checkStation(s) {
    if (s.rbExact && !s.urls.length) return { ok: false, reason: s.exactError || 'Radio Browser で配信先が見つかっていません', at: Date.now() };
    const reasons = [];
    for (const u of s.urls) {
      const r = await probe(u);
      if (r.ok === null) return null; // 再生中のため確認を後回し
      if (r.ok) return { ok: true, url: u, at: Date.now() };
      reasons.push(`${u}\n   → ${r.reason}`);
    }
    return { ok: false, reason: reasons.join('\n'), at: Date.now() };
  }

  const pendingRecheck = new Set();
  async function checkAll() {
    if (checking.running) return;
    if (!navigator.onLine) { report('オフラインのため局の確認をしませんでした', '前回の確認結果で一覧を表示しています。'); return; }
    const list = allStations();
    checking = { done: 0, total: list.length, running: true };
    renderProgress();
    let i = 0;
    const worker = async () => {
      while (i < list.length) {
        const s = list[i++];
        try { const r = await checkStation(s); if (r) checks[s.id] = r; else if (!needGesture) pendingRecheck.add(s.id); } catch (e) { checks[s.id] = { ok: false, reason: describe(e), at: Date.now() }; }
        checking.done++;
        renderProgress();
        renderListsSoon();
      }
    };
    await Promise.all(Array.from({ length: CHECK_PARALLEL }, worker));
    checking.running = false;
    save(LS.checks, checks);
    if (pendingRecheck.size) {
      // 再生中で確かめられなかった局は、止めた後にもう一度確かめる
      const ids = [...pendingRecheck]; pendingRecheck.clear();
      waitIdle().then(async () => {
        for (const id of ids) { const st = byId(id); if (!st) continue; const r = await checkStation(st); if (r) checks[id] = r; }
        save(LS.checks, checks); renderLists(); renderErrors();
      });
    }
    renderProgress();
    renderLists();
    renderErrors();
  }

  // iPhoneが自動再生を止めた時は、画面に一度触れた時に確認をやり直す
  document.addEventListener('pointerdown', () => {
    if (!needGesture || checking.running) return;
    needGesture = false;
    probeAudio.play().catch(() => {}); // 触れた操作の中で一度許可を得る
    checkAll();
  }, true);

  const visible = s => checks[s.id]?.ok === true || (current && current.id === s.id);

  // ---------- 画面 ----------
  const $ = sel => document.querySelector(sel);
  const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function rowHTML(s) {
    const active = current && current.id === s.id;
    const fav = favorites.includes(s.id);
    const icon = !active ? '▶' : (state === 'connecting' ? '…' : '■');
    return `<li class="row${active ? ' active' : ''}">
      <button class="play" data-id="${esc(s.id)}" aria-label="${esc(s.name)}を${active ? '止める' : '再生'}">
        <span class="icon">${icon}</span>
        <span class="text"><span class="name">${esc(s.name)}</span><span class="sub">${esc(s.sub)}${s.pref ? '・' + esc(s.pref) : ''}</span></span>
      </button>
      <button class="fav${fav ? ' on' : ''}" data-fav="${esc(s.id)}" aria-label="${fav ? 'お気に入りから外す' : 'お気に入りに入れる'}">${fav ? '★' : '☆'}</button>
    </li>`;
  }

  // 公式ページへ飛ぶボタン（直接再生の局とは色と印で見分けられる）
  function linkHTML(l) {
    return `<li class="row linkrow"><a class="golink" href="${esc(l.href)}" target="_blank" rel="noopener">
      <span class="icon">↗</span>
      <span class="text"><span class="name">${esc(l.name)}</span><span class="sub">公式ページで聴く・${esc(l.sub)}${l.pref ? '・' + esc(l.pref) : ''}</span></span>
      <span class="badge">公式ページ</span></a></li>`;
  }
  const LINK_NOTE = '<p class="note linknote">↗ この分類は、シティラジオの中では鳴らしません。押すと公式の聴取ページが開きます。</p>';

  let listTimer = null;
  const renderListsSoon = () => { if (!listTimer) listTimer = setTimeout(() => { listTimer = null; renderLists(); }, 250); };

  function renderLists() {
    // お気に入り
    const favStations = favorites.map(byId).filter(Boolean);
    $('#favorites').innerHTML = favStations.length
      ? `<h2>★ お気に入り</h2><ul>${favStations.map(rowHTML).join('')}</ul>` : '';

    const html = [];
    for (const c of categories) {
      const list = stationsOf(c.key).filter(visible);
      if (c.key === 'nhk') {
        const opts = areas.map(a => `<option value="${a.key}"${a.key === nhkArea ? ' selected' : ''}>${esc(a.title)}</option>`).join('');
        html.push(`<section class="linksec"><h2>NHK <span class="tag">公式ページ</span></h2>${LINK_NOTE}<label class="area">地域 <select id="nhkArea">${opts}</select></label>`
          + `<ul>${nhkLinks().map(linkHTML).join('')}</ul></section>`);
        continue;
      }
      if (c.key === 'community') {
        const q = search.trim();
        const all = communityLinks.map(linkOf);
        let body;
        if (q) {
          const hits = all.filter(l => l.name.includes(q) || (l.pref || '').includes(q) || l.sub.includes(q));
          body = hits.length ? `<ul>${hits.map(linkHTML).join('')}</ul>` : '<p class="note">見つかりませんでした</p>';
        } else {
          const groups = new Map();
          for (const l of all) { const p = l.pref || 'その他'; if (!groups.has(p)) groups.set(p, []); groups.get(p).push(l); }
          body = [...groups.entries()].map(([p, ls]) =>
            `<details data-pref="${esc(p)}"${openPrefs.has(p) ? ' open' : ''}><summary>${esc(p)}（${ls.length}）</summary><ul>${ls.map(linkHTML).join('')}</ul></details>`).join('');
        }
        html.push(`<section class="linksec"><h2>コミュニティFM <span class="tag">公式ページ</span></h2>${LINK_NOTE}
          <input id="search" type="search" placeholder="局名・都道府県で探す" value="${esc(search)}" autocomplete="off">
          <div id="communityBody">${body}</div></section>`);
        continue;
      }
      html.push(`<section><h2>${esc(c.title)}</h2>${list.length ? `<ul>${list.map(rowHTML).join('')}</ul>` : `<p class="note">${checking.running ? '確認中…' : '今は鳴らせる局がありません'}</p>`}</section>`);
    }
    const focused = document.activeElement && document.activeElement.id === 'search';
    const pos = focused ? document.activeElement.selectionStart : 0;
    $('#lists').innerHTML = html.join('');
    if (focused) { const el = $('#search'); el.focus(); try { el.setSelectionRange(pos, pos); } catch { /* 無視 */ } }
  }

  function renderNowPlaying() {
    const el = $('#now');
    document.body.classList.toggle('playing', !!current);
    if (!current) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    const label = state === 'playing' ? (statusText || '再生中') : (statusText || '接続中…');
    const songLine = state !== 'playing' ? ''
      : (song ? `<div class="song"><div class="songtext" id="songText"><span class="songtitle">♪ ${esc(song.title || '（曲名なし）')}</span><span class="songartist">${esc(song.artist || '（歌手名なし）')}</span></div>
          <button id="copySong" class="copysong">曲名をコピー</button></div>`
        : `<div class="song"><div class="songtext"><span class="songtitle none">曲名なし</span>${songInfo ? `<span class="songartist">${esc(songInfo)}</span>` : ''}</div></div>`);
    el.innerHTML = `<div class="nowtop"><div class="nowtext"><div class="nowname">${esc(current.name)}</div><div class="nowstate ${state}">${esc(label)}</div></div>
      <button id="stopBtn" aria-label="停止">■ 停止</button></div>${songLine}`;
  }

  function renderProgress() {
    const el = $('#progress');
    if (checking.running) {
      el.hidden = false;
      el.textContent = `鳴らせる局を確認中… ${checking.done}/${checking.total}`;
    } else el.hidden = true;
  }

  function renderErrors() {
    const el = $('#errors');
    const hidden = hiddenText();
    if (!errors.length && !hidden) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.innerHTML = `<h2>エラー・聞けない局（全文）</h2>
      <div class="errbtns"><button id="copyErr">エラーを全部コピー</button><button id="clearErr" class="ghost">消す</button></div>
      ${errors.map(e => `<pre>[${esc(e.at)}] ${esc(e.title)}\n${esc(e.detail)}</pre>`).join('')}
      ${hidden ? `<details><summary>並べていない局と理由</summary><pre>${esc(hidden)}</pre></details>` : ''}`;
  }

  // ---------- 操作 ----------
  document.addEventListener('click', async ev => {
    const t = ev.target.closest('button');
    if (!t) return;
    if (t.dataset.id) { toggle(t.dataset.id); return; }
    if (t.dataset.fav) {
      const id = t.dataset.fav;
      favorites = favorites.includes(id) ? favorites.filter(x => x !== id) : [...favorites, id];
      save(LS.favs, favorites);
      renderLists();
      return;
    }
    if (t.id === 'stopBtn') { stop(); return; }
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
  document.addEventListener('change', ev => {
    if (ev.target.id === 'nhkArea') {
      nhkArea = ev.target.value; save(LS.area, nhkArea);
      renderLists();
    }
  });
  document.addEventListener('input', ev => {
    if (ev.target.id === 'search') { search = ev.target.value; renderLists(); }
  });
  document.addEventListener('toggle', ev => {
    const d = ev.target;
    if (d.tagName === 'DETAILS' && d.dataset.pref) {
      if (d.open) openPrefs.add(d.dataset.pref); else openPrefs.delete(d.dataset.pref);
      save(LS.open, [...openPrefs]);
    }
  }, true);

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
      localStorage.removeItem(LS.checks); // 局の確認もやり直す（お気に入りは残す）
      location.reload();
    } catch (e) {
      report('更新に失敗しました', describe(e));
      btn.disabled = false;
      btn.textContent = '更新';
    }
  }

  // ---------- 公開されている無料局リスト（radio-browser.info）から局を足す ----------
  async function loadDynamic() {
    for (const c of categories) {
      const queries = [
        ...(c.rbTags || []).map(t => ({ path: `bytagexact/${encodeURIComponent(t)}` })),
        ...(c.rbNames || []).map(n => ({ path: `byname/${encodeURIComponent(n.q)}`, match: n.match && new RegExp(n.match, 'i'), exclude: n.exclude && new RegExp(n.exclude, 'i'), label: n.label })),
      ];
      if (!queries.length) continue;
      const cacheKey = `cr.dyn.${c.key}.v2`;
      let found = null;
      try {
        found = await Promise.race([
          (async () => {
            const hosts = ['https://de1.api.radio-browser.info', 'https://de2.api.radio-browser.info', 'https://fi1.api.radio-browser.info', 'https://all.api.radio-browser.info'];
            for (const h of hosts) {
              try {
                const out = [];
                for (const q of queries) {
                  const r = await fetchWithTimeout(`${h}/json/stations/${q.path}?hidebroken=true&order=clickcount&reverse=true&limit=40`, {}, 8000);
                  if (!r.ok) throw new Error(`HTTP ${r.status}`);
                  const arr = await r.json();
                  out.push(...arr.filter(it => (!q.match || q.match.test(it.name || '')) && (!q.exclude || !q.exclude.test(it.name || ''))).map(it => ({ ...it, _label: q.label })));
                }
                return out;
              } catch { /* 次のサーバーへ */ }
            }
            throw new Error('radio-browser.info に接続できませんでした');
          })(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('10秒以内に応答がありませんでした')), 10000)),
        ]);
      } catch (e) {
        found = load(cacheKey, []);
        if (!found.length) report(`「${c.title}」の局一覧を追加で読み込めませんでした（内蔵の局だけ表示します）`, describe(e));
      }
      const known = new Set(c.stations.flatMap(s => s.urls));
      const knownNames = new Set(c.stations.map(s => s.name.toLowerCase()));
      const added = [];
      for (const it of found || []) {
        const url = it.url_resolved && it.url_resolved.startsWith('https://') ? it.url_resolved : (it.url && it.url.startsWith('https://') ? it.url : null);
        const name = String(it.name || '').trim();
        if (!url || !name || known.has(url) || knownNames.has(name.toLowerCase())) continue;
        known.add(url); knownNames.add(name.toLowerCase());
        added.push({ id: `rb-${it.stationuuid || url}`, name, sub: `${it._label || c.title}（${it.country || '海外'}）`, urls: [url] });
        if (added.length >= 20) break;
      }
      if (found && found.length) save(cacheKey, found.slice(0, 80));
      c.stations.push(...added);
    }
  }

  // ---------- 名前が完全一致する局を Radio Browser から取る（似た別の局には変えない） ----------
  const RB_HOSTS = ['https://de1.api.radio-browser.info', 'https://de2.api.radio-browser.info', 'https://fi1.api.radio-browser.info', 'https://all.api.radio-browser.info'];
  async function resolveExact() {
    const targets = categories.flatMap(c => c.stations).filter(s => s.rbExact);
    await Promise.all(targets.map(async s => {
      const tried = [];
      let list = null;
      for (const h of RB_HOSTS) {
        const url = `${h}/json/stations/search?name=${encodeURIComponent(s.rbExact)}&nameExact=true&limit=50`;
        try {
          const r = await fetchWithTimeout(url, {}, 9000);
          if (!r.ok) throw new Error(`HTTP ${r.status} ${r.statusText}`);
          list = await r.json();
          tried.push(`${url}\n   → 成功（${list.length}件）`);
          break;
        } catch (e) {
          tried.push(`${url}\n   → ${e.name === 'AbortError' ? '9秒以内に応答がありませんでした' : describe(e).replace(/\n/g, ' ')}`);
        }
      }
      if (!list) {
        s.urls = [];
        s.exactError = `Radio Browser に接続できず、「${s.rbExact}」を探せませんでした。\n` + tried.join('\n');
        report(`「${s.rbExact}」を読み込めませんでした（別の局には変えていません）`, s.exactError);
        return;
      }
      const exact = list.filter(it => String(it.name || '').trim() === s.rbExact);
      const https = [], http = [];
      for (const it of exact) {
        for (const k of ['url_resolved', 'url']) {
          const u = String(it[k] || '').trim();
          if (!u) continue;
          if (u.startsWith('https://')) { if (!https.includes(u)) https.push(u); }
          else if (!http.includes(u)) http.push(u);
        }
      }
      s.urls = https;
      s.rbFound = exact.map(it => `${it.name}（${it.stationuuid}） 配信: ${it.url_resolved || it.url}${it.lastcheckok === 0 ? ' ※Radio Browserの最終確認では不通' : ''}`);
      if (!exact.length) {
        s.exactError = `Radio Browser に名前が完全一致する局「${s.rbExact}」がありませんでした。\n検索結果: ${list.length ? list.map(it => it.name).join(' / ') : '0件'}\n` + tried.join('\n');
        report(`「${s.rbExact}」が見つかりませんでした（別の局には変えていません）`, s.exactError);
      } else if (!https.length) {
        s.exactError = `Radio Browser に「${s.rbExact}」はありましたが、httpsの配信がありません。httpの配信はiPhoneのWeb版では鳴らせないため使いません。\n見つかった配信:\n` + http.map(u => '・' + u).join('\n');
        report(`「${s.rbExact}」は https の配信がないため入れていません（別の局には変えていません）`, s.exactError);
      }
    }));
  }

  // ---------- 起動 ----------
  function start() {
    $('#version').textContent = VERSION;
    $('#appname').textContent = 'by Urushihara';
    if (!areas.some(a => a.key === nhkArea)) nhkArea = 'tokyo';
    renderLists();
    renderErrors();
    renderNowPlaying();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(e => report('オフライン用の準備（Service Worker）に失敗しました', describe(e)));
      let reloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded && document.visibilityState === 'visible' && !current) { reloaded = true; location.reload(); } });
    }
    Promise.all([
      loadDynamic().catch(e => report('局一覧の追加読み込みでエラー', describe(e))),
      resolveExact().catch(e => report('名前が完全一致する局の読み込みでエラー', describe(e))),
    ]).finally(() => { renderLists(); checkAll(); });
  }
  start();
})();
