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
    endedText: opt('endedText', 'Chat ended'),
    idleText: opt('idleText', 'This chat closed after a few quiet minutes.'),
    newChatText: opt('newChatText', 'Start new chat'),
    subtitle: opt('subtitle', 'Online now'),
    emailRequired: /^(true|1|yes)$/i.test(opt('emailRequired', 'false')),
    emergency: opt('emergency', ''),
    note: opt('note', 'We use these details only to help you.'),
    // 16 Dec 2026 (Shortzy): 'pills' shows the bot's tap answers as small round buttons in a row; 'buttons' (default) stacks them.
    choiceStyle: opt('choiceStyle', 'buttons') === 'pills' ? 'pills' : 'buttons',
    // 16 Dec 2026: true = the first welcome option is filled in (the main action, e.g. "Find a place to stay").
    primaryOption: /^(true|1|yes)$/i.test(opt('primaryOption', 'false')),
    // 16 Dec 2026: 'cool' = white chat with grey-blue lines and grey bot bubbles (Shortzy); 'warm' (default) = Willow's cream look.
    tone: opt('tone', 'warm') === 'cool' ? 'cool' : 'warm',
    // 18 Dec 2026: the line on the "Chat ended" screen, and the hint beside "Phone number" in the details form.
    endedNote: opt('endedNote', 'Thanks for chatting with Widebed!'),
    phoneHint: o.phoneHint === undefined || o.phoneHint === null ? '(the one on your booking)' : String(o.phoneHint).slice(0, 60),
    // 16 Dec 2026: true = each message also carries the last 30 messages of this chat (transcript), so a lead can keep the conversation.
    sendTranscript: /^(true|1|yes)$/i.test(opt('sendTranscript', 'false')),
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
    '.head{height:76px;gap:12px;padding:0 8px 0 14px}' +
    '.av{width:48px;height:48px;border-radius:50%;background:#fff;border:2px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.15);object-fit:cover;flex:none}' +
    '.av-t{display:grid;place-items:center;font-weight:700;font-size:22px;color:' + cfg.color + '}' +
    '.who{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}.ttl{font-size:18px;font-weight:700;line-height:1.2}' +
    '.sub{display:flex;align-items:center;gap:6px;font-size:12px;opacity:.95;white-space:nowrap;overflow:hidden}.sub i{width:8px;height:8px;border-radius:50%;background:#86efac;box-shadow:0 0 0 2px rgba(255,255,255,.35);flex:none}' +
    '.end{display:none;background:rgba(255,255,255,.18);border:1px solid rgba(255,255,255,.55);color:#fff;border-radius:999px;padding:0 12px;height:34px;font-size:12.5px;font-weight:600;cursor:pointer;flex:none}.end.on{display:inline-block}.end:hover{background:rgba(255,255,255,.3)}' +
    '.min{width:44px;height:44px;border:0;background:none;color:#fff;cursor:pointer;display:grid;place-items:center;flex:none;border-radius:50%}.min:hover{background:rgba(255,255,255,.15)}' +
    '.log{flex:1;overflow-y:auto;padding:16px 16px 12px;display:flex;flex-direction:column;gap:12px;background:#fffaf6;scrollbar-width:thin;scrollbar-color:#ecdccf transparent}' +
    '.log::-webkit-scrollbar{width:6px}.log::-webkit-scrollbar-thumb{background:#ecdccf;border-radius:3px}.log::-webkit-scrollbar-track{background:transparent}' +
    '.m{font-size:14.5px;line-height:1.55;white-space:pre-wrap;word-wrap:break-word;animation:pop .25s ease both}' +
    '@keyframes pop{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}@media (prefers-reduced-motion:reduce){.m{animation:none}}' +
    '.bot{align-self:flex-start;max-width:86%;background:#fff;border:1px solid #f0e4da;border-radius:16px;border-bottom-left-radius:5px;padding:10px 14px;box-shadow:0 1px 2px rgba(60,30,10,.04)}.bot b{font-weight:700}.bot a{color:' + cfg.color + ';text-decoration:underline;word-break:break-all}' +
    '.emg{flex:none;text-align:center;font-size:11.5px;color:#6b5e55;padding:0 12px 8px;background:#fff}.emg b{color:#b42318}' +
    '.endc{margin:auto 0;align-self:stretch;display:flex;flex-direction:column;align-items:center;text-align:center;gap:10px;padding:16px 8px}' +
    '.endc .ok{width:64px;height:64px;border-radius:50%;background:#fff0e5;color:' + cfg.color + ';display:grid;place-items:center}' +
    '.endc h3{margin:4px 0 0;font-size:20px;font-weight:700;color:#1f1a17}.endc p{margin:0;font-size:14px;line-height:1.5;color:#6b5e55;max-width:260px}' +
    '.endc .go2{margin-top:10px;width:100%;border:0;border-radius:14px;min-height:48px;background:' + grad + ';color:#fff;font-weight:700;font-size:15px;cursor:pointer}' +
    '.endc .alt{border:0;background:none;color:#6b5e55;font-size:13px;text-decoration:underline;cursor:pointer;min-height:36px}' +
    '.me{align-self:flex-end;max-width:82%;background:' + cfg.bubble + ';color:#fff;border-radius:14px;padding:11px 15px 7px;display:flex;flex-direction:column;gap:3px}' +
    '.me .t{align-self:flex-end;font-size:12px;opacity:.9}' +
    '.opts{align-self:flex-start;display:flex;flex-direction:column;gap:8px;width:86%}' +
    '.opt{text-align:left;border:1px solid ' + cfg.bubble + ';background:#fff;color:' + cfg.color + ';border-radius:12px;padding:10px 14px;min-height:44px;font-size:14px;font-weight:500;cursor:pointer}' +
    '.opt:hover{background:' + cfg.bubble + ';color:#fff}.opt.main{background:' + cfg.color + ';border-color:' + cfg.color + ';color:#fff}.opts.done .opt{opacity:.5;cursor:default;background:#fff;color:' + cfg.color + '}' +
    '.opts.pills{flex-direction:row;flex-wrap:wrap;gap:6px;width:auto;max-width:92%}.opts.pills .opt{border-radius:999px;padding:6px 13px;min-height:40px;font-size:13px}' +
    '.note{align-self:center;text-align:center;font-size:14px;color:#2b2f33;padding:0 8px}.note button{border:0;background:none;color:' + cfg.color + ';font-weight:600;cursor:pointer;text-decoration:underline;font-size:13px}' +
    '.err{align-self:flex-start;background:#fdecea;color:#a3271f;border-radius:10px;padding:8px 12px;font-size:13px}' +
    '.newc{align-self:center;width:74%;border:1px solid #e6e8eb;border-radius:14px;padding:14px 18px;display:flex;flex-direction:column;gap:4px;margin-top:auto}' +
    '.newc span{font-size:16px}.newc button{align-self:flex-start;border:0;background:none;padding:6px 0;font-size:11px;font-weight:700;letter-spacing:.06em;color:' + cfg.color + ';cursor:pointer}' +
    '.places{flex:none;align-self:stretch;display:flex;gap:10px;overflow-x:auto;padding:2px 2px 8px;scroll-snap-type:x mandatory;scrollbar-width:thin;animation:pop .25s ease both}' +
    '.pc{flex:0 0 220px;scroll-snap-align:start;background:#fff;border:1px solid #f0e4da;border-radius:14px;overflow:hidden;text-decoration:none;color:#1f1a17;display:flex;flex-direction:column;box-shadow:0 2px 8px rgba(60,30,10,.06);transition:transform .15s}.pc:hover{transform:translateY(-2px)}' +
    '.pc .nopic{display:grid;place-items:center;height:132px;padding:0;background:' + cfg.bubble + ';color:#fff;font-size:15px;font-weight:700;opacity:.85}.places.one .pc{flex-basis:100%}.pc img{width:100%;height:132px;object-fit:cover;display:block;background:#f3ebe4}' +
    '.pc b{font-size:13.5px;line-height:1.35;padding:9px 11px 0}.pc span{font-size:12px;color:#6b5e55;padding:3px 11px 0}' +
    '.pc i{font-style:normal;font-size:12.5px;font-weight:700;color:' + cfg.color + ';padding:8px 11px 10px;margin-top:auto}' +
    '.pc .pr{color:#1f1a17;font-size:12.5px;padding:2px 11px 0}.pc .ft{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:auto;padding:8px 11px 10px}.pc .ft i{padding:0;margin:0}.pc .ft small{font-size:11px;color:#6b5e55;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.askf{align-self:flex-start;width:88%;border:1px solid #e6e8eb;border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:9px}' +
    '.askf label{display:block;font-size:12px;font-weight:500;color:#3d4550;margin-bottom:3px}.askf label i{font-weight:400;color:#6b7480;font-style:normal}' +
    '.askf input,.askf select,.askf textarea{width:100%;border:1px solid #d5d9de;border-radius:9px;padding:8px 10px;font-size:14px;background:#fff;color:#1b1f24;outline:none;font-family:inherit}' +
    '.askf textarea{min-height:64px;resize:vertical}.askf input:focus,.askf select:focus,.askf textarea:focus{border-color:' + cfg.color + '}' +
    '.askf .row{display:flex;gap:6px}.askf .row select{width:100px;flex:none}.askf .bad{border-color:#d93025}' +
    '.askf .chips{display:flex;flex-wrap:wrap;gap:6px}.askf .chip{border:1px solid #d5d9de;background:#fff;border-radius:999px;padding:6px 12px;font-size:13px;cursor:pointer;color:#1b1f24}' +
    '.askf .chip.on{background:' + cfg.bubble + ';border-color:' + cfg.bubble + ';color:#fff}' +
    '.askf .amsg{color:#a3271f;font-size:12px}.askf .asend{border:0;border-radius:20px;padding:9px;min-height:40px;background:' + grad + ';color:#fff;font-weight:500;cursor:pointer}' +
    '.askf.done{opacity:.6}.askf.done .asend{cursor:default}' +
    '.dots{align-self:flex-start;padding:12px 14px;display:none;background:#fff;border:1px solid #f0e4da;border-radius:16px;border-bottom-left-radius:5px}.dots.on{display:block}' +
    '.dots i{display:inline-block;width:7px;height:7px;margin:0 2px;border-radius:50%;background:' + cfg.color + ';animation:b 1s infinite}.dots i:nth-child(2){animation-delay:.15s}.dots i:nth-child(3){animation-delay:.3s}' +
    '@keyframes b{0%,80%,100%{opacity:.3;transform:translateY(0)}40%{opacity:1;transform:translateY(-3px)}}' +
    '.form{display:flex;gap:8px;align-items:flex-end;padding:10px 12px;border-top:1px solid #eef0f2;background:#fff}' +
    '.form textarea{flex:1;resize:none;border:1px solid #e1e4e8;border-radius:22px;padding:11px 15px;font-size:14px;line-height:1.4;max-height:110px;outline:none;font-family:inherit}.form textarea:focus{border-color:' + cfg.color + '}' +
    '.send{flex:none;width:44px;height:44px;border-radius:50%;border:0;background:' + grad + ';color:#fff;cursor:pointer;display:grid;place-items:center}.send:disabled{opacity:.5;cursor:default}' +
    '.details{align-self:stretch;width:100%;border:0;padding:0;display:none;flex-direction:column;gap:8px;background:transparent;animation:pop .25s ease both}.details.on{display:flex}' +
    '.details p{align-self:flex-start;max-width:86%;margin:0;font-size:14.5px;line-height:1.55;background:#fff;border:1px solid #f0e4da;border-radius:16px;border-bottom-left-radius:5px;padding:10px 14px;box-shadow:0 1px 2px rgba(60,30,10,.04)}' +
    '.dcard{background:#fff;border:1px solid #f0e4da;border-radius:16px;padding:14px 14px 12px;display:flex;flex-direction:column;gap:12px;box-shadow:0 4px 14px rgba(60,30,10,.06)}' +
    '.dhead{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:700;color:#1f1a17;padding-bottom:10px;border-bottom:1px solid #f5ece4}.dhead svg{color:' + cfg.color + ';flex:none}' +
    '.details label{display:block;font-size:13px;font-weight:500;color:#3d4550;margin-bottom:5px}' +
    '.details input,.details select{width:100%;border:1px solid #d5d9de;border-radius:10px;padding:10px 12px;font-size:14px;background:#fff;color:#1b1f24;outline:none}.details input:focus,.details select:focus{border-color:' + cfg.color + '}' +
    '.details .row{display:flex;gap:6px}.details .row select{width:108px;flex:none}.details .bad{border-color:#d93025}.details .msg{color:#a3271f;font-size:12px}.details .msg:empty{display:none}' +
    '.details .go{border:0;border-radius:24px;padding:13px;min-height:46px;background:' + grad + ';color:#fff;font-weight:500;font-size:15px;cursor:pointer}.details .go:disabled{opacity:.6;cursor:default}' +
    '.details .fine{font-size:12px;color:#5f6670}' +
    '@media (max-width:480px){.btn.open{display:none}.panel{position:fixed;inset:0;width:100%;height:100%;max-height:none;max-width:none;border-radius:0;transform-origin:bottom center;transform:translateY(40px)}.panel.open{transform:none}}' +
    '</style>' +
    '<div class="panel" role="dialog" aria-label="' + esc(cfg.title) + '">' +
    '<div class="head">' + avatarHtml + '<div class="who"><b class="ttl">' + esc(cfg.title) + '</b>' +
    (cfg.subtitle ? '<span class="sub"><i aria-hidden="true"></i>' + esc(cfg.subtitle) + '</span>' : '') + '</div>' +
    '<button class="end" type="button" title="End this chat">End chat</button>' +
    '<button class="min" type="button" aria-label="Minimise chat"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button></div>' +
    '<div class="details" aria-label="Your details"><p>' + esc(cfg.detailsTitle) + '</p><div class="dcard">' +
    '<div class="dhead"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>Your details</div>' +
    '<div><label for="wb-name">Name *</label><input id="wb-name" class="f-name" autocomplete="name" maxlength="80" placeholder="Your full name"></div>' +
    '<div><label for="wb-phone">Phone number *' + (cfg.phoneHint ? ' <span style="font-weight:400;color:#6b7480">' + esc(cfg.phoneHint) + '</span>' : '') + '</label><div class="row"><select class="f-cc" aria-label="Country code">' +
    COUNTRIES.map(function (c) { return '<option value="' + c[0] + '"' + (c[0] === cfg.country ? ' selected' : '') + '>' + (c[1] ? c[1] + ' ' : '') + c[0] + '</option>'; }).join('') +
    '</select><input id="wb-phone" class="f-phone" type="tel" inputmode="tel" autocomplete="tel-national" maxlength="20" placeholder="12 345 6789"></div></div>' +
    '<div><label for="wb-email">Email address ' + (cfg.emailRequired ? '*' : '<span style="font-weight:400;color:#6b7480">(optional)</span>') + '</label><input id="wb-email" class="f-email" type="email" autocomplete="email" maxlength="120" placeholder="you@example.com"></div>' +
    '<div class="msg" role="alert"></div><button class="go" type="button">Start chat</button><div class="fine">' + esc(cfg.note) + '</div></div></div>' +
    '<div class="log" aria-live="polite"></div>' +
    '<div class="form"><textarea rows="1" maxlength="2000" aria-label="Your message" placeholder="' + esc(cfg.placeholder) + '"></textarea>' +
    '<button class="send" type="button" aria-label="Send"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/></svg></button></div>' +
    (cfg.emergency ? '<div class="emg">' + esc(cfg.emergency).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>') + '</div>' : '') +
    '</div>' +
    '<button class="btn" type="button" aria-label="Open chat" aria-expanded="false">' +
    '<svg class="ic-chat" width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22z"/><path d="M8 12h.01M12 12h.01M16 12h.01"/></svg>' +
    '<svg class="ic-x" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>';

  // The 'cool' tone swaps the warm cream colours for white and grey-blue.
  if (cfg.tone === 'cool') {
    var css = root.querySelector('style');
    var COOL = [['.bot{align-self:flex-start;max-width:86%;background:#fff;border:1px solid #f0e4da', '.bot{align-self:flex-start;max-width:86%;background:#f1f4f6;border:1px solid #f1f4f6'],
      ['#fffaf6', '#ffffff'], ['#f0e4da', '#e3ebed'], ['#ecdccf', '#d5e0e2'], ['#f5ece4', '#edf2f3'], ['#6b5e55', '#55686c'],
      ['#1f1a17', '#17262a'], ['#fff0e5', '#e0f4f4'], ['#f3ebe4', '#e8f0f1'], ['rgba(60,30,10,', 'rgba(10,60,60,']];
    if (css) css.textContent = COOL.reduce(function (t, r) { return t.split(r[0]).join(r[1]); }, css.textContent);
  }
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
  function todayIso() { var t = new Date(); return t.getFullYear() + '-' + ('0' + (t.getMonth() + 1)).slice(-2) + '-' + ('0' + t.getDate()).slice(-2); }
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

  // ---------- a reply the AI wrapped in JSON ({"reply": "...", "ask": "..."}) becomes a normal message ----------
  function unJson(text) {
    var s = String(text).trim();
    if (s.charAt(0) !== '{' || s.charAt(s.length - 1) !== '}') return text;
    var o;
    try { o = JSON.parse(s); } catch (e) { return text; }
    if (!o || typeof o !== 'object') return text;
    var main = [o.reply, o.answer, o.say, o.message, o.text].filter(function (x) { return typeof x === 'string' && x.trim(); })[0] || '';
    var ask = typeof o.ask === 'string' ? o.ask.trim().replace(/^\[\[\s*/, '').replace(/\]\]$/, '').replace(/^ask\s*:\s*/i, '') : '';
    if (ask && /[;(]/.test(ask) && main.indexOf('[[ask') < 0) main += '\n[[ask: ' + ask + ']]';   // a list of boxes: show the form
    else if (ask && !main) main = ask;                                                                // just a question: show it as text
    return main || text;
  }

  // ---------- [[place: Name | Photo | Link | Area]] photo cards from the bot ----------
  var PLACE = /\[\[\s*place\s*:\s*([^\]]+?)\]\]/gi;
  // Only photos and links from these websites are shown.
  // 16 Dec 2026: klshortstay.com.my too (Shortzy links each card to the website the visitor is on).
  var PLACE_OK = /^https:\/\/(www\.)?(kl)?shortstay\.com\.my\//i;
  function parsePlaces(text) {
    var list = [];
    var rest = String(text).replace(PLACE, function (all, inner) {
      var p = inner.split('|').map(function (s) { return s.trim(); });
      // 18 Dec 2026: the photo is the first part that is a web address, so a name that contains "|" still works.
      var at = -1;
      for (var i = 1; i < p.length - 1; i++) if (PLACE_OK.test(p[i]) && PLACE_OK.test(p[i + 1])) { at = i; break; }
      if (at > 0) {
        var nm = p.slice(0, at).join(' | ');
        if (nm) list.push({ name: nm.slice(0, 90), img: p[at], url: p[at + 1], area: (p[at + 2] || '').slice(0, 60), price: (p[at + 3] || '').slice(0, 60) });
      }
      return '';
    });
    // Hide any other [[…]] note the AI wrote by mistake (e.g. [[lookup: …]]); only [[ask: …]] stays.
    rest = rest.replace(/\[\[(?!\s*ask\s*:)[^\]]*\]\]/gi, '');
    return { text: rest.replace(/\n{3,}/g, '\n\n').trim(), places: list.slice(0, 4) };
  }
  function placeCards(places) {
    var box = document.createElement('div');
    box.className = 'places' + (places.length === 1 ? ' one' : '');
    places.forEach(function (pl) {
      var a = document.createElement('a');
      a.className = 'pc';
      a.href = pl.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      var img = document.createElement('img');
      img.src = pl.img;
      img.alt = pl.name;
      img.loading = 'lazy';
      // 18 Dec 2026: a photo that doesn't load (a wrong photo address) leaves the card and its link; a plain tile shows instead.
      img.addEventListener('error', function () {
        var tile = document.createElement('span');
        tile.className = 'nopic';
        tile.textContent = cfg.title;
        if (img.parentNode) img.parentNode.replaceChild(tile, img);
      });
      img.addEventListener('load', function () { log.scrollTop = log.scrollHeight; });
      var b = document.createElement('b');
      b.textContent = pl.name;
      a.appendChild(img);
      a.appendChild(b);
      if (pl.area) { var s = document.createElement('span'); s.textContent = pl.area; a.appendChild(s); }
      // 16 Dec 2026: an optional 5th part is the price line ("from RM 160 / night").
      if (pl.price) { var pr = document.createElement('span'); pr.className = 'pr'; pr.textContent = pl.price; a.appendChild(pr); }
      var go = document.createElement('i');
      go.textContent = 'View & book →';
      // The footer also names the website the card opens, e.g. klshortstay.com.my.
      var host = '';
      try { host = new URL(pl.url).hostname.replace(/^www\./, ''); } catch (e) { host = ''; }
      if (host) {
        var ft = document.createElement('span');
        ft.className = 'ft';
        var hs = document.createElement('small');
        hs.textContent = host;
        ft.appendChild(go);
        ft.appendChild(hs);
        a.appendChild(ft);
      } else a.appendChild(go);
      box.appendChild(a);
    });
    return box;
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
        // 18 Dec 2026: a required date (e.g. the search form's check-in) can't be in the past.
        if (f.type === 'date' && !f.optional) el.min = todayIso();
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
        if (ok && v && f.type === 'date' && !f.optional && v < todayIso()) ok = false;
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
    if (kind === 'bot') text = unJson(text);
    var pl = kind === 'bot' ? parsePlaces(text) : null;
    var ask = pl ? parseAsk(pl.text) : null;
    if (kind === 'me') closeForms();
    if (ask) el.innerHTML = format(ask.text || (ask.fields ? 'Please fill in:' : ''));
    else if (kind === 'me') {
      var span = document.createElement('span');
      span.textContent = text;
      var t = document.createElement('span');
      t.className = 't';
      t.textContent = timeLabel(at);
      el.appendChild(span);
      el.appendChild(t);
    } else el.textContent = text;
    if (!ask || ask.text || ask.fields) log.insertBefore(el, dots);
    if (pl && pl.places.length) log.insertBefore(placeCards(pl.places), dots);
    if (ask && ask.fields) {
      var one = ask.fields.length === 1 && ask.fields[0].type === 'choice' ? ask.fields[0] : null;
      // A single choice (e.g. the "How can I help?" menu) shows as tap-to-answer buttons, not a form.
      // A choice labelled "Next" sends just the tapped text (e.g. "Find a place to stay"); others send "Label: choice".
      log.insertBefore(one ? choiceButtons(one.choices, function (c) { return /^next$/i.test(one.label) ? c : one.label + ': ' + c; }, cfg.choiceStyle === 'pills') : askForm(ask.fields), dots);
    }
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

  function hasProfile() { return !!(profile && profile.name && profile.phone && (profile.email || !cfg.emailRequired)); }
  var needDetails = cfg.askDetails && !hasProfile();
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

  /** Tap-able answer buttons; toText turns the tapped choice into the message that is sent. */
  function choiceButtons(choices, toText, pills, mainFirst) {
    choices = choices.filter(function (c) { return !/^view\s*(&|and)?\s*book$/i.test(String(c).trim()); });
    var box = document.createElement('div');
    box.className = 'opts' + (pills ? ' pills' : '');
    choices.forEach(function (text, i) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'opt' + (mainFirst && i === 0 ? ' main' : '');
      b.textContent = text;
      b.addEventListener('click', function () {
        if (busy || ended || box.classList.contains('done')) return;
        box.classList.add('done');
        [].forEach.call(box.children, function (x) { x.disabled = true; });
        ask(toText ? toText(text) : text);
      });
      box.appendChild(b);
    });
    return box;
  }

  /** The welcome message and the tap-able options. */
  function welcome() {
    add('bot', profile && profile.name ? cfg.welcome.replace(/^Hi!?/, 'Hi ' + profile.name + '!') : cfg.welcome, false);
    if (!cfg.options.length) return;
    log.insertBefore(choiceButtons(cfg.options, null, false, cfg.primaryOption), dots);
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

  // The ended screen: one clear card, nothing else. If we still know the visitor, offer to continue as them.
  function showEnded(reason) {
    ended = true;
    clearLog();
    details.classList.remove('on');
    chatForm.style.display = 'none';
    endBtn.classList.remove('on');
    var card = document.createElement('div');
    card.className = 'endc';
    card.innerHTML =
      '<div class="ok" aria-hidden="true"><svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></div>' +
      '<h3>' + esc(cfg.endedText) + '</h3>' +
      '<p>' + esc(reason || cfg.endedNote) + '</p>' +
      '<button type="button" class="go2">' + esc(profile && profile.name ? 'Continue as ' + profile.name : cfg.newChatText) + '</button>' +
      (profile ? '<button type="button" class="alt">Not you? Start as someone else</button>' : '');
    card.querySelector('.go2').addEventListener('click', function () { startView(); toggle(true); });
    var alt = card.querySelector('.alt');
    if (alt) alt.addEventListener('click', function () { forgetVisitor(); startView(); toggle(true); });
    log.insertBefore(card, dots);
    log.scrollTop = 0;
  }

  function forgetVisitor() {
    profile = null;
    local.removeItem(KEY + ':profile');
    needDetails = cfg.askDetails;
    [fName, fPhone, fEmail].forEach(function (el) { el.value = ''; el.classList.remove('bad'); });
    fMsg.textContent = '';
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
    var emailOk = (!email && !cfg.emailRequired) || /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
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
    // Ask the workflow to greet them: it says "Welcome back" when the guest is in the PMS.
    else call({ action: 'start' }, 'Thank you, ' + p.name + '! How can we help you today?');
  }

  // ---------- open / close / idle / end ----------
  function toggle(open) {
    panel.classList.toggle('open', open);
    var b = root.querySelector('.btn');
    b.classList.toggle('open', open);
    b.setAttribute('aria-expanded', open ? 'true' : 'false');
    b.setAttribute('aria-label', open ? 'Close chat' : 'Open chat');
    document.documentElement.classList.toggle('wb-chat-open', open);   // hides the "Get Started Now!" button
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
  endBtn.addEventListener('click', function () { endChat('', true); });

  // forget = true when the visitor pressed "End chat" (also forgets their details);
  // after a quiet timeout we keep the details so they can "Continue as …".
  function endChat(reason, forget) {
    if (busy) return;
    var old = sessionId;
    if (!cfg.broken) post(JSON.stringify(payloadFor({ action: 'end' }, old)), null).catch(function () {});
    closeForms();
    sessionId = newSessionId();
    history = [];
    ['log', 'at'].forEach(function (k) { local.removeItem(KEY + ':' + k); });
    lastActive = 0;
    if (forget) forgetVisitor();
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
  /** The chat so far as plain text (cards and forms written out), for the workflow to keep with a lead. Times are Malaysia time. */
  function transcript() {
    return history.filter(function (h) { return h.k === 'me' || h.k === 'bot'; }).slice(-30).map(function (h) {
      var t = String(h.k === 'bot' ? unJson(h.t) : h.t)
        .replace(/\[\[\s*place\s*:\s*([^\]]+?)\]\]/gi, function (all, inner) { var p = inner.split('|').map(function (x) { return x.trim(); }); var at = 1; while (at < p.length - 1 && !/^https?:\/\//.test(p[at])) at++; return 'Card: ' + p.slice(0, at).join(' | ') + (p[at + 3] ? ' (' + p[at + 3] + ')' : '') + (p[at + 1] ? ' ' + p[at + 1] : ''); })
        .replace(/\[\[\s*ask\s*:\s*([\s\S]*?)\]\]/gi, function (all, inner) {
          var fs = inner.split(/;|\n/).map(parseField).filter(Boolean);
          // One choice = tap buttons: keep the choices. Several boxes = a form: keep the box names.
          if (fs.length === 1 && fs[0].type === 'choice') return '(Buttons: ' + fs[0].choices.join(' · ') + ')';
          return '(Form: ' + fs.map(function (f) { return f.label; }).join(', ') + ')';
        })
        .replace(/\[\[[^\]]*\]\]/g, '').trim();
      var at = '';
      try { at = new Date((h.a || Date.now()) + 8 * 3600000).toISOString().slice(0, 19); } catch (e) { at = ''; }
      return { from: h.k === 'me' ? 'Visitor' : cfg.title, text: t.slice(0, 1500), at: at };
    });
  }

  function call(extra, fallback) {
    if (cfg.sendTranscript && extra && extra.action === 'message') extra.transcript = transcript();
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
