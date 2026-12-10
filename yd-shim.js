/* =====================================================================
 * yd-shim.js — ゆーどーる Web 版の土台
 *
 * Windows 版（Electron）の preload.js が公開していた window.api を、
 * ブラウザの機能で置き換える。app.js 本体はほぼ無改造で動く。
 *
 *   設定            … localStorage（バックアップ付き）
 *   モデル/ポーズ/窓枠 … IndexedDB の「仮想フォルダ」（Windows 版の userData と同じ意味）
 *   ウィンドウ      … 画面に合わせてステージ全体を拡大縮小（Electron のページズーム相当）
 *   入力座標        … 拡大縮小を打ち消して app.js には「内部座標」を見せる
 *   端末向けの追加  … 全画面 / 画面つけっぱなし / メニューボタン / 共有で受け取り
 *
 * このファイルは app.js より前に読み込まれる（classic script）。
 * ?debug を付けて開くと [yd] のログがコンソールに出る。
 * ===================================================================== */
(() => {
  'use strict';
  if (window.api) return;   // Electron 上ではそのまま（二重定義しない）

  const Q = new URLSearchParams(location.search);
  const DEBUG = Q.has('debug');
  const dlog = (...a) => { if (DEBUG) console.log('[yd]', ...a); };
  const BOOTH_URL = 'https://midukidou01.booth.pm/';   // main.js の BOOTH_URL と同じ（固定）
  const REF_WORK_H = 1040;       // 仮想「作業領域」の高さ（内部px）。FHD 相当 → app.js の uiScale は常に 1
  const MAX_PIXELS = 6e6;        // 描画バッファの総画素数の上限（4K でも重くなりすぎないように）

  /* ------------------------------------------------------------------
   * 1. 上書き前のブラウザ実体を退避
   * ------------------------------------------------------------------ */
  const REAL = {
    gbr: Element.prototype.getBoundingClientRect,
    efp: Document.prototype.elementFromPoint,
    cx: Object.getOwnPropertyDescriptor(MouseEvent.prototype, 'clientX').get,
    cy: Object.getOwnPropertyDescriptor(MouseEvent.prototype, 'clientY').get,
    iw: Object.getOwnPropertyDescriptor(window, 'innerWidth'),
    ih: Object.getOwnPropertyDescriptor(window, 'innerHeight'),
  };
  const realW = () => (REAL.iw && REAL.iw.get ? REAL.iw.get.call(window) : document.documentElement.clientWidth);
  const realH = () => (REAL.ih && REAL.ih.get ? REAL.ih.get.call(window) : document.documentElement.clientHeight);
  const realDpr = () => window.devicePixelRatio || 1;

  /* ------------------------------------------------------------------
   * 2. ステージ（= Windows 版の「窓」）
   *    app.js は窓サイズ (w,h) を内部座標で決めて api.setSize で通知してくる。
   *    ここではそれを画面にフィットさせ、中央に置く（余白は黒）。
   * ------------------------------------------------------------------ */
  const stage = { w: 1140, h: 480, k: 1, ox: 0, oy: 0 };

  // 下端の予約帯（実px）。ホスティング側が重ねる「Powered by Netlify」等の表示を避けるための空白。
  // 変更したい時はここの数値、または URL に ?pad=48 を付けて確認できる。
  const BOTTOM_PAD = Math.max(0, Number(Q.get('pad')) || 72);

  const css = document.createElement('style');
  css.id = 'yd-web-css';
  css.textContent = `
    html { height: 100%; background: #0c0a0b !important; overflow: hidden !important;
      overscroll-behavior: none; -webkit-tap-highlight-color: transparent; -webkit-touch-callout: none; }
    body { position: absolute !important; left: 0; top: 0; margin: 0 !important;
      width: var(--yd-w, 1140px) !important; height: var(--yd-h, 480px) !important;
      transform-origin: 0 0; transform: var(--yd-tf, none); touch-action: none;
      overflow: hidden !important; background: transparent !important; }
    /* 動画の下端（YouTube 純正の操作帯）は透明膜から外し、直接タップできるようにする */
    #shield { clip-path: inset(0 0 26px 0); }
    /* 小さい画面では縮小されて文字が読めなくなるので、メニュー等は縮小を打ち消して大きめに出す */
    #menu div { font-size: calc(13px * var(--yd-ui, 1)) !important; padding: calc(6px * var(--yd-ui, 1)) calc(18px * var(--yd-ui, 1)) !important; }
    #menu, #menu .sub { touch-action: pan-y; }
    @media (pointer: coarse) { #menu div { padding-top: calc(10px * var(--yd-ui, 1)) !important; padding-bottom: calc(10px * var(--yd-ui, 1)) !important; } }
    #urlbox input { font-size: max(16px, calc(14px * var(--yd-ui, 1))) !important; }   /* 16px 未満だと iOS が入力欄にさわった時に画面を拡大する */
    /* ドック（メニュー/全画面ボタン）: 画面の隅に薄く常駐し、触ると濃くなる */
    #yd-dock { position: fixed; z-index: 2147483000; top: calc(env(safe-area-inset-top, 0px) + 8px);
      right: calc(env(safe-area-inset-right, 0px) + 8px); display: flex; gap: 8px; opacity: .26;
      transition: opacity .25s; touch-action: manipulation; user-select: none; -webkit-user-select: none; }
    #yd-dock.on, #yd-dock:hover { opacity: .92; }
    #yd-dock button { width: 44px; height: 44px; border-radius: 50%; border: 1px solid #c9a46a;
      background: rgba(22,18,16,.88); color: #f0e6d8; font: 20px/1 "Yu Gothic UI", sans-serif; padding: 0;
      cursor: pointer; box-shadow: 0 2px 8px rgba(0,0,0,.5); }
    #yd-dock button:active { background: #5a4030; }
    #yd-dock .dot { align-self: center; width: 8px; height: 8px; border-radius: 50%; background: #6b6259; }
    #yd-dock .dot.lock { background: #7bd88f; }
    body.yd-nodock #yd-dock { display: none; }
  `;
  document.head.appendChild(css);

  function layoutStage() {
    const vw = realW(), vh = Math.max(40, realH() - BOTTOM_PAD);   // 下端の予約帯ぶんを除いた領域に収める
    const k = Math.max(0.05, Math.min(vw / stage.w, vh / stage.h));
    stage.k = k;
    stage.ox = Math.round(((vw - stage.w * k) / 2) * 100) / 100;
    stage.oy = Math.round(((vh - stage.h * k) / 2) * 100) / 100;
    const s = document.documentElement.style;
    s.setProperty('--yd-w', stage.w + 'px');
    s.setProperty('--yd-h', stage.h + 'px');
    s.setProperty('--yd-tf', `translate(${stage.ox}px, ${stage.oy}px) scale(${k})`);
    s.setProperty('--yd-ui', String(Math.max(1, 0.95 / k)));
    applyPixelRatio();
  }
  // ホスティング側が body に差し込む表示（Netlify の「Powered by」など）を html 直下へ逃がす。
  // body は拡大縮小（transform）されているため、position:fixed の要素もその中で拡大され、
  // ステージの右下＝ドールの上に載ってしまう。html 直下に置けば画面の実際の右下に原寸で出る。
  const OWN_IDS = new Set(['crest', 'frame', 'curtain', 'doll', 'ctlbar', 'menu', 'clipchip', 'urlbox', 'pomotimer', 'loading', 'toast']);
  function evictForeign() {
    const b = document.body; if (!b) return;
    for (const el of Array.from(b.children)) {
      if (/^(SCRIPT|STYLE|LINK|NOSCRIPT)$/.test(el.tagName) || OWN_IDS.has(el.id)) continue;
      document.documentElement.appendChild(el);
      dlog('moved foreign element out of body:', el.tagName, el.id || el.className);
    }
  }
  function watchForeign() {
    evictForeign();
    new MutationObserver(evictForeign).observe(document.body, { childList: true });
  }
  if (document.body) watchForeign(); else document.addEventListener('DOMContentLoaded', watchForeign);
  function pixelRatioNow() {
    const want = stage.k * realDpr();
    const cap = Math.sqrt(MAX_PIXELS / Math.max(1, stage.w * stage.h));
    return Math.max(0.5, Math.min(want, cap));
  }
  window.__ydPixelRatio = () => pixelRatioNow();
  function applyPixelRatio() {
    const r = window.__ydRenderers;
    if (!r) return;
    for (const ren of r) { try { ren.setPixelRatio(0); } catch { /* 無視 */ } }
  }
  let resizeTimer = null;
  const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(layoutStage, 60); };
  addEventListener('resize', onResize);
  addEventListener('orientationchange', onResize);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', onResize);
  layoutStage();

  /* ------------------------------------------------------------------
   * iOS 用メニュー
   *    app.js のメニュー（#menu）は「マウスのホバーで横に開く」作りで、画面が小さい iPhone では
   *    2段目・3段目が切れたり、タップで開かなかったりする。そこで iOS だけ、#menu は見えなくして
   *    中身（項目）を読み取り、画面の実寸で出す「奥へ進む式」のメニューに差し替える。
   *    項目を押した時は、元の項目に click() を渡すだけ（app.js の処理はそのまま動く）。
   *    ・#menu には一切書き込まない（読むだけ）。書き込むと自分の監視が反応し続けて固まるため。
   *    ・URL に ?menu=ios を付けると iOS 以外でも使える。?menu=old で iOS でも従来のメニューにする。
   * ------------------------------------------------------------------ */
  (function initTouchMenu() {
    const ua = navigator.userAgent || '';
    const IOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const mode = Q.get('menu');
    if (!(mode === 'ios' || (mode !== 'old' && IOS))) return;

    function start() {
      const src = document.getElementById('menu');
      if (!src) return;
      const htmlEl = document.documentElement;

      const st = document.createElement('style');
      st.id = 'yd-ios-menu-css';
      st.textContent = `
        html.yd-iosmenu-on #menu { visibility: hidden !important; pointer-events: none !important; }
        #yd-ios-menu { position: fixed; left: 0; top: 0; right: 0; bottom: 0; z-index: 2147483200;
          background: rgba(0,0,0,.45); -webkit-tap-highlight-color: transparent; touch-action: manipulation;
          font-family: "Yu Gothic UI", -apple-system, "Hiragino Sans", sans-serif; }
        #yd-ios-menu[hidden] { display: none; }
        #yd-ios-menu .panel { position: absolute; display: flex; flex-direction: column; overflow: hidden;
          top: calc(env(safe-area-inset-top, 0px) + 8px); bottom: calc(env(safe-area-inset-bottom, 0px) + 8px);
          right: calc(env(safe-area-inset-right, 0px) + 8px);
          width: min(380px, calc(100% - 16px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
          background: rgba(30,24,22,.97); border: 1px solid #c9a46a; border-radius: 12px;
          box-shadow: 0 6px 24px rgba(0,0,0,.55); color: #f0e6d8; }
        #yd-ios-menu .hd { flex: none; display: flex; align-items: center; gap: 4px; padding: 4px;
          border-bottom: 1px solid rgba(201,164,106,.5); }
        #yd-ios-menu .ttl { flex: 1; min-width: 0; text-align: center; font-size: 16px; font-weight: 600;
          overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        #yd-ios-menu button { -webkit-appearance: none; appearance: none; background: none; border: 0; margin: 0;
          color: inherit; font: inherit; cursor: pointer; }
        #yd-ios-menu .hd button { min-width: 48px; height: 44px; font-size: 17px; border-radius: 8px; }
        #yd-ios-menu .hd button[hidden] { display: block; visibility: hidden; }
        #yd-ios-menu .list { flex: 1; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch;
          overscroll-behavior: contain; touch-action: pan-y; }
        #yd-ios-menu .row { display: flex; align-items: stretch; border-bottom: 1px solid rgba(201,164,106,.16); }
        #yd-ios-menu .row .main { flex: 1; min-width: 0; min-height: 48px; padding: 8px 16px; font-size: 17px;
          text-align: left; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
        #yd-ios-menu .row .arr { flex: none; color: #c9a46a; font-size: 20px; }
        #yd-ios-menu .row .act { flex: none; min-width: 60px; padding: 0 12px; font-size: 15px;
          border-left: 1px solid rgba(201,164,106,.16); }
        #yd-ios-menu button:active { background: #5a4030; }
        #yd-ios-menu .row.off .main { color: #8a7a63; }
        #yd-ios-menu .info { padding: 8px 16px; font-size: 14px; color: #d9c9b0; border-bottom: 1px solid rgba(201,164,106,.16); }
        #yd-ios-menu .info.head { color: #f0e6d8; font-size: 15px; }
        #yd-ios-menu .info.note { color: #ff8a80; }
        #yd-ios-menu .empty { padding: 16px; color: #8a7a63; font-size: 15px; }
      `;
      document.head.appendChild(st);

      // ---- 元の #menu を「読むだけ」 ----
      const ownText = el => Array.from(el.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent).join('');
      function entriesOf(container) {
        const out = [];
        for (const el of Array.from(container.children)) {
          if (el.hidden) continue;
          const cl = el.classList;
          if (cl.contains('modelfly') || cl.contains('sub')) continue;   // 3段目の情報は出さない（ホバー専用）
          if (cl.contains('has-sub')) {
            out.push({ kind: 'sub', el, label: ownText(el).trim(), sub: el.querySelector(':scope > .sub') });
            continue;
          }
          if (cl.contains('menu-info') || cl.contains('menu-info-head') || cl.contains('menu-note')) {
            out.push({ kind: 'info', el, label: el.textContent, head: cl.contains('menu-info-head'), note: cl.contains('menu-note') });
            continue;
          }
          let label = el.textContent, acts = [];
          const kids = Array.from(el.children);
          if (kids.length) {   // ⭐の行など: 本文の span と、右端の ✕（onclick を持つ span）
            const actKids = kids.filter(k => typeof k.onclick === 'function');
            acts = actKids.map(k => ({ el: k, label: k.textContent }));
            label = kids.filter(k => !actKids.includes(k)).map(k => k.textContent).join('') || ownText(el);
          }
          out.push({ kind: 'leaf', el, label, acts, disabled: cl.contains('menu-disabled') });
        }
        return out;
      }
      const sigOf = es => JSON.stringify(es.map(e => [e.kind, e.label, !!e.disabled, (e.acts || []).map(a => a.label)]));

      // ---- 画面 ----
      let ov = null, listEl = null, ttlEl = null, backEl = null;
      let stack = [];            // 今いる階層（「動画」など親項目のラベルの並び）
      let lastSig = null;        // 最後に描いた内容（同じなら描き直さない）
      let touching = false;
      let timer = null;
      let bodyObs = null;

      function build() {
        ov = document.createElement('div');
        ov.id = 'yd-ios-menu';
        ov.hidden = true;
        ov.innerHTML = '<div class="panel"><div class="hd"><button type="button" class="back">‹ 戻る</button><div class="ttl"></div><button type="button" class="x">✕</button></div><div class="list"></div></div>';
        listEl = ov.querySelector('.list'); ttlEl = ov.querySelector('.ttl'); backEl = ov.querySelector('.back');
        backEl.addEventListener('click', () => { stack.pop(); render(false); });
        ov.querySelector('.x').addEventListener('click', closeMenu);
        ov.addEventListener('click', e => { if (e.target === ov) closeMenu(); });   // 外側（暗い所）を押したら閉じる
        // app.js は window の mousedown で「メニュー外を押した」と見てメニューを閉じるため、ここの中の操作は外へ出さない
        for (const t of ['mousedown', 'mouseup', 'mousemove', 'contextmenu'])
          ov.addEventListener(t, e => e.stopPropagation());
        ov.addEventListener('touchstart', () => { touching = true; }, { passive: true });
        const untouch = () => { touching = false; if (timer === 'wait') { timer = null; schedule(); } };
        ov.addEventListener('touchend', untouch, { passive: true });
        ov.addEventListener('touchcancel', untouch, { passive: true });
        htmlEl.appendChild(ov);
      }
      function currentContainer() {
        let container = src;
        const keep = [];
        for (const label of stack) {
          const hit = entriesOf(container).find(e => e.kind === 'sub' && e.label === label);
          if (!hit || !hit.sub) break;
          container = hit.sub; keep.push(label);
        }
        stack = keep;   // 項目が消えていたら、そこまで戻る
        return container;
      }
      function rowButton(cls, text, onTap, arrow) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = cls;
        const s = document.createElement('span'); s.textContent = text; b.appendChild(s);
        if (arrow) { const a = document.createElement('span'); a.className = 'arr'; a.textContent = '›'; b.appendChild(a); }
        if (onTap) b.addEventListener('click', onTap);
        return b;
      }
      function render(keepScroll, force) {
        const es = entriesOf(currentContainer());
        const sig = stack.join('>') + '|' + sigOf(es);
        if (!force && sig === lastSig) return;
        lastSig = sig;
        const top = keepScroll ? listEl.scrollTop : 0;
        listEl.replaceChildren();
        ttlEl.textContent = stack.length ? stack[stack.length - 1] : 'メニュー';
        backEl.hidden = !stack.length;
        if (!es.length) { const d = document.createElement('div'); d.className = 'empty'; d.textContent = '（項目がありません）'; listEl.appendChild(d); }
        for (const e of es) {
          if (e.kind === 'info') {
            const d = document.createElement('div');
            d.className = 'info' + (e.head ? ' head' : '') + (e.note ? ' note' : '');
            d.textContent = e.label;
            listEl.appendChild(d);
            continue;
          }
          const row = document.createElement('div');
          row.className = 'row' + (e.disabled ? ' off' : '');
          if (e.kind === 'sub') {
            row.appendChild(rowButton('main', e.label, () => { stack.push(e.label); render(false); }, true));
          } else {
            row.appendChild(rowButton('main', e.label, e.disabled ? null : () => { e.el.click(); }));
            for (const a of e.acts) row.appendChild(rowButton('act', a.label, () => { a.el.click(); }));
          }
          listEl.appendChild(row);
        }
        listEl.scrollTop = top;
      }
      // メニューの中身が後から変わった時（非同期の一覧読み込み、✕ の確認表示など）だけ、少し待って描き直す
      function schedule() {
        if (timer && timer !== 'wait') return;
        if (touching) { timer = 'wait'; return; }   // 指が触れている間は差し替えない（タップが消えるため）
        timer = setTimeout(() => { timer = null; if (!ov.hidden) render(true); }, 100);
      }
      function openMenu() {
        if (!ov) build();
        if (!ov.hidden) return;
        stack = []; lastSig = null;
        htmlEl.classList.add('yd-iosmenu-on');
        ov.hidden = false;
        render(false, true);
        if (!bodyObs) {
          bodyObs = new MutationObserver(schedule);
          bodyObs.observe(src, { childList: true, subtree: true, characterData: true });   // 属性は見ない（hidden/style/class の変化では描き直さない）
        }
      }
      function closeMenu() {
        if (!src.hidden) src.hidden = true;   // app.js 側の「閉じた」状態に合わせる
        hideOverlay();
      }
      function hideOverlay() {
        if (bodyObs) { bodyObs.disconnect(); bodyObs = null; }
        if (timer && timer !== 'wait') clearTimeout(timer);
        timer = null; touching = false;
        htmlEl.classList.remove('yd-iosmenu-on');
        if (ov) ov.hidden = true;
      }
      // 開閉は #menu の hidden 属性だけを見る（このコードは #menu の属性を書き換えない）
      new MutationObserver(() => { if (src.hidden) hideOverlay(); else openMenu(); })
        .observe(src, { attributes: true, attributeFilter: ['hidden'] });
      if (!src.hidden) openMenu();
    }
    if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
  })();

  /* ------------------------------------------------------------------
   * 3. 入力座標の変換
   *    app.js は「ウィンドウ内の座標 = 内部座標」を前提にしている
   *    （clientX / getBoundingClientRect / elementFromPoint / innerWidth）。
   *    画面上の見た目の座標 ⇄ 内部座標 をここで相互変換する。
   * ------------------------------------------------------------------ */
  const toInt = (v, o) => (v - o) / stage.k;
  Object.defineProperty(MouseEvent.prototype, 'clientX', { configurable: true, get() { return toInt(REAL.cx.call(this), stage.ox); } });
  Object.defineProperty(MouseEvent.prototype, 'clientY', { configurable: true, get() { return toInt(REAL.cy.call(this), stage.oy); } });
  Element.prototype.getBoundingClientRect = function () {
    const r = REAL.gbr.call(this);
    return new DOMRect(toInt(r.x, stage.ox), toInt(r.y, stage.oy), r.width / stage.k, r.height / stage.k);
  };
  Document.prototype.elementFromPoint = function (x, y) {
    return REAL.efp.call(this, x * stage.k + stage.ox, y * stage.k + stage.oy);
  };
  Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => stage.w });
  Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => stage.h });

  // タッチ操作: app.js はマウスイベントだけで動く。タップは標準の互換マウスイベントで足りる。
  // 指をなぞった時は「マウスが動いた」ことにして、ドールが視線で追うようにする。
  function fireMouse(type, x, y) {
    const tgt = REAL.efp.call(document, x, y) || document.body;
    tgt.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, screenX: x, screenY: y }));
  }
  addEventListener('touchmove', e => {
    const t = e.touches && e.touches[0];
    if (t && !e.target.closest('#yd-dock,#yd-ios-menu')) fireMouse('mousemove', t.clientX, t.clientY);
  }, { passive: true });

  // ブラウザの拡大を止める。iOS の Safari は viewport の user-scalable=no / maximum-scale=1 を無視して、
  // ピンチやダブルタップで拡大できてしまう。Safari 独自の gesture イベントと、2本指の touchmove を止める。
  // （アプリ本体はマウスイベントだけで動くので、2本指の動きは使っていない）
  for (const t of ['gesturestart', 'gesturechange', 'gestureend'])
    document.addEventListener(t, e => e.preventDefault(), { passive: false });
  document.addEventListener('touchmove', e => { if (e.touches && e.touches.length > 1) e.preventDefault(); }, { passive: false });

  // メニューの親項目: マウスは「hover で開く／クリックで開閉」だが、タップは
  // mouseenter（開く）→ すぐ click（開閉の切替＝閉じる）と続いて、開いたそばから閉じてしまう。
  // タップ直後の click だけ、app.js へ渡さずに捨てる。
  // iOS の Safari は click に pointerType を付けない（undefined）ため、それだけで「タップ」と判定すると
  // 捨て損ねて、開いたそばから閉じてしまう。直前に touchstart があったかも「タップ」の判定に使う。
  const enterAt = new WeakMap();
  let lastTouchAt = -1e9;
  document.addEventListener('touchstart', () => { lastTouchAt = performance.now(); }, { capture: true, passive: true });
  document.addEventListener('mouseenter', e => { if (e.target && e.target.classList && e.target.classList.contains('has-sub')) enterAt.set(e.target, performance.now()); }, true);
  document.addEventListener('click', e => {
    const t = e.target;
    const byTouch = e.pointerType === 'touch' || performance.now() - lastTouchAt < 1500;
    if (byTouch && t && t.classList && t.classList.contains('has-sub') && performance.now() - (enterAt.get(t) || 0) < 700) e.stopImmediatePropagation();
  }, true);

  /* ------------------------------------------------------------------
   * 4. 保存領域
   * ------------------------------------------------------------------ */
  // 4a. 設定（localStorage。壊れた時のために1世代バックアップ）
  const CFG_KEY = 'youdoll.cfg', CFG_BAK = 'youdoll.cfg.bak';
  let cfgRecovery = null;
  let memCfg = null;   // localStorage が使えない時の退避
  function readCfg() {
    if (memCfg) return memCfg;
    for (const k of [CFG_KEY, CFG_BAK]) {
      try {
        const s = localStorage.getItem(k);
        if (!s) continue;
        const o = JSON.parse(s);
        if (o && typeof o === 'object' && !Array.isArray(o)) { if (k === CFG_BAK) cfgRecovery = { from: CFG_BAK }; return o; }
      } catch { /* 次の候補へ */ }
    }
    return {};
  }
  function writeCfg(c) {
    memCfg = null;
    try {
      const s = JSON.stringify(c);
      const prev = localStorage.getItem(CFG_KEY);
      if (prev && prev !== s) localStorage.setItem(CFG_BAK, prev);
      localStorage.setItem(CFG_KEY, s);
    } catch (e) { memCfg = c; dlog('cfg save failed (memory only)', e); }
  }

  // 4b. バイナリ置き場（IndexedDB。使えない環境ではメモリ上のみ＝そのセッション限り）
  const STORES = ['models', 'poses', 'frames', 'meta'];
  let dbPromise = null;
  const mem = { models: new Map(), poses: new Map(), frames: new Map(), meta: new Map() };
  let useMem = false;
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((res, rej) => {
      if (!window.indexedDB) { rej(new Error('no indexedDB')); return; }
      const r = indexedDB.open('youdoll', 1);
      r.onupgradeneeded = () => { const d = r.result; for (const s of STORES) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s); };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
      r.onblocked = () => rej(new Error('blocked'));
    }).catch(e => { useMem = true; dlog('IndexedDB unavailable, memory only', e); return null; });
    return dbPromise;
  }
  async function idbReq(store, mode, fn) {
    const d = await openDb();
    if (!d) return null;
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      let req;
      try { req = fn(t.objectStore(store)); } catch (e) { rej(e); return; }
      t.oncomplete = () => res(req ? req.result : undefined);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  }
  async function kvGet(store, key) { await openDb(); if (useMem) return mem[store].get(key); try { return await idbReq(store, 'readonly', s => s.get(key)); } catch { return undefined; } }
  async function kvPut(store, key, val) { await openDb(); if (useMem) { mem[store].set(key, val); return true; } try { await idbReq(store, 'readwrite', s => s.put(val, key)); return true; } catch (e) { dlog('put failed', store, key, e); return false; } }
  async function kvDel(store, key) { await openDb(); if (useMem) return mem[store].delete(key); try { await idbReq(store, 'readwrite', s => s.delete(key)); return true; } catch { return false; } }
  async function kvKeys(store) { await openDb(); if (useMem) return [...mem[store].keys()]; try { return (await idbReq(store, 'readonly', s => s.getAllKeys())) || []; } catch { return []; } }

  // 端末のストレージが勝手に消されにくくなるよう、永続化を要求（拒否されても動く）
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch { /* 無視 */ }

  const toU8 = ab => (ab instanceof Uint8Array ? ab : new Uint8Array(ab));

  /* ------------------------------------------------------------------
   * 5. 仮想フォルダ（Windows 版の userData/{models,poses,frames} と同じ意味）
   * ------------------------------------------------------------------ */
  // ポーズの初期フォルダと種（main.js の POSE_SEED_FOLDERS / POSE_SEEDS と同じ）
  const POSE_SEED_FOLDERS = ['立ち：かっこいい', '立ち：おしとやか', '座り：かっこいい', '座り：おしとやか'];
  const POSE_SEEDS = [
    { folder: '立ち：かっこいい', src: 'normal1.vrma', as: '壁を背に寄り掛かる.vrma' },
    { folder: '立ち：かっこいい', src: 'normal2.vrma', as: '壁を背に寄り掛かる2.vrma' },
    { folder: '立ち：かっこいい', src: 'normal3.vrma', as: 'ちょっと偉そう.vrma' },
    { folder: '座り：かっこいい', src: 'male_sit1.vrma', as: '男性座り.vrma' },
    { folder: '座り：かっこいい', src: 'male_sit2.vrma', as: '男性座り2.vrma' },
  ];

  // 初回シード。消したものを復活させないよう「種まき済み」を記録する。
  // 通信できずに失敗した種は、次回また試す（済みの印を付けない）。
  const seeded = (async () => {
    try {
      const doneP = new Set((await kvGet('meta', 'seededPoses')) || []);
      if (!(await kvGet('meta', 'poseFolders'))) await kvPut('meta', 'poseFolders', POSE_SEED_FOLDERS);
      for (const s of POSE_SEEDS) {
        const key = s.folder + '/' + s.as;
        if (doneP.has(key)) continue;
        try {
          const r = await fetch('poses/' + s.src);
          if (!r.ok) continue;
          await kvPut('poses', key, await r.arrayBuffer());
          doneP.add(key);
        } catch { /* 次回また */ }
      }
      await kvPut('meta', 'seededPoses', [...doneP]);

      // 配布元が models/index.json で用意した VRM（任意）。一度だけ取り込む。
      const doneM = new Set((await kvGet('meta', 'seededModels')) || []);
      try {
        const r = await fetch('models/index.json', { cache: 'no-store' });
        if (r.ok) {
          const j = await r.json();
          for (const f of (j && j.files) || []) {
            if (typeof f !== 'string' || !/\.vrm$/i.test(f) || /[\\/]/.test(f) || doneM.has(f)) continue;
            try {
              const mr = await fetch('models/' + encodeURIComponent(f));
              if (!mr.ok) continue;
              await kvPut('models', f, await mr.arrayBuffer());
              doneM.add(f);
            } catch { /* 次回また */ }
          }
          await kvPut('meta', 'seededModels', [...doneM]);
        }
      } catch { /* index.json が無ければ何もしない */ }
    } catch (e) { dlog('seed error', e); }
  })();

  // 初回だけ既定の動画を入れる（defaults.json）。設定が空の端末にだけ効き、消しても復活しない。
  async function seedDefaultCfg(c) {
    const next = { ...c, ydSeeded: true };
    if ((Array.isArray(c.videos) && c.videos.length) || c.playlist) { writeCfg(next); return next; }   // 既に自分で入れている
    try {
      const r = await fetch('defaults.json', { cache: 'no-store' });
      if (!r.ok) return c;   // 取れなければ印を付けず、次回また試す
      const j = await r.json();
      const ids = Array.isArray(j && j.videos) ? j.videos.filter(v => typeof v === 'string' && /^[\w-]{11}$/.test(v)) : [];
      if (ids.length) { next.videos = ids; next.index = 0; }
      writeCfg(next); return next;
    } catch { return c; }
  }

  // ---- モデル ----
  let pendingPick = null;   // pickVrm で選ばれ、まだ確定していないファイル { name, buf }
  const isVrmName = n => typeof n === 'string' && /\.vrm$/i.test(n) && !/[\\/]/.test(n) && n !== '.' && n !== '..';
  async function modelNames() { await seeded; return (await kvKeys('models')).filter(isVrmName).sort(); }
  async function currentModelName() {
    const names = await modelNames();
    const cur = await kvGet('meta', 'currentModel');
    if (cur && names.includes(cur)) return cur;
    if (names.length) { await kvPut('meta', 'currentModel', names[0]); return names[0]; }   // 初回: 最初の1体を表示
    return null;
  }

  // ---- ポーズ（直下＝既定プール、フォルダ＝グループ） ----
  async function scanPoses() {
    await seeded;
    const folders = new Set((await kvGet('meta', 'poseFolders')) || POSE_SEED_FOLDERS);
    const byFolder = new Map([...folders].map(f => [f, []]));
    const out = { files: [], groups: [] };
    for (const k of await kvKeys('poses')) {
      const i = k.indexOf('/');
      if (i < 0) { if (/\.vrma$/i.test(k)) out.files.push(k); continue; }
      const g = k.slice(0, i), f = k.slice(i + 1);
      if (!byFolder.has(g)) byFolder.set(g, []);
      if (/\.vrma$/i.test(f)) byFolder.get(g).push(f);
    }
    out.files.sort();
    out.groups = [...byFolder].map(([name, files]) => ({ name, files: files.sort() })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return out;
  }

  // ---- 窓枠 ----
  const FRAME_TEMPLATE = '_template.png';
  const isPngName = n => typeof n === 'string' && /\.png$/i.test(n) && !/[\\/]/.test(n) && n !== FRAME_TEMPLATE;
  function pngSize(u8) {
    if (!u8 || u8.length < 24 || u8[0] !== 0x89 || u8[1] !== 0x50 || u8[2] !== 0x4E || u8[3] !== 0x47) return null;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const w = dv.getUint32(16), h = dv.getUint32(20);
    return w > 0 && h > 0 ? { w, h } : null;
  }

  /* ---- ファイル選択（ダイアログの代わり） ---- */
  function pickFiles({ accept = '', multiple = false } = {}) {
    return new Promise(resolve => {
      const inp = document.createElement('input');
      inp.type = 'file'; if (accept) inp.accept = accept; inp.multiple = !!multiple;
      inp.style.display = 'none';
      document.documentElement.appendChild(inp);
      let done = false;
      const fin = v => { if (done) return; done = true; inp.remove(); resolve(v); };
      inp.addEventListener('change', () => fin([...inp.files]));
      inp.addEventListener('cancel', () => fin([]));
      inp.click();   // ユーザー操作の直後に同期で呼ぶこと（呼び出し側の await 前）
    });
  }

  /* ---- モデル情報（フライアウト表示用）。build-web.mjs が main.js の実装で置き換える ---- */
  // [fix125-modelinfo-begin]
// 画像ヘッダから寸法を取る（PNG / JPEG / KTX2 / WebP の VP8X のみ。
// それ以外・途中で切れている場合は null）。
function glbImageDims125(mime, buf) {
  if (!buf || buf.length < 10) return null;
  // PNG: 8バイト署名の後ろの IHDR に幅/高さ（16..24 の BE uint32）
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
      buf[12] === 0x49 && buf[13] === 0x48 && buf[14] === 0x44 && buf[15] === 0x52) {   // 'IHDR'
    return { w: (buf[16] << 24 | buf[17] << 16 | buf[18] << 8 | buf[19]) >>> 0, h: (buf[20] << 24 | buf[21] << 16 | buf[22] << 8 | buf[23]) >>> 0 };
  }
  // JPEG: マーカー列を辿り、SOF 系（C0-CF から C4/C8/CC を除く）で
  // 高さ/幅を読む。APPn 等は長さ分読み飛ばすので、EXIF 内のサムネイル
  // を誤って拾うことはない。SOS に達したら打ち切る。
  if (buf[0] === 0xFF && buf[1] === 0xD8) {
    let off = 2;
    while (off + 4 <= buf.length) {
      if (buf[off] !== 0xFF) { off++; continue; }
      const marker = buf[off + 1];
      if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD9)) { off += 2; continue; }   // 長さを持たないマーカー
      const segLen = (buf[off + 2] << 8) | buf[off + 3];
      if (segLen < 2) return null;
      if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
        if (off + 9 > buf.length) return null;
        return { w: (buf[off + 7] << 8) | buf[off + 8], h: (buf[off + 5] << 8) | buf[off + 6] };
      }
      if (marker === 0xDA) return null;   // SOS（画像データ開始）。ここまでで SOF が無ければ取れない
      off += 2 + segLen;
    }
    return null;
  }
  // KTX2: 識別子（AB 'KTX 20' BB 0D 0A 1A 0A）の後、pixelWidth /
  // pixelHeight が 36 / 40 バイト目の LE uint32
  if (buf.length >= 44 && buf[0] === 0xAB && buf[1] === 0x4B && buf[2] === 0x54 && buf[3] === 0x58 && buf[4] === 0x20 && buf[5] === 0x32 && buf[6] === 0x30) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    return { w: dv.getUint32(36, true), h: dv.getUint32(40, true) };
  }
  // WebP: 'RIFF'....'WEBP' の VP8X チャンクに幅/高さ（24..30 の
  // 24bit LE、格納値は実寸-1）。VP8/VP8L は対象外（null）。
  if (buf.length >= 30 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50 &&
      buf[12] === 0x56 && buf[13] === 0x50 && buf[14] === 0x38 && buf[15] === 0x58) {   // 'VP8X'
    return { w: (buf[24] | buf[25] << 8 | buf[26] << 16) + 1, h: (buf[27] | buf[28] << 8 | buf[29] << 16) + 1 };
  }
  return null;
}
// SpringBone 関節数を GLB の定義から数える。定義は three-vrm の
// 取り込み＋fix112 の補完を経た「読み込み後の実関節数」（fix119 の
// 集計値）に揃える:
// - VRM 1.0 (VRMC_springBone): three-vrm は連続する関節の組ごとに
//   1関節を作る（= joints 数 - 1）ため、末端側の関節は定義にしか
//   無い。1関節だけのスプリングは取り込みで 0 になるが fix112 が
//   読み込み時に 1 関節を補完するので、その分は 1 と数える。
//   → 関節数 = Σ (len==1 ? 1 : len-1)
//   ただし fix112 の補完には「その骨に既に関節がある場合は作らない」
//   例外があり、同一骨を共有する単関節スプリングが複数ある等、稀に
//   実関節数より多く数えることがある（README-fix125 に明記）。
// - VRM 0.x (VRM.secondaryAnimation): three-vrm は各 boneGroup の
//   root 骨の部分木の全ノードに 1 関節ずつ作る（fix112 の補完は
//   0.x 対象外）。部分木のノード数をそのまま数える。
function springJointCount125(json) {
  const ext = (json && json.extensions) || {};
  const used = Array.isArray(json.extensionsUsed) ? json.extensionsUsed : null;
  const sb = ext.VRMC_springBone;
  if (sb && Array.isArray(sb.springs) && (!used || used.includes('VRMC_springBone')) &&
      (sb.specVersion === '1.0' || sb.specVersion === '1.0-beta')) {
    let n = 0;
    for (const sp of sb.springs) {
      const len = sp && Array.isArray(sp.joints) ? sp.joints.length : 0;
      if (len === 1) n += 1;
      else if (len > 1) n += len - 1;
    }
    return n;
  }
  const v0 = ext.VRM && ext.VRM.secondaryAnimation;
  if (v0 && Array.isArray(v0.boneGroups) && (!used || used.includes('VRM'))) {
    const nodes = Array.isArray(json.nodes) ? json.nodes : [];
    const countSubtree = rootIdx => {
      let c = 0;
      const stack = [rootIdx], seen = new Set();
      while (stack.length) {
        const ni = stack.pop();
        if (ni == null || seen.has(ni) || !nodes[ni]) continue;
        seen.add(ni); c++;
        if (Array.isArray(nodes[ni].children)) for (const ch of nodes[ni].children) stack.push(ch);
      }
      return c;
    };
    let n = 0;
    for (const g of v0.boneGroups) {
      const bones = g && Array.isArray(g.bones) ? g.bones : [];
      for (const b of bones) n += countSubtree(b);
    }
    return n;
  }
  return 0;
}
// GLB ファイル単体からモデル情報を取る。失敗したら null（呼び出し側は
// 「取得できませんでした」と出す）。ファイル全体は読まず、JSON
// チャンクと各画像の先頭（最大 512KB）だけを offset 読みする。
function parseGlbModelInfo125(bytes) {
  try {
    const size = bytes.length;
    const readAt = (off, len) => bytes.subarray(off, Math.min(off + len, size));
    const head = readAt(0, 20);
    if (head.length < 20 || head[0] !== 0x67 || head[1] !== 0x6C || head[2] !== 0x54 || head[3] !== 0x46) return null;   // 'glTF'
    const jsonLen = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(12, true);
    if (head[16] !== 0x4A || head[17] !== 0x53 || head[18] !== 0x4F || head[19] !== 0x4E) return null;   // 'JSON'
    if (jsonLen <= 0 || 20 + jsonLen > size) return null;
    const json = JSON.parse(new TextDecoder().decode(readAt(20, jsonLen)));
    // BIN チャンクのデータ開始位置（テクスチャ画像の offset 読み用）
    let binOff = -1;
    if (20 + jsonLen + 8 <= size) {
      const bh = readAt(20 + jsonLen, 8);
      if (bh.length === 8 && bh[4] === 0x42 && bh[5] === 0x49 && bh[6] === 0x4E && bh[7] === 0x00) binOff = 20 + jsonLen + 8;   // 'BIN\0'
    }
    const info = { size, meshes: 0, materials: 0, textures: 0, texW: 0, texH: 0, joints: 0 };
    // シーン到達可能なノードを辿り、メッシュ（プリミティブ数）と
    // 使われているマテリアルを数える（fix119 のシーン走査と同じ範囲）
    const nodes = Array.isArray(json.nodes) ? json.nodes : [];
    const meshDefs = Array.isArray(json.meshes) ? json.meshes : [];
    const scenes = Array.isArray(json.scenes) ? json.scenes : [];
    const scene0 = scenes[json.scene != null ? json.scene : 0];
    const matIdx = new Set();
    const seenNodes = new Set();
    const stack = scene0 && Array.isArray(scene0.nodes) ? [...scene0.nodes] : [];
    while (stack.length) {
      const ni = stack.pop();
      if (ni == null || seenNodes.has(ni) || !nodes[ni]) continue;
      seenNodes.add(ni);
      const node = nodes[ni];
      if (Array.isArray(node.children)) for (const c of node.children) stack.push(c);
      if (node.mesh != null && meshDefs[node.mesh]) {
        const prims = Array.isArray(meshDefs[node.mesh].primitives) ? meshDefs[node.mesh].primitives : [];
        info.meshes += prims.length;
        for (const p of prims) if (p && p.material != null) matIdx.add(p.material);
      }
    }
    info.materials = matIdx.size;
    // 使われているマテリアルのテクスチャ割り当て（*Texture という名の
    // { index } を材料 JSON の奥（MToon 拡張等）まで辿めたもの）を
    // 集め、読み込み後に実在する Texture オブジェクトの数を数える。
    // GLTFLoader.assignTexture の同一性規則（three r160）:
    // - 割り当て先の textureInfo に texCoord > 0、または非自明な
    //   KHR_texture_transform（offset/rotation/scale のいずれかがある、
    //   または texCoord が合わない）があると、その割り当てごとに
    //   clone が作られる（値は同一でも別オブジェクトになる）
    // - それ以外は、テクスチャ定義の (画像, sampler) の組で共有される
    //   （loadTextureImage のキャッシュキーがその組のため。定義が
    //   違っても同じ組なら同一オブジェクト）
    // この規則を写さないと、VRoid 系（transform 付き割り当てが多い）
    // では読み込み時集計より大幅に小さく出る（実測: rnn で 14 対 35）。
    const matDefs = Array.isArray(json.materials) ? json.materials : [];
    const texDefs = Array.isArray(json.textures) ? json.textures : [];
    const imgDefs = Array.isArray(json.images) ? json.images : [];
    const bvDefs = Array.isArray(json.bufferViews) ? json.bufferViews : [];
    const assigns = [];
    const walkAssign = (o, depth) => {
      if (!o || typeof o !== 'object' || depth > 8) return;
      for (const k of Object.keys(o)) {
        const v = o[k];
        if (v && typeof v === 'object') {
          if (/texture$/i.test(k) && Number.isInteger(v.index)) assigns.push(v);
          walkAssign(v, depth + 1);
        }
      }
    };
    // VRM 0.x の材料は、読み込み時に v0compat プラグインが
    // extensions.VRM.materialProperties（materials と同じ index で
    // 並ぶ）から材料定義ごと書き換えるため、実効割り当ては元の
    // 材料 JSON ではなく textureProperties から組み直されたものに
    // なる。書き換え規則（three-vrm-materials-v0compat の実物）:
    // - shader 'VRM/MToon': baseColor=_MainTex / normal=_BumpMap /
    //   emissive=_EmissionMap / shade=_ShadeTexture / matcap=
    //   _SphereAdd / rim=_RimTexture / outlineWidth=
    //   _OutlineWidthTexture / uvAnimMask=_UvAnimMaskTexture。
    //   matcap 以外には _MainTex の ST から移植した
    //   KHR_texture_transform（offset/scale を必ず含む = 割り当て
    //   ごとに clone）が付く。ST が無い材料では付かない。
    // - shader 'VRM/Unlit*': baseColor と shade に同じ _MainTex
    //   （同じ transform つき）が入る（= 割り当て2件）。
    // - どちらの書き換えでも、元の occlusionTexture だけは上書き
    //   されずに残る。それ以外の元の割り当ては消える。
    // - v0compat は KHR_texture_transform の登録を強制する
    //   （extensionsUsed へ追加）ため、移植 transform は常に
    //   clone を生む側で数える。
    const v0Props = json.extensions && json.extensions.VRM && Array.isArray(json.extensions.VRM.materialProperties)
      ? json.extensions.VRM.materialProperties : null;
    for (const mi of matIdx) {
      const mat = matDefs[mi];
      if (!mat) continue;
      const props = v0Props && v0Props[mi];
      const shader = props && props.shader;
      if (props && (shader === 'VRM/MToon' || (typeof shader === 'string' && shader.startsWith('VRM/Unlit')))) {
        const tp = props.textureProperties || {};
        const hasPortedT = !!(props.vectorProperties && props.vectorProperties._MainTex != null);
        const push = (idx, withT) => { if (Number.isInteger(idx)) assigns.push({ index: idx, __v0t: withT ? 1 : 0 }); };
        if (shader === 'VRM/MToon') {
          push(tp._MainTex, hasPortedT); push(tp._BumpMap, hasPortedT); push(tp._EmissionMap, hasPortedT);
          push(tp._ShadeTexture, hasPortedT); push(tp._SphereAdd, false);
          push(tp._RimTexture, hasPortedT); push(tp._OutlineWidthTexture, hasPortedT); push(tp._UvAnimMaskTexture, hasPortedT);
        } else {
          push(tp._MainTex, hasPortedT); push(tp._MainTex, hasPortedT);
        }
        if (mat.occlusionTexture && Number.isInteger(mat.occlusionTexture.index)) assigns.push(mat.occlusionTexture);
      } else {
        walkAssign(mat, 0);
      }
    }
    const validTex = [...new Set(assigns.map(a => a.index))].filter(i => texDefs[i]);
    const ttRegistered = Array.isArray(json.extensionsUsed) && json.extensionsUsed.includes('KHR_texture_transform');
    const texSrcOf = t => t.source != null ? t.source
      : (t.extensions && t.extensions.KHR_texture_basisu ? t.extensions.KHR_texture_basisu.source : null);
    const identities = new Set();
    let cloneSeq = 0;
    for (const a of assigns) {
      const t = texDefs[a.index];
      if (!t) continue;
      let cloned = false;
      if (a.__v0t === 1) cloned = true;   // v0compat の移植 transform（offset/scale を必ず含む。登録も強制される）
      else if (a.__v0t === 0) cloned = false;   // v0compat の transform なし割り当て（matcap / ST なし）
      else if (a.texCoord !== undefined && a.texCoord > 0) cloned = true;
      else if (ttRegistered) {
        const tr = a.extensions && a.extensions.KHR_texture_transform;
        // extendTexture が clone せず返す条件の否定（この時点の
        // texture.channel は 0: texCoord > 0 の場合は上で clone 済み）
        if (tr && !((tr.texCoord === undefined || tr.texCoord === 0) &&
            tr.offset === undefined && tr.rotation === undefined && tr.scale === undefined)) cloned = true;
      }
      if (cloned) { identities.add('clone:' + (cloneSeq++)); continue; }
      const src = texSrcOf(t);
      const img = src != null ? imgDefs[src] : null;
      const imgKey = img ? (img.uri != null ? 'uri:' + img.uri : 'bv:' + img.bufferView) : 'none:' + src;
      identities.add(imgKey + '|' + (t.sampler != null ? t.sampler : ''));
    }
    info.textures = identities.size;
    // 最大解像度: 参照テクスチャの画像ヘッダから実寸を取り、面積最大
    // のものを代表にする（fix119 と同じ選び方。clone は同じ画像を
    // 共有するので、代表の選び方は定義単位で変わらない）。外部 URI
    // の画像やヘッダを読めない形式は寸法なしとして扱う。
    let bestArea = -1;
    for (const ti of validTex) {
      const t = texDefs[ti];
      const src = t.source != null ? t.source
        : (t.extensions && t.extensions.KHR_texture_basisu ? t.extensions.KHR_texture_basisu.source : null);
      const img = src != null ? imgDefs[src] : null;
      if (!img || img.bufferView == null || binOff < 0) continue;
      const bv = bvDefs[img.bufferView];
      if (!bv || !bv.byteLength) continue;
      const off = binOff + (bv.byteOffset || 0);
      const len = Math.min(bv.byteLength, 512 * 1024);
      if (off + len > size) continue;
      const dims = glbImageDims125(img.mimeType || '', readAt(off, len));
      if (dims && dims.w > 0 && dims.h > 0 && dims.w * dims.h > bestArea) {
        bestArea = dims.w * dims.h; info.texW = dims.w; info.texH = dims.h;
      }
    }
    info.joints = springJointCount125(json);
    return info;
  } catch { return null; }
}


  /* ------------------------------------------------------------------
   * 6. YouTube URL の受け取り（クリップボード / 共有）
   * ------------------------------------------------------------------ */
  // main.js の CLIP_YT_RE と同じ
  const CLIP_YT_RE = /(?<![\w.\/=-])(?:https?:\/\/)?(?:(?:www\.|m\.|music\.)?youtube\.com\/(?:watch|playlist|shorts\/|embed\/|live)|youtu\.be\/)[^\s<>"']*/i;
  let clipCb = null, clipOn = false, clipTimer = null, clipLast = null, clipFails = 0, pendingShare = null;

  async function clipPoll() {
    if (!clipOn || !clipCb || document.hidden || !document.hasFocus()) return;
    if (!navigator.clipboard || !navigator.clipboard.readText) return;
    let text = '';
    try { text = await navigator.clipboard.readText(); clipFails = 0; }
    catch { if (++clipFails >= 3) stopClipTimer(); return; }   // 許可されない時は黙って止める（内容は読まない・保存しない）
    const m = text.length <= 4096 ? text.match(CLIP_YT_RE) : null;
    const url = m ? m[0] : null;
    if (url === clipLast) return;
    clipLast = url;
    if (url) clipCb(url);
  }
  function stopClipTimer() { if (clipTimer) { clearInterval(clipTimer); clipTimer = null; } }
  function setClipWatch(b) {
    const on = !!b;
    if (on === clipOn && (on ? !!clipTimer : !clipTimer)) return;
    clipOn = on; clipLast = null; clipFails = 0;
    stopClipTimer();
    if (on) { clipTimer = setInterval(clipPoll, 1500); clipPoll(); }
  }
  addEventListener('focus', () => { if (clipOn) { clipFails = 0; if (!clipTimer) clipTimer = setInterval(clipPoll, 1500); clipPoll(); } });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && clipOn) { clipFails = 0; if (!clipTimer) clipTimer = setInterval(clipPoll, 1500); clipPoll(); } });

  // 他アプリの「共有」から開かれた時（manifest の share_target）／ ?yt=URL で開いた時
  function takeLaunchUrl() {
    const cand = ['url', 'text', 'title', 'yt'].map(k => Q.get(k)).filter(Boolean).join(' ');
    const m = cand.match(CLIP_YT_RE);
    if (!m) return;
    pendingShare = m[0];
    try { history.replaceState(null, '', location.pathname + location.hash); } catch { /* 無視 */ }
  }
  function flushShare() {
    if (pendingShare && clipCb) { const u = pendingShare; pendingShare = null; setTimeout(() => clipCb(u), 2500); }
  }
  takeLaunchUrl();

  /* ------------------------------------------------------------------
   * 7. 常時表示のための機能（画面つけっぱなし / 全画面 / ドック）
   * ------------------------------------------------------------------ */
  let wakeLock = null;
  async function acquireWake() {
    if (!('wakeLock' in navigator) || document.hidden || wakeLock) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; updateDot(); });
      updateDot();
    } catch (e) { wakeLock = null; dlog('wakeLock failed', e && e.name); updateDot(); }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) acquireWake(); });
  for (const ev of ['pointerdown', 'touchstart', 'keydown', 'click']) addEventListener(ev, acquireWake, { passive: true, once: false });
  acquireWake();

  const isFullscreen = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  async function toggleFullscreen() {
    try {
      if (isFullscreen()) { await (document.exitFullscreen || document.webkitExitFullscreen).call(document); return; }
      const el = document.documentElement;
      await (el.requestFullscreen || el.webkitRequestFullscreen).call(el, { navigationUI: 'hide' });
      try { if (screen.orientation && screen.orientation.lock) await screen.orientation.lock('landscape'); } catch { /* 非対応・非許可は無視 */ }
    } catch (e) { dlog('fullscreen failed', e); }
  }
  addEventListener('keydown', e => { if (e.key === 'F' && !e.ctrlKey && !e.metaKey && !/^(INPUT|TEXTAREA)$/.test((document.activeElement || {}).tagName || '')) toggleFullscreen(); });

  // ドック: 右上の薄いボタン。☰ は右クリック（長押し）と同じメニューを開く。
  let dock = null, dockDot = null, dockTimer = null;
  function updateDot() { if (dockDot) dockDot.classList.toggle('lock', !!wakeLock); }
  function openMenuFromDock() {
    const frame = document.getElementById('frame');
    const r = REAL.gbr.call(frame || document.body);
    const x = r.left + Math.min(r.width * 0.5, 200 * stage.k), y = r.top + Math.min(r.height * 0.3, 80 * stage.k);
    (frame || document.body).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 2 }));
  }
  function buildDock() {
    if (Q.has('nodock')) { document.body.classList.add('yd-nodock'); return; }
    dock = document.createElement('div'); dock.id = 'yd-dock';
    dockDot = document.createElement('span'); dockDot.className = 'dot'; dockDot.title = '画面つけっぱなし';
    const menuBtn = document.createElement('button'); menuBtn.type = 'button'; menuBtn.textContent = '☰'; menuBtn.title = 'メニュー';
    const fsBtn = document.createElement('button'); fsBtn.type = 'button'; fsBtn.textContent = '⛶'; fsBtn.title = '全画面';
    const clipBtn = document.createElement('button'); clipBtn.type = 'button'; clipBtn.textContent = '📋'; clipBtn.title = 'クリップボードのURLを再生';
    clipBtn.addEventListener('click', e => { e.stopPropagation(); if (window.ydPlayClipboardUrl) window.ydPlayClipboardUrl(); });
    menuBtn.addEventListener('click', e => { e.stopPropagation(); openMenuFromDock(); });
    fsBtn.addEventListener('click', e => { e.stopPropagation(); toggleFullscreen(); });
    for (const ev of ['mousedown', 'mouseup', 'mousemove', 'touchstart', 'touchmove', 'touchend', 'contextmenu'])
      dock.addEventListener(ev, e => e.stopPropagation());
    dock.append(dockDot, clipBtn, menuBtn);
    const standalone = matchMedia('(display-mode: fullscreen)').matches || matchMedia('(display-mode: standalone)').matches;
    if (!standalone && (document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen)) dock.append(fsBtn);
    document.documentElement.appendChild(dock);
    const wake = () => { dock.classList.add('on'); clearTimeout(dockTimer); dockTimer = setTimeout(() => dock.classList.remove('on'), 3500); };
    addEventListener('touchstart', wake, { passive: true });
    addEventListener('mousemove', wake, { passive: true });
    wake();
    updateDot();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', buildDock); else buildDock();

  /* ------------------------------------------------------------------
   * 8. 再生状態の共有（メディアセッション）とトレイ操作の置き換え
   * ------------------------------------------------------------------ */
  let trayCmdCb = null;
  function setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: 'ゆーどーる', artwork: [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }] });
      const h = (name, cmd) => { try { navigator.mediaSession.setActionHandler(name, () => { if (trayCmdCb) trayCmdCb(cmd); }); } catch { /* 非対応は無視 */ } };
      h('play', 'toggle-play'); h('pause', 'toggle-play'); h('nexttrack', 'next'); h('previoustrack', 'prev');
    } catch { /* 無視 */ }
  }
  setupMediaSession();

  /* ------------------------------------------------------------------
   * 9. window.api（preload.js と同じ形）
   * ------------------------------------------------------------------ */
  const noop = () => {};
  const api = {
    // --- 窓まわり（Web では「ステージ」） ---
    ignore: noop,                 // クリック透過: ブラウザには不要
    move: noop,                   // 窓ドラッグ: 不要
    quit: () => { try { if (wakeLock) wakeLock.release(); } catch { /* 無視 */ } if (isFullscreen()) toggleFullscreen(); },
    openBooth: async () => { try { window.open(BOOTH_URL, '_blank', 'noopener'); return { ok: true }; } catch (e) { return { ok: false, error: String(e) }; } },
    storeToTray: noop,
    onTrayState: noop,
    onTrayCmd: cb => { trayCmdCb = cb; },
    setPlayState: s => { try { if ('mediaSession' in navigator && s) navigator.mediaSession.playbackState = s.playing ? 'playing' : 'paused'; } catch { /* 無視 */ } },
    setSize: (w, h) => { if (w > 50 && h > 50 && (w !== stage.w || h !== stage.h)) { stage.w = w; stage.h = h; layoutStage(); } },
    workArea: async () => {
      const vw = realW(), vh = realH();
      return { x: 0, y: 0, width: Math.max(1500, Math.round(REF_WORK_H * vw / Math.max(1, vh))), height: REF_WORK_H };
    },
    setUiZoom: noop,              // ズームはステージ側で行っている
    injectClick: noop,            // 別オリジンの iframe へは注入できない（下端の操作帯は直接タップできるようにしてある）
    ptrLog: m => dlog('ptr', m),
    onCtxMenu: noop,              // iframe 上の右クリック: 透明膜が受けるので不要

    // --- 設定 ---
    getCfg: async () => {
      let c = readCfg();
      if (!c.ydSeeded) c = await seedDefaultCfg(c);
      return { videos: [], index: 0, volume: 50, ...c, vrmName: await currentModelName() };
    },
    getCfgRecovery: async () => cfgRecovery,
    setCfg: async c => {
      if (c && typeof c === 'object' && !Array.isArray(c)) {
        const { vrmPath, vrmName, ...rest } = c;   // モデルの選択は commitModel / commitPicked だけが決める
        writeCfg(rest);
      }
    },

    // --- モデル ---
    getVrm: async () => {
      const name = await currentModelName();
      if (!name) return null;
      const ab = await kvGet('models', name);
      return ab ? toU8(ab) : null;
    },
    pickVrm: () => {   // 同期でダイアログを開く（ユーザー操作の連鎖を切らない）
      return pickFiles({ multiple: false }).then(async files => {
        const f = files[0];
        if (!f) return null;
        const buf = await f.arrayBuffer();
        pendingPick = { name: f.name, buf };
        return new Uint8Array(buf.slice(0));
      });
    },
    commitPicked: async () => {
      if (!pendingPick) return false;
      const { name, buf } = pendingPick; pendingPick = null;
      const safe = name.replace(/[\\/]/g, '_');
      const fname = /\.vrm$/i.test(safe) ? safe : safe + '.vrm';
      if (!(await kvPut('models', fname, buf))) return false;
      await kvPut('meta', 'currentModel', fname);
      return fname;
    },
    listModels: async () => ({ files: await modelNames() }),
    getModel: async name => { if (!isVrmName(name)) return null; await seeded; const ab = await kvGet('models', name); return ab ? toU8(ab) : null; },
    getModelInfo: async name => {
      if (!isVrmName(name)) return null;
      const ab = await kvGet('models', name);
      if (!ab) return null;
      try { return parseGlbModelInfo125(toU8(ab)); } catch { return null; }
    },
    commitModel: async name => {
      if (!isVrmName(name) || !(await modelNames()).includes(name)) return false;
      pendingPick = null;
      await kvPut('meta', 'currentModel', name);
      return name;
    },
    getVrmSource: async () => {
      const name = await currentModelName();
      return name ? { name, folder: name } : { name: null, folder: null };
    },
    openModelFolder: async () => {   // Web 版では「モデルを追加（ファイル選択）」
      const files = await pickFiles({ multiple: true });
      for (const f of files) if (isVrmName(f.name)) await kvPut('models', f.name, await f.arrayBuffer());
      return { ok: true };
    },

    // --- ポーズ ---
    listPoses: async () => scanPoses(),
    getPose: async name => {
      const segs = String(name || '').split(/[\\/]+/).filter(s => s && s !== '.' && s !== '..');
      if (!segs.length || segs.length > 2 || !/\.vrma$/i.test(segs[segs.length - 1])) return null;
      await seeded;
      const ab = await kvGet('poses', segs.join('/'));
      return ab ? toU8(ab) : null;
    },
    deletePose: async name => {
      const base = String(name || '').split(/[\\/]+/).pop();
      if (!/\.vrma$/i.test(base)) return false;
      if ((await kvGet('poses', base)) === undefined) return false;
      return kvDel('poses', base);
    },
    openPoseFolder: async kind => {   // Web 版では「VRMA を追加（ファイル選択）」
      if (kind !== 'poses') return { ok: false, error: 'この環境では開けません' };
      const files = await pickFiles({ multiple: true });
      for (const f of files) if (/\.vrma$/i.test(f.name)) await kvPut('poses', f.name.replace(/[\\/]/g, '_'), await f.arrayBuffer());
      return { ok: true };
    },

    // --- 窓枠 ---
    listFrames: async () => ({ files: (await kvKeys('frames')).filter(isPngName).sort() }),
    getFrame: async name => {
      if (!isPngName(name)) return null;
      const ab = await kvGet('frames', name);
      if (!ab) return null;
      const data = toU8(ab), size = pngSize(data);
      return size ? { data, w: size.w, h: size.h } : null;
    },
    openFrameFolder: async () => {   // Web 版では「窓枠を追加（ファイル選択）」
      const files = await pickFiles({ accept: 'image/png,.png', multiple: true });
      for (const f of files) if (isPngName(f.name) && pngSize(new Uint8Array(await f.arrayBuffer()))) await kvPut('frames', f.name, await f.arrayBuffer());
      return { ok: true };
    },

    // --- 前面モード・常駐（デスクトップ専用。Web 版では何もしない） ---
    setAutoHide: noop,
    onAutoHide: noop,
    setFrontMode: noop,
    onCoverPause: noop,
    getAutoHideStatus: async () => ({ state: 'off' }),
    onAutoHideStatus: noop,
    getLoginItem: async () => false,
    setLoginItem: noop,

    // --- YouTube まわり ---
    setClipWatch,
    onClipFound: cb => { clipCb = cb; flushShare(); },
    getPlaylistTitle: async listId => {
      if (!listId || typeof listId !== 'string' || !/^[\w-]{6,}$/.test(listId)) return null;
      try {
        const ctl = new AbortController();
        const to = setTimeout(() => ctl.abort(), 7000);
        const u = 'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/playlist?list=' + listId);
        const r = await fetch(u, { signal: ctl.signal });
        clearTimeout(to);
        if (!r.ok) return null;
        const j = await r.json();
        return (j && typeof j.title === 'string' && j.title.trim()) ? j.title.trim() : null;
      } catch { return null; }
    },
  };
  Object.defineProperty(window, 'api', { value: Object.freeze(api), configurable: false, writable: false });

  window.__yd = { stage, layoutStage, toggleFullscreen, openMenu: openMenuFromDock, version: 'web-1' };
  dlog('shim ready', location.href);
})();
