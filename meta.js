/* シティラジオ — 流れている曲名・歌手名の取得
 * 各配信サービスが無料で公開している「今の曲」の情報を読む。取れない局は null（＝「曲名なし」）。
 */
(() => {
  'use strict';
  const POLL_MS = 15000;

  const clean = s => (s == null ? '' : String(s)).replace(/\s+/g, ' ').trim();
  function split(streamTitle) {
    const t = clean(streamTitle);
    if (!t) return null;
    const i = t.indexOf(' - ');
    if (i > 0) return { artist: t.slice(0, i).trim(), title: t.slice(i + 3).trim() };
    return { artist: '', title: t };
  }
  const valid = m => m && (clean(m.title) || clean(m.artist)) ? { title: clean(m.title), artist: clean(m.artist) } : null;

  function timeoutFetch(url, ms = 7000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    return fetch(url, { signal: ctl.signal, cache: 'no-store' }).finally(() => clearTimeout(t));
  }
  async function getJSON(url) {
    const r = await timeoutFetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }
  let jsonpSeq = 0;
  function jsonp(url, ms = 7000) {
    return new Promise((resolve, reject) => {
      const name = `__crMeta${Date.now()}_${jsonpSeq++}`;
      const s = document.createElement('script');
      const done = () => { clearTimeout(t); delete window[name]; s.remove(); };
      const t = setTimeout(() => { done(); reject(new Error('応答なし')); }, ms);
      window[name] = data => { done(); resolve(data); };
      s.onerror = () => { done(); reject(new Error('読み込み失敗')); };
      s.src = url + (url.includes('?') ? '&' : '?') + 'callback=' + name;
      s.dataset.meta = '1';
      document.head.appendChild(s);
    });
  }

  // ---- サービスごとの読み方 ----
  function sourcesFor(streamUrl) {
    let u;
    try { u = new URL(streamUrl); } catch { return []; }
    const host = u.hostname, path = u.pathname;
    const list = [];

    // laut.fm
    let m = host.match(/^([a-z0-9_-]+)\.stream\.laut\.fm$/i);
    let laut = m ? m[1] : (host === 'stream.laut.fm' ? path.split('/')[1] : null);
    if (laut) {
      list.push(async () => {
        const j = await getJSON(`https://api.laut.fm/station/${encodeURIComponent(laut)}/current_song`);
        return valid({ title: j.title, artist: j.artist && (j.artist.name || j.artist) });
      });
      return list;
    }
    // zeno.fm（SSEは start() 側で特別扱い。ここでは取れない時のための予備）
    m = host.match(/(^|\.)zeno\.fm$/i);
    if (m) {
      const id = path.split('/').filter(Boolean).pop();
      list.zeno = id;
      return list;
    }
    // SomaFM
    m = host.match(/(^|\.)somafm\.com$/i);
    if (m) {
      const id = (path.split('/').pop() || '').replace(/-\d+-(mp3|aac).*$/i, '').replace(/\d+\.pls$/i, '');
      list.push(async () => {
        const j = await getJSON(`https://somafm.com/songs/${encodeURIComponent(id)}.json`);
        const s = j.songs && j.songs[0];
        return valid(s && { title: s.title, artist: s.artist });
      });
      return list;
    }
    // radio.co
    m = host.match(/streamer\.radio\.co$/i);
    if (m) {
      const id = path.split('/').filter(Boolean)[0];
      list.push(async () => {
        const j = await getJSON(`https://public.radio.co/stations/${encodeURIComponent(id)}/status`);
        return valid(split(j.current_track && j.current_track.title));
      });
      return list;
    }
    // radiojar
    m = host.match(/radiojar\.com$/i);
    if (m) {
      const id = (path.split('/').filter(Boolean)[0] || '').replace(/\.(m3u|pls|mp3)$/i, '');
      list.push(async () => {
        const j = await getJSON(`https://www.radiojar.com/api/stations/${encodeURIComponent(id)}/now_playing/`);
        return valid({ title: j.title, artist: j.artist });
      });
      return list;
    }
    // Nightwave Plaza
    if (/plaza\.one$/i.test(host)) {
      list.push(async () => {
        const j = await getJSON('https://api.plaza.one/status');
        return valid(j.song && { title: j.song.title, artist: j.song.artist });
      });
      return list;
    }
    // AzuraCast（/listen/<局>/...）
    m = path.match(/^\/listen\/([^/]+)\//);
    if (m) {
      const code = m[1];
      list.push(async () => {
        const j = await getJSON(`${u.origin}/api/nowplaying/${encodeURIComponent(code)}`);
        const s = j.now_playing && j.now_playing.song;
        return valid(s && (s.title || s.artist ? { title: s.title, artist: s.artist } : split(s.text)));
      });
    }
    // HLS（ListenRadio・NHKなど）は曲名を出していない
    if (/\.m3u8(\?|$)/i.test(path)) return list;

    const origin = u.origin;
    // Icecast（status-json.xsl）
    list.push(async () => {
      const j = await getJSON(`${origin}/status-json.xsl`);
      let src = j.icestats && j.icestats.source;
      if (!src) return null;
      if (!Array.isArray(src)) src = [src];
      const p = path.replace(/\/+$/, '').toLowerCase();
      const hit = src.find(x => x.listenurl && new URL(x.listenurl, origin).pathname.toLowerCase() === p)
        || src.find(x => x.listenurl && p && x.listenurl.toLowerCase().endsWith(p))
        || (src.length === 1 ? src[0] : null);
      if (!hit) return null;
      if (hit.artist || hit.title) return valid(hit.artist ? { artist: hit.artist, title: hit.title } : split(hit.title));
      return valid(split(hit.yp_currently_playing));
    });
    // SHOUTcast v2（JSONP）
    list.push(async () => {
      const j = await jsonp(`${origin}/stats?sid=1&json=1`);
      return valid(split(j && (j.songtitle || j.currentsong)));
    });
    return list;
  }

  // ---- 見張り ----
  let timer = null, es = null, token = 0;

  function stop() {
    token++;
    clearTimeout(timer); timer = null;
    if (es) { es.close(); es = null; }
  }

  /** onUpdate({title, artist} | null, info) を曲が変わるたびに呼ぶ */
  function start(streamUrl, onUpdate) {
    stop();
    const my = ++token;
    const sources = sourcesFor(streamUrl);
    let lastKey = undefined;
    const emit = (m, info = '') => {
      if (my !== token) return;
      const key = m ? `${m.artist}\u0000${m.title}` : '';
      if (key === lastKey) return;
      lastKey = key;
      onUpdate(m, info);
    };

    if (sources.zeno && 'EventSource' in window) {
      try {
        es = new EventSource(`https://api.zeno.fm/mounts/metadata/subscribe/${encodeURIComponent(sources.zeno)}`);
        es.onmessage = ev => {
          try { const d = JSON.parse(ev.data); if (d.streamTitle !== undefined) emit(valid(split(d.streamTitle))); } catch { /* 無視 */ }
        };
        es.onerror = () => { /* 自動で再接続される。取れなければ曲名なしのまま */ };
      } catch { /* 未対応 */ }
      emit(null, '曲名を待っています');
      return;
    }
    if (!sources.length) { emit(null, 'この局は曲名を出していません'); return; }

    let working = null;
    const poll = async () => {
      if (my !== token) return;
      let result = null, errs = [];
      const order = working ? [working] : sources;
      for (const fn of order) {
        try {
          result = await fn();
          if (result) { working = fn; break; }
        } catch (e) { errs.push(e && e.message); }
      }
      if (my !== token) return;
      if (!result && working) working = null;
      emit(result, result ? '' : 'この局は曲名を出していません');
      timer = setTimeout(poll, POLL_MS);
    };
    poll();
  }

  window.CRMeta = { start, stop, split };
})();
