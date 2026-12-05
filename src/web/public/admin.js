// Admin dashboard client. Session is an HttpOnly cookie; mutations send the CSRF token from /admin/api/me.
(() => {
  'use strict';
  const root = document.getElementById('admin');
  let me = null;
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return el;
  }
  const fmt = (iso) => (iso ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(iso)) + ' IST' : '—');
  const safeHref = (u) => (/^https?:\/\//i.test(u || '') ? u : '#');
  async function api(path, body) {
    const opts = body !== undefined
      ? { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': me?.csrf || '' }, body: JSON.stringify(body), credentials: 'same-origin' }
      : { credentials: 'same-origin' };
    const r = await fetch(path, opts);
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && path !== '/admin/api/login') { location.href = '/admin/login'; throw new Error('Signed out'); }
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }
  const table = (cols, rows) => h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, ...cols.map((c) => h('th', {}, c)))), h('tbody', {}, ...rows)));
  const msg = (text, cls = '') => h('p', { class: `msg ${cls}`, role: 'status' }, text);

  function mast() {
    return h('header', { class: 'masthead' }, h('div', { class: 'masthead-inner' },
      h('a', { class: 'wordmark', href: '/admin' }, 'Live Wire ', h('span', {}, '· admin')),
      h('a', { class: 'mast-link', href: '/' }, 'Public site'),
      me ? h('span', { class: 'clock' }, `${me.user} (${me.role})`) : null,
      me ? h('button', { class: 'btn secondary small', onclick: async () => { await api('/admin/api/logout', {}); location.href = '/admin/login'; } }, 'Sign out') : null));
  }

  // ---------- login ----------
  function renderLogin() {
    const out = h('div');
    const form = h('form', { class: 'login', onsubmit: async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      try {
        await api('/admin/api/login', { username: fd.get('username'), password: fd.get('password') });
        location.href = '/admin';
      } catch (err) { out.replaceChildren(msg(err.message, 'bad')); }
    } },
    h('h1', {}, 'Admin sign-in'),
    h('label', { for: 'u' }, 'Username'), h('input', { id: 'u', name: 'username', autocomplete: 'username', required: true }),
    h('label', { for: 'p' }, 'Password'), h('input', { id: 'p', name: 'password', type: 'password', autocomplete: 'current-password', required: true }),
    h('p'), h('button', { class: 'btn', type: 'submit' }, 'Sign in'), out);
    root.replaceChildren(mast(), form);
  }

  // ---------- tabs ----------
  const TABS = [
    ['overview', 'Overview', renderOverview], ['reviews', 'Review queue', renderReviews], ['held', 'Held flashes', renderHeld],
    ['flash', 'Edit a flash', renderFlashTool], ['feeds', 'Feeds', renderFeeds], ['jobs', 'Jobs & failures', renderJobs],
    ['spend', 'Model calls & spend', renderSpend], ['logs', 'Logs', renderLogs], ['audit', 'Audit log', renderAudit],
  ];
  let current = location.hash.slice(1) || 'overview';
  function renderShell() {
    const main = h('main', { class: 'admin-main', id: 'admin-main' });
    const nav = h('nav', { class: 'admin-nav', 'aria-label': 'Admin sections' }, ...TABS.map(([k, l]) =>
      h('button', { 'aria-pressed': String(k === current), onclick: () => { current = k; location.hash = k; renderShell(); } }, l)));
    root.replaceChildren(mast(), nav, main);
    const tab = TABS.find(([k]) => k === current) || TABS[0];
    main.replaceChildren(h('p', { class: 'loading' }, 'Loading…'));
    tab[2](main).catch((e) => main.replaceChildren(msg(e.message, 'bad')));
  }
  const stat = (k, v, cls = '') => h('div', { class: 'stat' }, h('div', { class: 'k' }, k), h('div', { class: `v ${cls}` }, String(v)));

  async function renderOverview(main) {
    const o = await api('/admin/api/overview');
    const s = o.status;
    main.replaceChildren(
      h('div', { class: 'cards' },
        stat('Readiness', s.ready ? 'READY' : 'NOT READY', s.ready ? 'ok' : 'bad'),
        stat('Workers alive', s.worker.alive_workers, s.worker.ok ? 'ok' : 'bad'),
        stat('Last successful poll', s.ingest.minutes_since_last_success === null ? 'never' : `${s.ingest.minutes_since_last_success} min ago`, s.ingest.ok ? 'ok' : 'bad'),
        stat('Feeds healthy / enabled', `${s.feeds.healthy} / ${s.feeds.enabled}`),
        stat('Articles (24 h)', o.articles_24h),
        stat('Open reviews', o.open_reviews, o.open_reviews ? 'warn' : ''),
        stat('Published / held / retracted', `${o.flashes.published || 0} / ${o.flashes.held_for_review || 0} / ${o.flashes.retracted || 0}`),
        stat('Jobs queued / dead', `${o.jobs.queued || 0} / ${o.jobs.dead || 0}`, o.jobs.dead ? 'bad' : ''),
        stat('LLM spend today / month', `$${o.llm.budget.day.toFixed(3)} / $${o.llm.budget.month.toFixed(2)}`, o.llm.budget.exceeded ? 'bad' : ''),
        stat('LLM', o.llm.configured ? o.llm.model : 'not configured (heuristic mode)', o.llm.configured ? '' : 'warn')),
      h('h2', {}, 'Open alerts'),
      o.alerts.length ? table(['Time', 'Level', 'Kind', 'Message', ''], o.alerts.map((a) => h('tr', {},
        h('td', {}, fmt(a.at)), h('td', { class: a.level === 'error' ? 'bad' : 'warn' }, a.level), h('td', {}, a.kind), h('td', {}, a.message),
        h('td', {}, h('button', { class: 'btn secondary small', onclick: async () => { await api(`/admin/api/alerts/${a.id}/ack`, {}); renderShell(); } }, 'Acknowledge')))))
        : msg('No open alerts.'),
      h('h2', {}, 'Workers'),
      table(['Worker', 'PID', 'Started', 'Last heartbeat'], o.workers.map((w) => h('tr', {}, h('td', {}, w.worker_id), h('td', {}, w.pid), h('td', {}, fmt(w.started_at)), h('td', {}, fmt(w.beat_at))))));
  }

  function flashSummary(f) {
    return h('div', { class: 'flash' },
      h('div', { class: 'chips' }, f.is_demo ? h('span', { class: 'chip demo' }, 'DEMO') : null, h('span', { class: `badge v-${f.verification_status}` }, f.verification_status),
        h('span', { class: 'chip' }, f.status), h('span', { class: 'chip topic' }, f.event_key)),
      h('h2', {}, f.headline_en), h('p', { class: 'summary' }, f.summary_en),
      f.caveat ? h('p', { class: 'caveat strong' }, f.caveat) : null,
      h('p', { class: 'original' }, `Original (${f.original_language}): ${f.original_headline}`),
      h('div', { class: 'sources' }, h('span', { class: 'lbl' }, 'Sources:'),
        ...[f.source, ...f.related_sources].map((s) => h('a', { href: safeHref(s.url), target: '_blank', rel: 'noopener noreferrer' }, `${s.name}${s.independent_group ? ` [${s.independent_group}]` : ''}`))));
  }

  async function renderReviews(main) {
    const r = await api('/admin/api/reviews?status=open');
    main.replaceChildren(h('h2', {}, `Open review tasks (${r.reviews.length})`),
      r.reviews.length ? null : msg('Queue is empty.'),
      ...r.reviews.map((t) => {
        const notes = h('textarea', { placeholder: 'Reviewer notes (required to reject)', maxlength: '1000' });
        const out = h('div');
        const act = async (decision) => {
          try { await api(`/admin/api/reviews/${t.id}`, { decision, notes: notes.value }); renderShell(); } catch (e) { out.replaceChildren(msg(e.message, 'bad')); }
        };
        return h('section', { class: 'panel' },
          h('p', { class: 'list-meta' }, `Task #${t.id} · ${fmt(t.created_at)} · reason: ${t.reason}`),
          flashSummary(t.flash),
          h('div', { class: 'form-grid' }, notes,
            h('div', {}, h('button', { class: 'btn', onclick: () => act('approve') }, 'Approve & publish'), ' ',
              h('button', { class: 'btn danger', onclick: () => (notes.value.trim() ? act('reject') : out.replaceChildren(msg('Add a note before rejecting.', 'bad'))) }, 'Reject & retract'), ' ',
              h('button', { class: 'btn secondary', onclick: () => { sessionStorage.setItem('ipf_edit_key', t.event_key); current = 'flash'; location.hash = 'flash'; renderShell(); } }, 'Edit / add evidence'))),
          out);
      }));
  }

  async function renderHeld(main) {
    const r = await api('/admin/api/held');
    main.replaceChildren(h('h2', {}, `Held for review (${r.flashes.length})`), r.flashes.length ? null : msg('Nothing held.'), ...r.flashes.map(flashSummary));
  }

  async function renderFlashTool(main) {
    const keyInput = h('input', { placeholder: 'event_key (from a flash URL /flash/<key>)', value: sessionStorage.getItem('ipf_edit_key') || '' });
    const area = h('div');
    const load = async () => {
      const key = keyInput.value.trim();
      if (!key) return;
      try {
        const d = await api(`/admin/api/flashes/${encodeURIComponent(key)}`);
        const f = d.flash;
        const fields = {
          headline_en: h('input', { maxlength: '200', value: d.override.headline_en || '' }),
          summary_en: h('textarea', { maxlength: '500' }, d.override.summary_en || ''),
          why_it_matters: h('input', { maxlength: '300', value: d.override.why_it_matters || '' }),
          caveat: h('input', { maxlength: '200', value: d.override.caveat || '' }),
          reason: h('input', { maxlength: '300', placeholder: 'Reason for correction (shown in public history as editor correction)' }),
        };
        const ev = { kind: h('select', {}, h('option', { value: 'official_record' }, 'Official record (gov.in / nic.in / sansad.in)'), h('option', { value: 'conflicting_report' }, 'Conflicting credible report')),
          url: h('input', { placeholder: 'https://…', maxlength: '2000' }), description: h('input', { placeholder: 'What this evidence shows', maxlength: '500' }) };
        const out = h('div');
        const run = async (fn) => { try { await fn(); out.replaceChildren(msg('Saved.', 'ok')); setTimeout(load, 300); } catch (e) { out.replaceChildren(msg(e.message, 'bad')); } };
        const retractReason = h('input', { placeholder: 'Retraction reason', maxlength: '300' });
        area.replaceChildren(flashSummary(f),
          h('h3', {}, 'Editorial override (leave blank to use the automated text)'),
          h('div', { class: 'form-grid' },
            h('label', {}, 'Headline'), fields.headline_en, h('label', {}, 'Summary'), fields.summary_en,
            h('label', {}, 'Why it matters'), fields.why_it_matters, h('label', {}, 'Additional caveat'), fields.caveat, fields.reason,
            h('div', {}, h('button', { class: 'btn', onclick: () => run(() => api(`/admin/api/flashes/${encodeURIComponent(key)}/edit`,
              Object.fromEntries(Object.entries(fields).map(([k, el]) => [k, el.value])))) }, 'Save correction'))),
          h('h3', {}, 'Attach evidence (changes verification only through the rules)'),
          h('div', { class: 'form-grid' }, ev.kind, ev.url, ev.description,
            h('div', {}, h('button', { class: 'btn', onclick: () => run(() => api(`/admin/api/flashes/${encodeURIComponent(key)}/evidence`,
              { kind: ev.kind.value, url: ev.url.value, description: ev.description.value })) }, 'Add evidence'))),
          d.evidence.length ? table(['Kind', 'URL', 'Description', 'By', 'At'], d.evidence.map((e) => h('tr', {}, h('td', {}, e.kind),
            h('td', {}, h('a', { href: safeHref(e.url), target: '_blank', rel: 'noopener noreferrer' }, e.url)), h('td', {}, e.description), h('td', {}, e.added_by), h('td', {}, fmt(e.added_at))))) : null,
          h('h3', {}, 'Status'),
          h('div', { class: 'form-grid' }, retractReason, h('div', {},
            h('button', { class: 'btn danger', onclick: () => run(() => api(`/admin/api/flashes/${encodeURIComponent(key)}/retract`, { reason: retractReason.value })) }, 'Retract'), ' ',
            h('button', { class: 'btn secondary', onclick: () => run(() => api(`/admin/api/flashes/${encodeURIComponent(key)}/restore`, {})) }, 'Restore (admin)'), ' ',
            h('button', { class: 'btn secondary', onclick: () => run(() => api(`/admin/api/flashes/${encodeURIComponent(key)}/reprocess`, {})) }, 'Re-run AI synthesis (admin)'))),
          out,
          h('h3', {}, 'Revision history'),
          table(['Rev', 'Reason', 'Actor', 'Model', 'At', 'Verification', 'Status'], d.revisions.map((r) => h('tr', {}, h('td', {}, r.revision), h('td', {}, r.reason),
            h('td', {}, r.actor), h('td', {}, r.model || '—'), h('td', {}, fmt(r.created_at)), h('td', {}, r.verification_status), h('td', {}, r.status)))));
      } catch (e) { area.replaceChildren(msg(e.message, 'bad')); }
    };
    main.replaceChildren(h('h2', {}, 'Edit a flash'), h('div', { class: 'form-grid' }, keyInput, h('div', {}, h('button', { class: 'btn', onclick: load }, 'Load'))), area);
    if (keyInput.value) load();
  }

  async function renderFeeds(main) {
    const r = await api('/admin/api/feeds');
    const act = async (id, body) => { try { await api(`/admin/api/feeds/${id}`, body); renderShell(); } catch (e) { alert(e.message); } };
    main.replaceChildren(h('h2', {}, 'Feeds'), msg('Catalog: config/india-news-rss.json. Admin overrides persist across restarts; "Follow catalog" removes the override.'),
      table(['Feed', 'Lang', 'Tier', 'Interval', 'State', 'Last poll', 'Last success', 'Fails', 'Last error', 'Actions'], r.feeds.map((f) => {
        const enabled = (f.admin_enabled ?? f.catalog_enabled) === 1 && !f.disabled_reason;
        const interval = h('input', { type: 'number', min: '5', max: '1440', value: f.poll_interval_minutes, class: 'small', size: '4' });
        return h('tr', {},
          h('td', {}, h('b', {}, f.id), h('br'), h('a', { href: safeHref(f.url), target: '_blank', rel: 'noopener noreferrer' }, f.name)),
          h('td', {}, f.language), h('td', {}, f.tier), h('td', {}, interval),
          h('td', { class: enabled ? 'ok' : 'bad' }, enabled ? 'enabled' : 'disabled', h('br'), h('small', {}, f.verification_state), f.disabled_reason ? h('br') : null, f.disabled_reason ? h('small', {}, f.disabled_reason) : null),
          h('td', {}, f.last_poll ? `${f.last_poll.status} ${f.last_poll.http_status || ''} · ${f.last_poll.items_new}/${f.last_poll.items_seen} new` : '—', h('br'), h('small', {}, fmt(f.last_polled_at))),
          h('td', {}, fmt(f.last_success_at)), h('td', { class: f.consecutive_failures ? 'bad' : '' }, f.consecutive_failures),
          h('td', {}, h('small', {}, f.last_error || '')),
          h('td', {},
            h('button', { class: 'btn small', onclick: () => act(f.id, { action: 'poll_now' }) }, 'Poll now'), ' ',
            enabled ? h('button', { class: 'btn small danger', onclick: () => act(f.id, { action: 'disable' }) }, 'Disable')
              : h('button', { class: 'btn small', onclick: () => act(f.id, { action: 'enable' }) }, 'Enable'), ' ',
            h('button', { class: 'btn small secondary', onclick: () => act(f.id, { action: 'follow_catalog' }) }, 'Follow catalog'), ' ',
            h('button', { class: 'btn small secondary', onclick: () => act(f.id, { action: 'set_interval', poll_interval_minutes: Number(interval.value) }) }, 'Set interval')));
      })));
  }

  async function renderJobs(main) {
    const sel = h('select', {}, ...['dead', 'queued', 'running', 'done'].map((s) => h('option', { value: s }, s)));
    const area = h('div');
    const load = async () => {
      const r = await api(`/admin/api/jobs?status=${sel.value}`);
      area.replaceChildren(
        table(['ID', 'Type', 'Payload', 'Attempts', 'Run at', 'Last error', ''], r.jobs.map((j) => h('tr', {}, h('td', {}, j.id), h('td', {}, j.type), h('td', {}, h('code', {}, j.payload_json)),
          h('td', {}, `${j.attempts}/${j.max_attempts}`), h('td', {}, fmt(j.run_at)), h('td', {}, h('small', {}, j.last_error || '')),
          h('td', {}, j.status === 'dead' ? h('button', { class: 'btn small', onclick: async () => { await api(`/admin/api/jobs/${j.id}/retry`, {}); load(); } }, 'Retry') : '')))),
        h('h3', {}, 'Recent failures'),
        table(['At', 'Job', 'Type', 'Attempt', 'Dead', 'Error'], r.failures.map((f) => h('tr', {}, h('td', {}, fmt(f.failed_at)), h('td', {}, f.job_id), h('td', {}, f.type),
          h('td', {}, f.attempt), h('td', { class: f.dead ? 'bad' : '' }, f.dead ? 'yes' : 'no'), h('td', {}, h('small', {}, f.error))))));
    };
    sel.addEventListener('change', load);
    main.replaceChildren(h('h2', {}, 'Jobs'), h('p', {}, 'Status: ', sel), area);
    await load();
  }

  async function renderSpend(main) {
    const r = await api('/admin/api/model-calls');
    const b = r.budget;
    main.replaceChildren(h('div', { class: 'cards' },
      stat('Spend today (IST)', `$${b.day.toFixed(4)} / $${b.dayLimit}`, b.day >= b.dayLimit ? 'bad' : ''),
      stat('Spend this month', `$${b.month.toFixed(2)} / $${b.monthLimit}`, b.month >= b.monthLimit ? 'bad' : ''),
      stat('Ceiling reached', b.exceeded ? 'YES — heuristic mode' : 'no', b.exceeded ? 'bad' : 'ok')),
    h('h2', {}, 'By day and purpose (30 days)'),
    table(['Day (UTC)', 'Purpose', 'Calls', 'OK', 'Input tok', 'Output tok', 'Cost USD'], r.by_day.map((d) => h('tr', {}, ...[d.day, d.purpose, d.calls, d.ok, d.input_tokens, d.output_tokens, d.cost_usd].map((x) => h('td', {}, x))))),
    h('h2', {}, 'Recent calls'),
    table(['At', 'Model', 'Purpose', 'In', 'Out', 'Cost', 'OK', 'Error', 'Ref'], r.recent.map((c) => h('tr', {}, h('td', {}, fmt(c.at)), h('td', {}, c.model), h('td', {}, c.purpose),
      h('td', {}, c.input_tokens), h('td', {}, c.output_tokens), h('td', {}, c.cost_usd.toFixed(5)), h('td', { class: c.ok ? 'ok' : 'bad' }, c.ok ? 'ok' : 'fail'),
      h('td', {}, h('small', {}, c.error || '')), h('td', {}, c.ref || '')))));
  }

  async function renderLogs(main) {
    const sel = h('select', {}, ...['', 'error', 'warn', 'info'].map((s) => h('option', { value: s }, s || 'all levels')));
    const area = h('div');
    const load = async () => {
      const r = await api(`/admin/api/logs${sel.value ? `?level=${sel.value}` : ''}`);
      area.replaceChildren(table(['At', 'Proc', 'Level', 'Message', 'Context'], r.logs.map((l) => h('tr', {}, h('td', {}, fmt(l.at)), h('td', {}, l.proc),
        h('td', { class: l.level === 'error' ? 'bad' : l.level === 'warn' ? 'warn' : '' }, l.level), h('td', {}, l.msg), h('td', {}, h('small', {}, l.ctx_json || ''))))));
    };
    sel.addEventListener('change', load);
    main.replaceChildren(h('h2', {}, 'Application logs (admin only)'), h('p', {}, sel), area);
    await load();
  }

  async function renderAudit(main) {
    const r = await api('/admin/api/audit');
    main.replaceChildren(h('h2', {}, 'Audit log'), table(['At', 'Actor', 'Action', 'Target', 'Details'], r.audit.map((a) => h('tr', {},
      h('td', {}, fmt(a.at)), h('td', {}, a.actor), h('td', {}, a.action), h('td', {}, a.target || ''), h('td', {}, h('small', {}, a.details_json || ''))))));
  }

  // ---------- boot ----------
  if (location.pathname === '/admin/login') renderLogin();
  else api('/admin/api/me').then((m) => { me = m; renderShell(); }).catch(() => { location.href = '/admin/login'; });
})();
