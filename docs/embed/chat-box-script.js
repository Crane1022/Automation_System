/*
 * Widebed Automation chat box — Shortzy design (1 Dec 2026).
 * One script for both sites; only the settings in window.WidebedChat differ (name, avatar, colours, texts, webhook).
 * Same webhook messages as before: { action: 'start' | 'message' | 'end', sessionId, page, title, profile, message }.
 */
(function () {
  'use strict';

  var o = window.WidebedChat || {};
  if (window.__widebedChat) return;
  window.__widebedChat = true;

  function opt(name, fallback) {
    var v = o[name];
    return v !== undefined && v !== null && v !== '' ? String(v) : fallback;
  }
  var hex = /^#[0-9a-f]{3,8}$/i;

  var cfg = {
    webhook: opt('webhook', ''),
    title: opt('title', 'Chat with us'),
    avatar: /^https:\/\//.test(opt('avatar', '')) ? opt('avatar', '') : '',
    welcome: opt('welcome', 'Hi! How can we help?'),
    color: hex.test(opt('color', '')) ? opt('color', '') : '#08a0a0',          // header start, buttons, links
    color2: hex.test(opt('color2', '')) ? opt('color2', '') : '#36d7d7',       // header end
    bubble: hex.test(opt('bubble', '')) ? opt('bubble', '') : '#2dcfcf',       // visitor's message bubble
    position: opt('position', 'right') === 'left' ? 'left' : 'right',
    placeholder: opt('placeholder', 'Type your message...'),
    askDetails: /^(true|1|yes)$/i.test(opt('askDetails', 'true')),
    detailsTitle: opt('detailsTitle', 'Before we start, please tell us who you are.'),
    country: /^\+\d{1,4}$/.test(opt('country', '')) ? opt('country', '') : '+60',
    idleMinutes: /^\d{1,4}(\.\d+)?$/.test(opt('idleMinutes', '')) ? Number(opt('idleMinutes', '')) : 5,
    endedText: opt('endedText', 'Your chat has ended'),
    idleText: opt('idleText', 'Chat closed due to user inactivity'),
    newChatText: opt('newChatText', 'To start a new chat,'),
    note: opt('note', 'We use these details only to help you.'),
    // Tap-able choices under the welcome message (each sends its text as the visitor's message).
    options: Array.isArray(o.options) ? o.options.map(function (x) { return String(x).slice(0, 60); }).filter(Boolean).slice(0, 8) : []
  };
  var grad = 'linear-gradient(90deg,' + cfg.color + ',' + cfg.color2 + ')';

  var COUNTRIES = [
    ['+60', 'MY'], ['+65', 'SG'], ['+62', 'ID'], ['+66', 'TH'], ['+63', 'PH'], ['+84', 'VN'], ['+673', 'BN'], ['+86', 'CN'],
    ['+852', 'HK'], ['+853', 'MO'], ['+886', 'TW'], ['+81', 'JP'], ['+82', 'KR'], ['+91', 'IN'], ['+92', 'PK'], ['+880', 'BD'],
    ['+971', 'AE'], ['+966', 'SA'], ['+974', 'QA'], ['+61', 'AU'], ['+64', 'NZ'], ['+44', 'UK'], ['+353', 'IE'], ['+33', 'FR'],
    ['+49', 'DE'], ['+31', 'NL'], ['+39', 'IT'], ['+34', 'ES'], ['+7', 'RU'], ['+1', 'US/CA'], ['+52', 'MX'], ['+55', 'BR']
  ];
  if (!COUNTRIES.some(function (c) { return c[0] === cfg.country; })) COUNTRIES.unshift([cfg.country, '']);

  if (!/^https?:\/\/[^\s]+\/hooks\/[A-Za-z0-9_-]{10,}/.test(cfg.webhook)) {
    console.warn('[chat] Set the webhook URL from publishing the workflow.');
    cfg.broken = true;
  }

  // ---------- storage ----------
  var mem = {};
  function store(kind) {
    try { var s = window[kind]; s.setItem('__wb_t', '1'); s.removeItem('__wb_t'); return s; } catch (e) {
      return { getItem: function (k) { return mem[k] || null; }, setItem: function (k, v) { mem[k] = String(v); }, removeItem: function (k) { delete mem[k]; } };
    }
  }
  var local = store('localStorage');
  var KEY = 'widebed-chat:' + cfg.webhook.slice(-12);

  function newSessionId() {
    var id = 'web-' + (window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
    local.setItem(KEY + ':id', id);
    return id;
  }
  var sessionId = local.getItem(KEY + ':id') || newSessionId();
  var history = [];
  try { history = JSON.parse(local.getItem(KEY + ':log') || '[]') || []; } catch (e) { history = []; }
  var profile = null;
  try { profile = JSON.parse(local.getItem(KEY + ':profile') || 'null'); } catch (e) { profile = null; }
  var lastActive = Number(local.getItem(KEY + ':at')) || 0;

  // ---------- markup ----------
  var host = document.createElement('div');
  host.id = 'widebed-floating-host';
  host.style.cssText = 'position:fixed;z-index:2147483001;bottom:20px;' + cfg.position + ':20px;';
  document.body.appendChild(host);
  var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
  var side = cfg.position;

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }

  var avatarHtml = cfg.avatar
    ? '<img class="av" src="' + esc(cfg.avatar) + '" alt="">'
    : '<span class="av av-t" aria-hidden="true">' + esc(cfg.title.charAt(0)) + '</span>';

  root.innerHTML =
    '<style>' +
    ':host,*{box-sizing:border-box;font-family:Roboto,system-ui,-apple-system,"Segoe UI",sans-serif}' +
    '.btn{position:relative;width:64px;height:64px;border-radius:50%;border:0;cursor:pointer;background:' + grad + ';color:#fff;box-shadow:0 6px 22px rgba(0,0,0,.22);display:grid;place-items:center;transition:transform .15s}' +
    '.btn:hover{transform:scale(1.05)}.btn:focus-visible,button:focus-visible,a:focus-visible{outline:3px solid #9cc3ff;outline-offset:2px}' +
    '.btn svg{position:absolute;transition:opacity .25s ease,transform .35s cubic-bezier(.34,1.56,.64,1)}.btn .ic-x{opacity:0;transform:rotate(-90deg) scale(.6)}' +
    '.btn.open .ic-chat{opacity:0;transform:rotate(90deg) scale(.6)}.btn.open .ic-x{opacity:1;transform:none}' +
    '.panel{position:absolute;bottom:78px;' + side + ':0;width:370px;max-width:calc(100vw - 32px);height:580px;max-height:calc(100vh - 110px);background:#fff;color:#2b2f33;border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.22);display:flex;flex-direction:column;overflow:hidden;' +
    'transform-origin:bottom ' + side + ';opacity:0;visibility:hidden;pointer-events:none;transform:translateY(16px) scale(.94);transition:opacity .28s ease,transform .38s cubic-bezier(.22,1,.36,1),visibility 0s linear .38s}' +
    '.panel.open{opacity:1;visibility:visible;pointer-events:auto;transform:none;transition:opacity .28s ease,transform .38s cubic-bezier(.22,1,.36,1),visibility 0s}' +
    '@media (prefers-reduced-motion:reduce){.panel,.panel.open,.btn svg{transition:none}}' +
    '.head{position:relative;flex:none;height:80px;background:' + grad + ';color:#fff;display:flex;align-items:center;gap:8px;padding:0 10px 0 14px}' +
    '.av{width:54px;height:54px;border-radius:50%;background:#fff;border:2px solid #111;object-fit:cover;flex:none;position:relative;z-index:1}' +
    '.av-t{display:grid;place-items:center;font-weight:700;font-size:22px;color:' + cfg.color + '}' +
    '.ttl{position:absolute;left:0;right:0;text-align:center;font-size:19px;font-weight:500;pointer-events:none}' +
    '.end{display:none;margin-left:auto;position:relative;z-index:1;background:rgba(255,255,255,.18);border:1px solid rgba(255,255,255,.55);color:#fff;border-radius:999px;padding:5px 10px;font-size:12px;font-weight:500;cursor:pointer}.end.on{display:inline-block}.end:hover{background:rgba(255,255,255,.3)}' +
    '.min{position:relative;z-index:1;margin-left:auto;width:44px;height:44px;border:0;background:none;color:#fff;cursor:pointer;display:grid;place-items:center}.end.on+.min{margin-left:0}' +
    '.log{flex:1;overflow-y:auto;padding:16px 18px;display:flex;flex-direction:column;gap:14px;background:#fff}' +
    '.m{font-size:14.5px;line-height:1.6;white-space:pre-wrap;word-wrap:break-word}' +
    '.bot{align-self:flex-start;max-width:86%;background:#f1f4f6;border-radius:14px;border-bottom-left-radius:4px;padding:10px 14px}.bot b{font-weight:700}.bot a{color:' + cfg.color + ';text-decoration:underline;word-break:break-all}' +
    '.me{align-self:flex-end;max-width:82%;background:' + cfg.bubble + ';color:#fff;border-radius:14px;padding:11px 15px 7px;display:flex;flex-direction:column;gap:3px}' +
    '.me .t{align-self:flex-end;font-size:12px;opacity:.9}' +
    '.opts{align-self:flex-start;display:flex;flex-direction:column;gap:8px;width:86%}' +
    '.opt{text-align:left;border:1px solid ' + cfg.bubble + ';background:#fff;color:' + cfg.color + ';border-radius:12px;padding:10px 14px;min-height:44px;font-size:14px;font-weight:500;cursor:pointer}' +
    '.opt:hover{background:' + cfg.bubble + ';color:#fff}.opts.done .opt{opacity:.5;cursor:default;background:#fff;color:' + cfg.color + '}' +
    '.note{align-self:center;text-align:center;font-size:14px;color:#2b2f33;padding:0 8px}.note button{border:0;background:none;color:' + cfg.color + ';font-weight:600;cursor:pointer;text-decoration:underline;font-size:13px}' +
    '.err{align-self:flex-start;background:#fdecea;color:#a3271f;border-radius:10px;padding:8px 12px;font-size:13px}' +
    '.newc{align-self:center;width:74%;border:1px solid #e6e8eb;border-radius:14px;padding:14px 18px;display:flex;flex-direction:column;gap:4px;margin-top:auto}' +
    '.newc span{font-size:16px}.newc button{align-self:flex-start;border:0;background:none;padding:6px 0;font-size:11px;font-weight:700;letter-spacing:.06em;color:' + cfg.color + ';cursor:pointer}' +
    '.askf{align-self:flex-start;width:88%;border:1px solid #e6e8eb;border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:9px}' +
    '.askf label{display:block;font-size:12px;font-weight:500;color:#3d4550;margin-bottom:3px}.askf label i{font-weight:400;color:#6b7480;font-style:normal}' +
    '.askf input,.askf select,.askf textarea{width:100%;border:1px solid #d5d9de;border-radius:9px;padding:8px 10px;font-size:14px;background:#fff;color:#1b1f24;outline:none;font-family:inherit}' +
    '.askf textarea{min-height:64px;resize:vertical}.askf input:focus,.askf select:focus,.askf textarea:focus{border-color:' + cfg.color + '}' +
    '.askf .row{display:flex;gap:6px}.askf .row select{width:100px;flex:none}.askf .bad{border-color:#d93025}' +
    '.askf .chips{display:flex;flex-wrap:wrap;gap:6px}.askf .chip{border:1px solid #d5d9de;background:#fff;border-radius:999px;padding:6px 12px;font-size:13px;cursor:pointer;color:#1b1f24}' +
    '.askf .chip.on{background:' + cfg.bubble + ';border-color:' + cfg.bubble + ';color:#fff}' +
    '.askf .amsg{color:#a3271f;font-size:12px}.askf .asend{border:0;border-radius:20px;padding:9px;min-height:40px;background:' + grad + ';color:#fff;font-weight:500;cursor:pointer}' +
    '.askf.done{opacity:.6}.askf.done .asend{cursor:default}' +
    '.dots{align-self:flex-start;padding:4px 0;display:none}.dots.on{display:block}' +
    '.dots i{display:inline-block;width:7px;height:7px;margin:0 2px;border-radius:50%;background:#9aa3ad;animation:b 1s infinite}.dots i:nth-child(2){animation-delay:.15s}.dots i:nth-child(3){animation-delay:.3s}' +
    '@keyframes b{0%,80%,100%{opacity:.3;transform:translateY(0)}40%{opacity:1;transform:translateY(-3px)}}' +
    '.form{display:flex;gap:8px;align-items:flex-end;padding:10px 12px;border-top:1px solid #eef0f2;background:#fff}' +
    '.form textarea{flex:1;resize:none;border:1px solid #e1e4e8;border-radius:22px;padding:11px 15px;font-size:14px;line-height:1.4;max-height:110px;outline:none;font-family:inherit}.form textarea:focus{border-color:' + cfg.color + '}' +
    '.send{flex:none;width:44px;height:44px;border-radius:50%;border:0;background:' + grad + ';color:#fff;cursor:pointer;display:grid;place-items:center}.send:disabled{opacity:.5;cursor:default}' +
    '.details{align-self:flex-start;width:90%;border:1px solid #e6e8eb;border-radius:14px;padding:16px;display:none;flex-direction:column;gap:12px;background:#fff}.details.on{display:flex}' +
    '.details p{margin:0;font-size:14.5px;line-height:1.55}.details label{display:block;font-size:13px;font-weight:500;color:#3d4550;margin-bottom:5px}' +
    '.details input,.details select{width:100%;border:1px solid #d5d9de;border-radius:10px;padding:10px 12px;font-size:14px;background:#fff;color:#1b1f24;outline:none}.details input:focus,.details select:focus{border-color:' + cfg.color + '}' +
    '.details .row{display:flex;gap:6px}.details .row select{width:108px;flex:none}.details .bad{border-color:#d93025}.details .msg{color:#a3271f;font-size:12px;min-height:15px}' +
    '.details .go{border:0;border-radius:24px;padding:13px;min-height:46px;background:' + grad + ';color:#fff;font-weight:500;font-size:15px;cursor:pointer}.details .go:disabled{opacity:.6;cursor:default}' +
    '.details .fine{font-size:12px;color:#5f6670}' +
    '@media (max-width:480px){.panel{position:fixed;inset:0;width:100%;height:100%;max-height:none;max-width:none;border-radius:0;transform-origin:bottom center;transform:translateY(40px)}.panel.open{transform:none}}' +
    '</style>' +
    '<div class="panel" role="dialog" aria-label="' + esc(cfg.title) + '">' +
    '<div class="head">' + avatarHtml + '<b class="ttl">' + esc(cfg.title) + '</b>' +
    '<button class="end" type="button" title="End this chat">End chat</button>' +
    '<button class="min" type="button" aria-label="Minimise chat"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button></div>' +
    '<div class="details" aria-label="Your details"><p>' + esc(cfg.detailsTitle) + '</p>' +
    '<div><label for="wb-name">Name *</label><input id="wb-name" class="f-name" autocomplete="name" maxlength="80" placeholder="Your full name"></div>' +
    '<div><label for="wb-phone">Phone number *</label><div class="row"><select class="f-cc" aria-label="Country code">' +
    COUNTRIES.map(function (c) { return '<option value="' + c[0] + '"' + (c[0] === cfg.country ? ' selected' : '') + '>' + (c[1] ? c[1] + ' ' : '') + c[0] + '</option>'; }).join('') +
    '</select><input id="wb-phone" class="f-phone" type="tel" inputmode="tel" autocomplete="tel-national" maxlength="20" placeholder="12 345 6789"></div></div>' +
    '<div><label for="wb-email">Email address *</label><input id="wb-email" class="f-email" type="email" autocomplete="email" maxlength="120" placeholder="you@example.com"></div>' +
    '<div class="msg" role="alert"></div><button class="go" type="button">Start chat</button><div class="fine">' + esc(cfg.note) + '</div></div>' +
    '<div class="log" aria-live="polite"></div>' +
    '<div class="form"><textarea rows="1" maxlength="2000" aria-label="Your message" placeholder="' + esc(cfg.placeholder) + '"></textarea>' +
    '<button class="send" type="button" aria-label="Send"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/></svg></button></div>' +
    '</div>' +
    '<button class="btn" type="button" aria-label="Open chat" aria-expanded="false">' +
    '<svg class="ic-chat" width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22z"/><path d="M8 12h.01M12 12h.01M16 12h.01"/></svg>' +
    '<svg class="ic-x" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>';

  var panel = root.querySelector('.panel');
  var log = root.querySelector('.log');
  var details = root.querySelector('.details');
  var chatForm = root.querySelector('.form');
  var endBtn = root.querySelector('.end');
  var input = root.querySelector('.form textarea');
  var send = root.querySelector('.send');
  var dots = document.createElement('div');
  dots.className = 'dots';
  dots.setAttribute('aria-label', cfg.title + ' is typing');
  dots.innerHTML = '<i></i><i></i><i></i>';
  log.appendChild(dots);

  // ---------- [[ask: …]] forms from the bot ----------
  var ASK = /\[\[\s*ask\s*:\s*([\s\S]*?)\]\]/i;
  var TYPES = ['date', 'time', 'number', 'email', 'phone', 'long'];
  function parseField(raw) {
    var s = String(raw).trim();
    if (!s) return null;
    var m = /^(.*?)\s*\(([^)]*)\)\s*$/.exec(s);
    var f = { label: (m ? m[1] : s).trim().slice(0, 60), type: 'text', optional: false, choices: null };
    if (!f.label) return null;
    (m ? m[2] : '').split(',').forEach(function (x) {
      x = x.trim();
      var lo = x.toLowerCase();
      if (lo === 'optional') f.optional = true;
      else if (/^choices?\s*:/.test(lo)) {
        f.type = 'choice';
        f.choices = x.slice(x.indexOf(':') + 1).split('/').map(function (c) { return c.trim().slice(0, 40); }).filter(Boolean).slice(0, 8);
      } else if (TYPES.indexOf(lo) >= 0) f.type = lo;
      else if (lo === 'textarea') f.type = 'long';
    });
    if (f.type === 'choice' && !(f.choices && f.choices.length)) f.type = 'text';
    return f;
  }
  function parseAsk(text) {
    var m = ASK.exec(text);
    if (!m) return { text: text, fields: null };
    var fields = m[1].split(/;|\n/).map(parseField).filter(Boolean).slice(0, 8);
    return { text: text.replace(ASK, '').trim(), fields: fields.length ? fields : null };
  }
  function format(text) {
    return esc(text)
      .replace(/\*\*([^*\n][^*]*?)\*\*/g, '<b>$1</b>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, function (all, pre, url) {
        var clean = url.replace(/[.,!?;:]+$/, '');
        return pre + '<a href="' + clean + '" target="_blank" rel="noopener noreferrer">' + clean + '</a>' + url.slice(clean.length);
      });
  }

  var openForms = [];
  function closeForms() { openForms.forEach(function (f) { f.close(); }); openForms = []; }

  function askForm(fields) {
    var box = document.createElement('div');
    box.className = 'askf';
    var getters = [];
    fields.forEach(function (f, i) {
      var wrap = document.createElement('div');
      var id = 'wb-ask-' + Date.now().toString(36) + i;
      var lab = document.createElement('label');
      lab.setAttribute('for', id);
      lab.textContent = f.label + ' ';
      if (f.optional) { var it = document.createElement('i'); it.textContent = '(optional)'; lab.appendChild(it); } else lab.appendChild(document.createTextNode('*'));
      wrap.appendChild(lab);
      var el, cc = null, picked = '';
      if (f.type === 'choice') {
        el = document.createElement('div');
        el.className = 'chips';
        el.id = id;
        f.choices.forEach(function (c) {
          var b = document.createElement('button');
          b.type = 'button';
          b.className = 'chip';
          b.textContent = c;
          b.addEventListener('click', function () {
            if (box.classList.contains('done')) return;
            picked = picked === c ? '' : c;
            [].forEach.call(el.children, function (x) { x.classList.toggle('on', x.textContent === picked); });
          });
          el.appendChild(b);
        });
        wrap.appendChild(el);
      } else if (f.type === 'phone') {
        var row = document.createElement('div');
        row.className = 'row';
        cc = document.createElement('select');
        cc.setAttribute('aria-label', f.label + ' country code');
        var mine = profile && profile.countryCode ? profile.countryCode : cfg.country;
        COUNTRIES.forEach(function (c) {
          var op = document.createElement('option');
          op.value = c[0];
          op.textContent = (c[1] ? c[1] + ' ' : '') + c[0];
          if (c[0] === mine) op.selected = true;
          cc.appendChild(op);
        });
        el = document.createElement('input');
        el.type = 'tel';
        el.inputMode = 'tel';
        el.maxLength = 20;
        el.id = id;
        if (profile && profile.phoneNumber && /phone|mobile|whatsapp/i.test(f.label)) el.value = profile.phoneNumber;
        row.appendChild(cc);
        row.appendChild(el);
        wrap.appendChild(row);
      } else {
        el = document.createElement(f.type === 'long' ? 'textarea' : 'input');
        if (f.type !== 'long') el.type = { date: 'date', time: 'time', number: 'number', email: 'email' }[f.type] || 'text';
        if (f.type === 'number') { el.min = '0'; el.inputMode = 'numeric'; }
        if (f.type === 'email' && profile && /email/i.test(f.label)) el.value = profile.email || '';
        if (f.type === 'text' && profile && /^(full )?name$/i.test(f.label)) el.value = profile.name || '';
        el.maxLength = f.type === 'long' ? 1000 : 200;
        el.id = id;
        wrap.appendChild(el);
      }
      getters.push(function () {
        var v;
        if (f.type === 'choice') v = picked;
        else if (f.type === 'phone') { var d = el.value.replace(/[^0-9]/g, '').replace(/^0+/, ''); v = d ? cc.value + d : ''; }
        else v = el.value.trim();
        var digits = v.replace(/[^0-9]/g, '').length;
        var ok = f.optional && !v ? true : !!v && (f.type !== 'email' || /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) && (f.type !== 'phone' || (digits >= 8 && digits <= 16));
        if (el.classList) el.classList.toggle('bad', !ok);
        return { ok: ok, label: f.label, value: v };
      });
      box.appendChild(wrap);
    });
    var msg = document.createElement('div');
    msg.className = 'amsg';
    msg.setAttribute('role', 'alert');
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'asend';
    btn.textContent = 'Send';
    box.appendChild(msg);
    box.appendChild(btn);
    var form = { close: function () { box.classList.add('done'); [].forEach.call(box.querySelectorAll('input,select,textarea,button'), function (x) { x.disabled = true; }); } };
    btn.addEventListener('click', function () {
      if (busy || box.classList.contains('done')) return;
      var vals = getters.map(function (g) { return g(); });
      var bad = vals.filter(function (v) { return !v.ok; });
      if (bad.length) { msg.textContent = 'Please fill in: ' + bad.map(function (b) { return b.label; }).join(', ') + '.'; return; }
      msg.textContent = '';
      var text = vals.filter(function (v) { return v.value; }).map(function (v) { return v.label + ': ' + v.value; }).join('\n') || '(no details)';
      if (cfg.broken) { add('err', 'This chat box is not set up yet: the webhook URL is missing.', false); return; }
      add('me', text, true);
      touch();
      call({ action: 'message', message: text }, null);
    });
    box.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT') { e.preventDefault(); btn.click(); }
    });
    openForms.push(form);
    return box;
  }

  // ---------- messages ----------
  function timeLabel(at) {
    var d = new Date(at || Date.now());
    try {
      return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(' AM', ' am').replace(' PM', ' pm');
    } catch (e) { return d.toLocaleString(); }
  }

  /** kind: 'bot' (plain text), 'me' (bubble with time), 'note' (centred line), 'err'. */
  function add(kind, text, save, at) {
    at = at || Date.now();
    var el = document.createElement('div');
    el.className = kind === 'note' ? 'note' : 'm ' + kind;
    var ask = kind === 'bot' ? parseAsk(String(text)) : null;
    if (kind === 'me') closeForms();
    if (ask) el.innerHTML = format(ask.text || 'Please fill in:');
    else if (kind === 'me') {
      var span = document.createElement('span');
      span.textContent = text;
      var t = document.createElement('span');
      t.className = 't';
      t.textContent = timeLabel(at);
      el.appendChild(span);
      el.appendChild(t);
    } else el.textContent = text;
    log.insertBefore(el, dots);
    if (ask && ask.fields) log.insertBefore(askForm(ask.fields), dots);
    log.scrollTop = log.scrollHeight;
    if (save) {
      history.push({ k: kind, t: text, a: at });
      history = history.slice(-40);
      local.setItem(KEY + ':log', JSON.stringify(history));
      endBtn.classList.add('on');
    }
  }

  function touch() {
    lastActive = Date.now();
    local.setItem(KEY + ':at', String(lastActive));
  }

  var needDetails = cfg.askDetails && !(profile && profile.name && profile.phone && profile.email);
  var ended = false;

  function clearLog() { while (log.firstChild !== dots) log.removeChild(log.firstChild); }
  function showChat() { details.classList.remove('on'); log.style.display = ''; chatForm.style.display = ''; }
  // The details form sits in the chat, under the message the visitor wants to send.
  function showDetails() {
    details.classList.add('on');
    log.insertBefore(details, dots);
    chatForm.style.display = 'none';
    log.scrollTop = log.scrollHeight;
    setTimeout(function () { fName.focus(); }, 50);
  }
  var pending = '';   // what the visitor asked before giving their details

  /** The welcome message and the tap-able options. */
  function welcome() {
    add('bot', profile && profile.name ? cfg.welcome.replace(/^Hi!?/, 'Hi ' + profile.name + '!') : cfg.welcome, false);
    if (!cfg.options.length) return;
    var box = document.createElement('div');
    box.className = 'opts';
    cfg.options.forEach(function (text) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'opt';
      b.textContent = text;
      b.addEventListener('click', function () {
        if (busy || ended || box.classList.contains('done')) return;
        box.classList.add('done');
        [].forEach.call(box.children, function (x) { x.disabled = true; });
        ask(text);
      });
      box.appendChild(b);
    });
    log.insertBefore(box, dots);
  }

  /** Send a question; first ask for the visitor's details if we do not have them yet. */
  function ask(text) {
    if (cfg.broken) { add('err', 'This chat box is not set up yet: the webhook URL is missing.', false); return; }
    add('me', text, true);
    touch();
    if (needDetails) { pending = text; showDetails(); return; }
    call({ action: 'message', message: text }, null);
  }

  function startView() {
    ended = false;
    clearLog();
    details.classList.remove('on');
    showChat();
    if (!history.length) welcome();
    history.forEach(function (h) { add(h.k, h.t, false, h.a); });
    if (needDetails && history.length) { pending = ''; showDetails(); }
    endBtn.classList.toggle('on', history.length > 0);
  }

  // The ended screen: the old messages stay visible, then "Your chat has ended" and the new-chat card.
  function showEnded(reason) {
    ended = true;
    chatForm.style.display = 'none';
    endBtn.classList.remove('on');
    if (reason) add('note', reason, false);
    add('note', cfg.endedText, false);
    var card = document.createElement('div');
    card.className = 'newc';
    card.innerHTML = '<span>' + esc(cfg.newChatText) + '</span><button type="button">CLICK HERE</button>';
    card.querySelector('button').addEventListener('click', function () { startView(); toggle(true); });
    log.insertBefore(card, dots);
    log.scrollTop = log.scrollHeight;
  }

  startView();

  // ---------- details form ----------
  var fName = root.querySelector('.f-name'), fCc = root.querySelector('.f-cc'), fPhone = root.querySelector('.f-phone'), fEmail = root.querySelector('.f-email');
  var fMsg = root.querySelector('.details .msg'), go = root.querySelector('.go');

  function check() {
    var bad = [];
    var name = fName.value.trim().replace(/\s+/g, ' ');
    var digits = fPhone.value.replace(/[^0-9]/g, '').replace(/^0+/, '');
    var email = fEmail.value.trim();
    var emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
    fName.classList.toggle('bad', name.length < 2);
    fPhone.classList.toggle('bad', digits.length < 6 || digits.length > 14);
    fEmail.classList.toggle('bad', !emailOk);
    if (name.length < 2) bad.push('your name');
    if (digits.length < 6 || digits.length > 14) bad.push('a valid phone number');
    if (!emailOk) bad.push('a valid email address');
    fMsg.textContent = bad.length ? 'Please enter ' + bad.join(', ') + '.' : '';
    return bad.length ? null : { name: name, countryCode: fCc.value, phoneNumber: digits, phone: fCc.value + digits, phoneKey: fCc.value.replace(/[^0-9]/g, '') + digits, email: email };
  }
  [fName, fPhone, fEmail].forEach(function (el) {
    el.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); startChat(); } });
  });
  go.addEventListener('click', startChat);

  function startChat() {
    var p = check();
    if (!p || busy) return;
    if (cfg.broken) { fMsg.textContent = 'This chat box is not set up yet: the webhook URL is missing.'; return; }
    profile = p;
    local.setItem(KEY + ':profile', JSON.stringify(p));
    needDetails = false;
    showChat();
    touch();
    var text = pending;
    pending = '';
    if (text) call({ action: 'message', message: text }, null);
    else add('bot', 'Thank you, ' + p.name + '! How can we help you today?', true);
  }

  // ---------- open / close / idle / end ----------
  function toggle(open) {
    panel.classList.toggle('open', open);
    var b = root.querySelector('.btn');
    b.classList.toggle('open', open);
    b.setAttribute('aria-expanded', open ? 'true' : 'false');
    b.setAttribute('aria-label', open ? 'Close chat' : 'Open chat');
    if (open) {
      checkIdle();
      setTimeout(function () { if (details.classList.contains('on')) fName.focus(); else if (!ended) input.focus(); }, 50);
    }
  }
  function checkIdle() {
    if (needDetails || ended || busy || !history.length || cfg.idleMinutes <= 0) return;
    if (lastActive && Date.now() - lastActive > cfg.idleMinutes * 60000) endChat(cfg.idleText);
  }
  setInterval(checkIdle, 20000);
  endBtn.addEventListener('click', function () { endChat(''); });

  function endChat(reason) {
    if (busy) return;
    var old = sessionId;
    if (!cfg.broken) post(JSON.stringify(payloadFor({ action: 'end' }, old)), null).catch(function () {});
    closeForms();
    sessionId = newSessionId();
    history = [];
    profile = null;
    ['log', 'profile', 'at'].forEach(function (k) { local.removeItem(KEY + ':' + k); });
    lastActive = 0;
    needDetails = cfg.askDetails;
    [fName, fPhone, fEmail].forEach(function (el) { el.value = ''; el.classList.remove('bad'); });
    fMsg.textContent = '';
    showEnded(reason);
  }

  root.querySelector('.btn').addEventListener('click', function () { toggle(!panel.classList.contains('open')); });
  root.querySelector('.min').addEventListener('click', function () { toggle(false); });
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
  send.addEventListener('click', submit);

  // ---------- talking to the workflow ----------
  var busy = false;
  function payloadFor(extra, id) {
    var p = { sessionId: id || sessionId, page: location.href, title: document.title };
    if (profile) p.profile = profile;
    for (var k in extra) p[k] = extra[k];
    return p;
  }
  function post(body, signal) {
    function send1(url) {
      return fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain;charset=UTF-8' }, body: body, keepalive: !signal, signal: signal || undefined });
    }
    var alt = cfg.webhook.indexOf('/api/hooks/') < 0 ? cfg.webhook.replace('/hooks/', '/api/hooks/') : null;
    return send1(cfg.webhook).then(function (res) { return alt && res.status === 405 ? send1(alt) : res; }, function (err) { if (alt) return send1(alt); throw err; });
  }
  function submit() {
    var text = input.value.trim();
    if (!text || busy || ended) return;
    if (cfg.broken) { add('err', 'This chat box is not set up yet: the webhook URL is missing.', false); return; }
    input.value = '';
    ask(text);
  }
  function call(extra, fallback) {
    busy = true;
    send.disabled = true;
    go.disabled = true;
    dots.classList.add('on');
    log.scrollTop = log.scrollHeight;
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, 60000);
    post(JSON.stringify(payloadFor(extra)), ctrl ? ctrl.signal : null)
      .then(function (res) {
        var type = res.headers.get('content-type') || '';
        return (type.indexOf('json') >= 0 ? res.json() : res.text()).then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
      })
      .then(function (r) {
        var d = r.data;
        var reply = typeof d === 'string' ? d : d && (d.reply || d.output || d.message || d.text);
        if (r.ok && r.status !== 202 && reply) add('bot', String(reply), true);
        else if (fallback) add('bot', fallback, true);
        else if (r.status >= 400 && d && typeof d === 'object' && d.error) add('err', String(d.error), false);
        else add('err', r.status === 202 ? 'Sorry, that took too long. Please try again in a moment.' : 'Sorry, something went wrong. Please try again.', false);
      })
      .catch(function () {
        if (fallback) add('bot', fallback, true);
        else add('err', 'Sorry, we could not reach the chat. Check your connection and try again.', false);
      })
      .then(function () {
        clearTimeout(timer);
        dots.classList.remove('on');
        busy = false;
        send.disabled = false;
        go.disabled = false;
        touch();
        if (!ended) input.focus();
      });
  }
})();
