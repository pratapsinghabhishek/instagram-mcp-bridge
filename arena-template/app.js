/* ==========================================================================
   Instagram Posting MCP Bridge — Installer guide
   Static front-end logic. No dependencies, no backend.
   Everything on this page is a preview or a guide: nothing here connects to
   Instagram, to a bridge or to any AI.
   ========================================================================== */
(function () {
  'use strict';

  var root = document.documentElement;
  root.classList.add('js');

  function $(sel, ctx) { return (ctx || document).querySelector(sel); }
  function $$(sel, ctx) { return Array.prototype.slice.call((ctx || document).querySelectorAll(sel)); }

  var live = $('#live');
  function announce(msg) {
    if (!live) return;
    live.textContent = '';
    window.setTimeout(function () { live.textContent = msg; }, 30);
  }

  function storeGet(key) {
    try { return window.localStorage.getItem(key); } catch (err) { return null; }
  }
  function storeSet(key, value) {
    try { window.localStorage.setItem(key, value); } catch (err) { /* private mode or sandbox: ignore */ }
  }

  var reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  function scrollBehavior() { return reduceMotion ? 'auto' : 'smooth'; }

  /* Jump without the CSS smooth-scroll animation (used when a view changes). */
  function jumpTo(y) {
    var previous = root.style.scrollBehavior;
    root.style.scrollBehavior = 'auto';
    window.scrollTo(0, y);
    root.style.scrollBehavior = previous;
  }

  /* ----------------------------------------------------------------------
     Theme
     ---------------------------------------------------------------------- */
  var themeToggle = $('#theme-toggle');
  var savedTheme = storeGet('igmcp-theme');
  if (savedTheme === 'dark' || savedTheme === 'light') {
    root.setAttribute('data-theme', savedTheme);
  } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    root.setAttribute('data-theme', 'dark');
  }
  function syncThemeLabel() {
    if (!themeToggle) return;
    var dark = root.getAttribute('data-theme') === 'dark';
    themeToggle.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
  }
  syncThemeLabel();
  if (themeToggle) {
    themeToggle.addEventListener('click', function () {
      var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      storeSet('igmcp-theme', next);
      syncThemeLabel();
    });
  }

  /* ----------------------------------------------------------------------
     Reveal animation
     Hidden only while app.js is running and an IntersectionObserver is
     watching. If anything fails, everything is shown.
     ---------------------------------------------------------------------- */
  var revealEls = $$('.reveal');
  var revealedCount = 0;
  var io = null;

  function showReveal(el) {
    if (!el.classList.contains('is-visible')) {
      el.classList.add('is-visible');
      revealedCount += 1;
    }
  }
  function revealAll() {
    root.classList.remove('reveal-ready');
    revealEls.forEach(showReveal);
  }

  if (!reduceMotion && 'IntersectionObserver' in window) {
    root.classList.add('reveal-ready');
    try {
      io = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            showReveal(entry.target);
            io.unobserve(entry.target);
          }
        });
      }, { rootMargin: '0px 0px -6% 0px', threshold: 0.05 });
      revealEls.forEach(function (el) { io.observe(el); });
    } catch (err) {
      revealAll();
    }
    /* Failsafe: if the observer never fired once, show everything. */
    window.setTimeout(function () { if (revealedCount === 0) revealAll(); }, 2500);
  } else {
    revealEls.forEach(showReveal);
  }
  window.addEventListener('error', revealAll);

  /* ----------------------------------------------------------------------
     Download wizard (5 steps)
     ---------------------------------------------------------------------- */
  var wizardBox = $('#wizard-box');
  var stepPanels = wizardBox ? $$('[data-step]', wizardBox) : [];
  var stepButtons = wizardBox ? $$('[data-step-btn]', wizardBox) : [];
  var backBtn = $('#wizard-back');
  var nextBtn = $('#wizard-next');
  var progressEl = $('#wizard-progress');
  var progressFill = $('#wizard-progress-fill');
  var stepLabel = $('#wizard-step-label');
  var currentStep = 1;

  function focusHeading(container) {
    if (!container) return;
    var h = $('h1, h2, h3', container);
    if (!h) return;
    if (!h.hasAttribute('tabindex')) h.setAttribute('tabindex', '-1');
    try { h.focus({ preventScroll: true }); } catch (err) { h.focus(); }
  }

  function setStep(n, focus) {
    var total = stepPanels.length;
    if (!total) return;
    n = Math.max(1, Math.min(total, n));
    currentStep = n;

    stepPanels.forEach(function (panel) {
      panel.hidden = Number(panel.getAttribute('data-step')) !== n;
    });
    stepButtons.forEach(function (btn) {
      var s = Number(btn.getAttribute('data-step-btn'));
      btn.classList.toggle('is-active', s === n);
      btn.classList.toggle('is-done', s < n);
      if (s === n) btn.setAttribute('aria-current', 'step');
      else btn.removeAttribute('aria-current');
    });
    if (progressFill) progressFill.style.width = (n / total * 100) + '%';
    if (progressEl) progressEl.setAttribute('aria-valuenow', String(n));
    if (stepLabel) stepLabel.textContent = 'Step ' + n + ' of ' + total;
    if (backBtn) backBtn.disabled = n === 1;
    if (nextBtn) nextBtn.firstChild.nodeValue = n === total ? 'Finish ' : 'Continue ';

    if (focus) {
      var panel = stepPanels[n - 1];
      if (wizardBox) {
        var rect = wizardBox.getBoundingClientRect();
        if (rect.top < 0 || rect.top > window.innerHeight * 0.6) {
          jumpTo(Math.max(0, window.scrollY + rect.top - 76));
        }
      }
      focusHeading(panel);
    }
  }

  function finishWizard() {
    var card = $('#ready-card');
    if (!card) return;
    card.scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
    card.classList.remove('is-pulse');
    void card.offsetWidth;
    card.classList.add('is-pulse');
    try { card.focus({ preventScroll: true }); } catch (err) { card.focus(); }
    announce('All five steps reviewed.');
  }

  stepButtons.forEach(function (btn) {
    btn.addEventListener('click', function () { setStep(Number(btn.getAttribute('data-step-btn')), true); });
  });
  if (backBtn) backBtn.addEventListener('click', function () { setStep(currentStep - 1, true); });
  if (nextBtn) {
    nextBtn.addEventListener('click', function () {
      if (currentStep >= stepPanels.length) finishWizard();
      else setStep(currentStep + 1, true);
    });
  }

  /* OS selection: only the chosen system's instructions are shown */
  var OS_NAMES = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };
  var osInputs = wizardBox ? $$('input[name="os"]', wizardBox) : [];
  var osCards = wizardBox ? $$('[data-os-card]', wizardBox) : [];
  var osBlocks = wizardBox ? $$('[data-os]', wizardBox) : [];
  var osNameEls = wizardBox ? $$('[data-os-name]', wizardBox) : [];
  var tabButtons = $$('[data-tab]');
  var tabPanels = $$('[data-tab-panel]');

  function setTab(name, focus) {
    if (!tabButtons.length) return;
    tabButtons.forEach(function (btn) {
      var active = btn.getAttribute('data-tab') === name;
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.tabIndex = active ? 0 : -1;
      if (active && focus) btn.focus();
    });
    tabPanels.forEach(function (panel) {
      panel.hidden = panel.getAttribute('data-tab-panel') !== name;
    });
  }

  function setOS(os, announceChange) {
    if (!OS_NAMES[os]) os = 'windows';
    osInputs.forEach(function (input) { input.checked = input.value === os; });
    osCards.forEach(function (card) {
      card.classList.toggle('is-selected', card.getAttribute('data-os-card') === os);
    });
    osBlocks.forEach(function (block) { block.hidden = block.getAttribute('data-os') !== os; });
    osNameEls.forEach(function (el) { el.textContent = OS_NAMES[os]; });
    setTab(os, false);
    if (announceChange) announce('Instructions now shown for ' + OS_NAMES[os] + '.');
  }

  osInputs.forEach(function (input) {
    input.addEventListener('change', function () {
      if (!input.checked) return;
      setOS(input.value, true);
      storeSet('igmcp-os', input.value);
    });
  });

  function detectOS() {
    var ua = (navigator.userAgent || '') + ' ' + (navigator.platform || '');
    if (navigator.userAgentData && navigator.userAgentData.platform) ua += ' ' + navigator.userAgentData.platform;
    if (/win/i.test(ua)) return 'windows';
    if (/mac/i.test(ua) && !/iphone|ipad|ipod/i.test(ua)) return 'macos';
    if (/linux|x11/i.test(ua) && !/android/i.test(ua)) return 'linux';
    return null;
  }

  /* ----------------------------------------------------------------------
     Views: Overview / Setup / Control / Trust / Help / All
     ---------------------------------------------------------------------- */
  var VIEW_INFO = {
    overview: { title: 'Overview', desc: 'What it is, what it can do and who made it.' },
    setup: { title: 'Setup', desc: 'The five-step wizard: trust, download, Instagram, AI.' },
    control: { title: 'Control', desc: 'Startup mode and the control panel preview.' },
    trust: { title: 'Trust', desc: 'Certificate, security, uninstall, license and terms.' },
    help: { title: 'Help', desc: 'Three ways to learn, and common questions.' },
    all: { title: 'All sections', desc: '' }
  };
  var ORDER = ['overview', 'setup', 'control', 'trust', 'help'];

  var sections = $$('.section[data-view]');
  var navButtons = $$('[data-nav]');
  var viewTitle = $('#view-title');
  var allIndex = $('#all-index');
  var nextCard = $('#next-view');
  var currentView = 'overview';

  function placeNextCard(view) {
    if (!nextCard) return;
    if (view === 'all') { nextCard.hidden = true; return; }
    var idx = ORDER.indexOf(view);
    var wrap = idx === ORDER.length - 1;
    var next = wrap ? 'overview' : ORDER[idx + 1];
    var label = $('#next-label');
    var title = $('#next-title');
    var desc = $('#next-desc');
    var btn = $('#next-btn');
    if (label) label.textContent = wrap ? 'Back to start' : 'Next';
    if (title) title.textContent = VIEW_INFO[next].title;
    if (desc) desc.textContent = VIEW_INFO[next].desc;
    if (btn) {
      btn.setAttribute('data-goto', next);
      btn.firstChild.nodeValue = 'Open ' + VIEW_INFO[next].title + ' ';
    }
    nextCard.hidden = false;
    var visible = sections.filter(function (sec) { return !sec.hidden; });
    var last = visible[visible.length - 1];
    if (last && last.parentNode) last.parentNode.insertBefore(nextCard, last.nextSibling);
  }

  function setView(view, opts) {
    opts = opts || {};
    if (view !== 'all' && ORDER.indexOf(view) === -1) view = 'overview';
    currentView = view;
    var isAll = view === 'all';

    sections.forEach(function (sec) {
      var show = isAll || sec.getAttribute('data-view') === view;
      sec.hidden = !show;
      sec.classList.toggle('is-active', show);
    });
    navButtons.forEach(function (btn) {
      if (btn.getAttribute('data-nav') === view) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    if (viewTitle) viewTitle.textContent = VIEW_INFO[view].title;
    if (allIndex) allIndex.hidden = !isAll;
    placeNextCard(view);

    if (!opts.skipScroll) jumpTo(0);
    if (!opts.skipHash) {
      try { window.history.replaceState(null, '', '#' + view); } catch (err) { /* sandboxed frame: ignore */ }
    }
    if (opts.focus !== false) {
      var visible = sections.filter(function (sec) { return !sec.hidden; });
      focusHeading(visible[0]);
    }
  }

  function routeFromHash() {
    var h = (window.location.hash || '').replace(/^#/, '');
    if (!h) return { view: 'overview' };
    if (h === 'all' || ORDER.indexOf(h) !== -1) return { view: h };
    var sec = document.getElementById(h);
    if (sec && sec.classList.contains('section')) {
      return { view: sec.getAttribute('data-view') || 'overview', section: sec };
    }
    return { view: 'overview' };
  }

  window.addEventListener('hashchange', function () {
    var h = (window.location.hash || '').replace(/^#/, '');
    if (!h) return;
    if (h === 'all' || ORDER.indexOf(h) !== -1) {
      if (h !== currentView) setView(h);
      return;
    }
    var sec = document.getElementById(h);
    if (!sec) return;
    var section = sec.classList.contains('section') ? sec : sec.closest('.section');
    if (!section) return;
    var view = section.getAttribute('data-view');
    if (view && view !== currentView && currentView !== 'all') {
      setView(view, { skipScroll: true, skipHash: true, focus: false });
    }
  });

  /* ----------------------------------------------------------------------
     Tabs (certificate section)
     ---------------------------------------------------------------------- */
  tabButtons.forEach(function (btn, i) {
    btn.addEventListener('click', function () { setTab(btn.getAttribute('data-tab'), false); });
    btn.addEventListener('keydown', function (e) {
      var dir = e.key === 'ArrowRight' ? 1 : (e.key === 'ArrowLeft' ? -1 : 0);
      if (!dir) return;
      e.preventDefault();
      var next = tabButtons[(i + dir + tabButtons.length) % tabButtons.length];
      setTab(next.getAttribute('data-tab'), true);
    });
  });

  /* ----------------------------------------------------------------------
     Copy buttons
     ---------------------------------------------------------------------- */
  function flashCopied(btn) {
    var label = btn.querySelector('.copy-label');
    if (!label) return;
    var old = label.textContent;
    label.textContent = 'Copied';
    btn.classList.add('is-copied');
    announce('Copied to clipboard.');
    window.setTimeout(function () {
      label.textContent = old;
      btn.classList.remove('is-copied');
    }, 1600);
  }

  function legacyCopy(text, done) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      done();
    } catch (err) {
      announce('Copy did not work here. Select the text and press Ctrl+C.');
    }
    document.body.removeChild(ta);
  }

  function copyText(text, btn) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { flashCopied(btn); }, function () { legacyCopy(text, function () { flashCopied(btn); }); });
    } else {
      legacyCopy(text, function () { flashCopied(btn); });
    }
  }

  /* ----------------------------------------------------------------------
     Delegated clicks
     ---------------------------------------------------------------------- */
  document.addEventListener('click', function (e) {
    var target = e.target;
    if (!target || !target.closest) return;

    /* Sidebar navigation */
    var nav = target.closest('[data-nav]');
    if (nav) {
      setView(nav.getAttribute('data-nav'));
      return;
    }

    /* In-page buttons that open another view (optionally a wizard step) */
    var goto = target.closest('[data-goto]');
    if (goto) {
      e.preventDefault();
      var view = goto.getAttribute('data-goto');
      var gotoStep = goto.getAttribute('data-goto-step');
      setView(view);
      if (gotoStep && view === 'setup') setStep(Number(gotoStep), false);
      return;
    }

    /* In-page buttons that open a section in another view */
    var secBtn = target.closest('[data-goto-section]');
    if (secBtn) {
      var section = document.getElementById(secBtn.getAttribute('data-goto-section'));
      if (!section) return;
      var secView = section.getAttribute('data-view') || 'overview';
      var secStep = secBtn.getAttribute('data-goto-step');
      if (secStep && secView === 'setup') setStep(Number(secStep), false);
      setView(secView, { skipScroll: true, skipHash: true });
      section.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
      focusHeading(section);
      return;
    }

    /* "All sections" index chips */
    var chip = target.closest('.all-index a');
    if (chip) {
      var chipTarget = document.getElementById(chip.getAttribute('href').slice(1));
      if (chipTarget) {
        e.preventDefault();
        chipTarget.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
      }
      return;
    }

    /* Copy buttons */
    var copyBtn = target.closest('[data-copy]');
    if (copyBtn) {
      var src = document.querySelector(copyBtn.getAttribute('data-copy'));
      if (src) copyText(src.textContent.replace(/^\s+|\s+$/g, ''), copyBtn);
      return;
    }

    /* Example approval popup buttons */
    var demo = target.closest('[data-demo-msg]');
    if (demo) {
      var out = $('[data-demo-out]');
      if (out) out.textContent = demo.getAttribute('data-demo-msg');
      return;
    }

    /* Uninstall preview */
    var uAction = target.closest('[data-u-action]');
    if (uAction) {
      setUninstallStep(uAction.getAttribute('data-u-action'));
    }
  });

  /* ----------------------------------------------------------------------
     Control panel preview: auto-start switch (preview only)
     ---------------------------------------------------------------------- */
  var switches = $$('[data-switch]');
  var autostartLabels = $$('[data-autostart-label]');
  var switchNote = $('#switch-note');

  switches.forEach(function (sw) {
    sw.addEventListener('click', function () {
      var name = sw.getAttribute('data-switch');
      var on = sw.getAttribute('aria-checked') !== 'true';
      switches.forEach(function (other) {
        if (other.getAttribute('data-switch') === name) other.setAttribute('aria-checked', on ? 'true' : 'false');
      });
      autostartLabels.forEach(function (label) {
        label.textContent = on ? 'Auto-start (preview)' : 'On-demand (preview)';
      });
      if (switchNote) {
        switchNote.textContent = 'Preview only — this page is not connected to a bridge. Nothing changed on your PC.';
      }
    });
  });

  /* ----------------------------------------------------------------------
     Uninstall preview (2 steps)
     ---------------------------------------------------------------------- */
  var uSteps = $$('[data-u-step]');
  function setUninstallStep(action) {
    var next = '1';
    if (action === 'yes') next = '2';
    else if (action === 'confirm') next = 'done';
    else if (action === 'no') next = 'cancelled';
    uSteps.forEach(function (step) { step.hidden = step.getAttribute('data-u-step') !== next; });
  }

  /* ----------------------------------------------------------------------
     Init
     ---------------------------------------------------------------------- */
  var detected = detectOS();
  var storedOS = storeGet('igmcp-os');
  var initialOS = (storedOS && OS_NAMES[storedOS]) ? storedOS : (detected || 'windows');
  setOS(initialOS, false);
  if (detected) {
    var detectedBadge = $('[data-os-card="' + detected + '"] [data-os-detected]');
    if (detectedBadge) detectedBadge.hidden = false;
  } else {
    var osHint = $('#os-hint');
    if (osHint) osHint.textContent = 'We could not detect your system from this browser, so Windows is selected. Pick the right one if that is wrong.';
  }

  setStep(1, false);
  setUninstallStep('1');

  var route = routeFromHash();
  setView(route.view, { focus: false, skipScroll: !!route.section });
  if (route.section) route.section.scrollIntoView();

  root.classList.add('app-ready');
  root.classList.remove('js-loading');
})();
