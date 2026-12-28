(() => {
  'use strict';

  // In-memory only session token (ZERO cookies, ZERO localStorage -> zero cross-port credential leak)
  let sessionToken = '';
  let latestData = null;
  let activeGroup = 'all';
  let currentLogId = null;
  let editingId = null;
  let editingSha = '';
  let toastTimer = null;

  function $(id) { return document.getElementById(id); }

  function toast(msg) {
    const el = $('toast');
    el.textContent = String(msg || '');
    el.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.display = 'none'; }, 3000);
  }

  function showAuth() {
    $('appView').style.display = 'none';
    $('authView').style.display = 'block';
  }

  function showApp() {
    $('authView').style.display = 'none';
    $('appView').style.display = 'block';
  }

  async function api(path, method = 'GET', body = null, extraHeaders = {}) {
    const headers = { ...extraHeaders };
    if (sessionToken) headers['X-Beacon-Session'] = sessionToken;
    if (body !== null) headers['Content-Type'] = 'application/json';
    const resp = await fetch(path, {
      method,
      headers,
      body: body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
      credentials: 'omit',
    });
    if (resp.status === 401) {
      sessionToken = '';
      showAuth();
      throw new Error('Unauthorized');
    }
    return await resp.json();
  }

  async function tryConsumeLaunchFragment() {
    const hash = window.location.hash || '';
    const m = hash.match(/launch=([0-9a-fA-F]+)/);
    if (!m) return false;
    const ticket = m[1];
    try { history.replaceState(null, '', '/'); } catch {}
    try {
      const resp = await fetch('/auth/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket }),
        credentials: 'omit',
      });
      const data = await resp.json();
      if (data && data.ok && data.session_token) {
        sessionToken = data.session_token;
        return true;
      }
    } catch {}
    return false;
  }

  async function submitLogin() {
    const token = $('tokenInput').value.trim();
    const resp = await fetch('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      credentials: 'omit',
    });
    const data = await resp.json();
    if (!data || !data.ok || !data.session_token) {
      toast('Token 无效');
      return;
    }
    sessionToken = data.session_token;
    $('tokenInput').value = '';
    showApp();
    await refreshStatus();
  }

  async function refreshStatus() {
    if (!sessionToken) {
      showAuth();
      return;
    }
    try {
      const data = await api('/api/status');
      latestData = data;
      showApp();
      render(data);
    } catch {
      // handled in api()
    }
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function render(data) {
    const s = data.summary || {};
    $('metaLine').textContent = `v${data.version} · 运行 ${data.uptime_sec}s · 数据目录 ${data.data_dir}`;
    $('stCount').textContent = String(s.total_services ?? 0);
    $('stActive').textContent = String(s.active_services ?? 0);
    $('stProcs').textContent = String(s.total_tree_processes ?? 0);
    $('stRam').textContent = `${Number(s.total_ram_mb ?? 0).toFixed(1)} MB`;

    const svcs = data.services || [];
    const groups = ['all', ...Array.from(new Set(svcs.map((x) => x.group)))];
    const gp = $('groupPills');
    gp.textContent = '';
    for (const g of groups) {
      const pill = el('span', `pill${activeGroup === g ? ' active' : ''}`, g === 'all' ? '全部分组' : g);
      pill.addEventListener('click', () => { activeGroup = g; if (latestData) render(latestData); });
      gp.appendChild(pill);
    }

    const pp = $('presetPills');
    pp.textContent = '';
    for (const p of (data.presets || [])) {
      const btn = el('button', 'sm', `⚡ ${p.name}`);
      btn.title = p.description || '';
      btn.addEventListener('click', () => applyPreset(p.id));
      pp.appendChild(btn);
    }

    const errs = data.manifest_errors || {};
    const errKeys = Object.keys(errs);
    const errBox = $('manifestErrors');
    errBox.textContent = '';
    if (errKeys.length > 0) {
      errBox.style.display = 'block';
      for (const k of errKeys) {
        errBox.appendChild(el('div', 'errbox', `清单错误 [${k}]: ${errs[k]}`));
      }
    } else {
      errBox.style.display = 'none';
    }

    const grid = $('svcGrid');
    grid.textContent = '';
    const filtered = activeGroup === 'all' ? svcs : svcs.filter((x) => x.group === activeGroup);
    for (const x of filtered) {
      grid.appendChild(buildServiceCard(x));
    }
  }

  function buildServiceCard(x) {
    const card = el('div', 'card');
    const top = el('div', 'card-top');
    const left = el('div');

    const h3 = el('h3');
    h3.appendChild(el('span', `dot ${x.state}`));
    h3.appendChild(document.createTextNode(x.name || x.id));
    left.appendChild(h3);

    const presetFlag = x.allowed_by_preset ? '' : ' · 预设暂停';
    left.appendChild(el('div', 'subline', `${x.id} · ${x.group} · ${x.mode}${presetFlag}`));
    top.appendChild(left);

    const healthClass = x.health === 'healthy' ? ' ok' : (x.health === 'unhealthy' ? ' err' : '');
    top.appendChild(el('span', `badge${healthClass}`, `${x.state} / ${x.health}`));
    card.appendChild(top);

    if (x.description) {
      card.appendChild(el('p', 'desc', x.description));
    }

    const portText = x.mode === 'on_demand' ? `:${x.port}→:${x.upstream_port}` : (x.port > 0 ? `:${x.port}` : '-');
    const meta = el('div', 'meta');
    meta.appendChild(el('span', null, `PID: ${x.pid || '-'}`));
    meta.appendChild(el('span', null, `树进程: ${x.tree_process_count}`));
    meta.appendChild(el('span', null, `RAM: ${Number(x.ram_mb || 0).toFixed(1)} MB`));
    meta.appendChild(el('span', null, `端口: ${portText}`));
    meta.appendChild(el('span', null, `重启: ${x.restarts}`));
    card.appendChild(meta);

    if (x.last_error) {
      card.appendChild(el('div', 'errbox', x.last_error));
    }

    const actions = el('div', 'card-actions');
    const addBtn = (label, cls, fn) => {
      const b = el('button', cls, label);
      b.addEventListener('click', fn);
      actions.appendChild(b);
    };
    addBtn('启动', 'sm', () => svcAction(x.id, 'start'));
    addBtn('重启', 'sm', () => svcAction(x.id, 'restart'));
    addBtn('停止', 'sm danger', () => svcAction(x.id, 'stop'));
    if (x.stop_url) {
      addBtn('卸载资源', 'sm', () => svcAction(x.id, 'unload'));
    }
    addBtn('日志', 'sm', () => openLogs(x.id, x.name || x.id));
    addBtn('编辑', 'sm', () => openEditor(x.id));
    addBtn('删除', 'sm danger', () => deleteSvc(x.id));
    card.appendChild(actions);

    return card;
  }

  async function svcAction(id, act) {
    const res = await api(`/api/services/${encodeURIComponent(id)}/${act}`, 'POST');
    toast(res.ok ? `${id}: ${act} 成功` : `失败: ${res.error}`);
    await refreshStatus();
  }

  async function applyPreset(id) {
    const res = await api(`/api/presets/${encodeURIComponent(id)}/apply`, 'POST');
    toast(res.ok ? `已切换预设: ${id}` : `预设切换失败: ${res.error}`);
    await refreshStatus();
  }

  async function reloadConfig() {
    const res = await api('/api/reload', 'POST');
    const errCount = Object.keys(res.errors || {}).length;
    toast(errCount === 0 ? `已重载 ${res.loaded_count} 个服务清单` : `已重载 ${res.loaded_count} 个，${errCount} 个有错误`);
    await refreshStatus();
  }

  async function openLogs(id, title) {
    currentLogId = id;
    $('logTitle').textContent = `${title} (${id})`;
    $('logModal').classList.add('open');
    await refreshCurrentLogs();
  }

  async function refreshCurrentLogs() {
    if (!currentLogId) return;
    const res = await api(`/api/services/${encodeURIComponent(currentLogId)}/logs?tail=250`);
    $('logContent').textContent = (res.lines || []).join('\n') || '(暂无日志)';
  }

  async function openEditor(id) {
    if (id) {
      const res = await api(`/api/services/${encodeURIComponent(id)}/manifest`);
      if (!res.ok || !res.manifest) {
        toast('读取完整清单失败: ' + (res.error || 'unknown'));
        return;
      }
      editingId = id;
      editingSha = res.manifest_sha256 || '';
      $('editTitle').textContent = `编辑服务: ${id}`;
      $('editHint').textContent = `正在编辑 services.d/${id}.json（完整清单含 env 与策略，id 锁定不可变更；携带版本哈希防止覆盖冲突）`;
      $('editJson').value = JSON.stringify(res.manifest, null, 2);
    } else {
      editingId = null;
      editingSha = '';
      const template = {
        id: 'my-service',
        name: '新服务',
        description: '',
        group: 'core',
        enabled: true,
        mode: 'always',
        command: 'node.exe',
        args: ['server.mjs'],
        cwd: '',
        env: {},
        port: 0,
        upstream_port: 0,
        health_url: '',
        stop_url: '',
        health_interval_sec: 15,
        idle_stop_min: 30,
        idle_stop_sec: 0,
        schedule_interval_sec: 300,
        restart_policy: 'on_failure',
        max_restarts: 5,
        restart_window_sec: 300,
        startup_timeout_sec: 25,
        adopt_existing: false,
        tags: [],
      };
      $('editTitle').textContent = '添加新服务';
      $('editHint').textContent = '将创建 services.d/<id>.json 并自动热重载（支持 always / on_demand / scheduled / manual）。';
      $('editJson').value = JSON.stringify(template, null, 2);
    }
    $('editModal').classList.add('open');
  }

  async function saveManifest() {
    const raw = $('editJson').value;
    let res;
    if (editingId) {
      res = await api(
        `/api/services/${encodeURIComponent(editingId)}`,
        'PUT',
        raw,
        editingSha ? { 'If-Match': editingSha } : {}
      );
    } else {
      res = await api('/api/services', 'POST', raw);
    }
    if (!res.ok) {
      toast('保存失败: ' + res.error);
      return;
    }
    $('editModal').classList.remove('open');
    toast('服务清单已保存并生效');
    await refreshStatus();
  }

  async function deleteSvc(id) {
    if (!window.confirm(`确认删除服务清单 ${id} 并停止它吗？`)) return;
    const res = await api(`/api/services/${encodeURIComponent(id)}`, 'DELETE');
    toast(res.ok ? `已删除 ${id}` : `删除失败: ${res.error}`);
    await refreshStatus();
  }

  // Static UI event bindings (ZERO inline onclick!)
  $('btnLogin').addEventListener('click', submitLogin);
  $('tokenInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitLogin(); });
  $('btnSysLogs').addEventListener('click', () => openLogs('_supervisor', 'Supervisor 系统日志'));
  $('btnReload').addEventListener('click', reloadConfig);
  $('btnAdd').addEventListener('click', () => openEditor(null));
  $('btnCloseLogs').addEventListener('click', () => $('logModal').classList.remove('open'));
  $('btnRefreshLogs').addEventListener('click', refreshCurrentLogs);
  $('btnCloseEdit').addEventListener('click', () => $('editModal').classList.remove('open'));
  $('btnCancelEdit').addEventListener('click', () => $('editModal').classList.remove('open'));
  $('btnSaveEdit').addEventListener('click', saveManifest);
  $('logModal').addEventListener('click', (e) => { if (e.target === $('logModal')) $('logModal').classList.remove('open'); });
  $('editModal').addEventListener('click', (e) => { if (e.target === $('editModal')) $('editModal').classList.remove('open'); });

  (async () => {
    await tryConsumeLaunchFragment();
    await refreshStatus();
    setInterval(refreshStatus, 4000);
  })();
})();
