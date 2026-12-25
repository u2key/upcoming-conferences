'use strict';

const { api } = window.UCApi;
const { formatDate, deadlineClass, scheduleDailyReload, escapeHtml, renderNavAuth, closeOnBackdropClick } = window.UCCommon;

let currentUser = null;
let allConferences = [];
let sortKey = 'nextDeadline';
let sortDir = 1; // 1 = asc, -1 = desc
let missingTags = []; // tags whose records are all hidden or ended
let formSnapshot = ''; // form contents when the edit modal was opened

/* ---------- Area filter ---------- */

const UNSET_AREA = '未設定';
// An area is shown unless decided otherwise. With ?areas= in the URL only the
// listed ones are, including any added later than the URL was written.
let areaDefaultChecked = true;
const areaDecisions = new Map();
let renderedAreaKey = null;
let renamingArea = null; // the area whose name is being edited

const splitAreas = (value) =>
  String(value || '')
    .split(/[,、，]/)
    .map((area) => area.trim())
    .filter(Boolean);

function readAreaParam() {
  const requested = splitAreas(new URLSearchParams(location.search).get('areas'));
  if (!requested.length) return;
  areaDefaultChecked = false;
  requested.forEach((area) => areaDecisions.set(area, true));
}

const isAreaChecked = (area) =>
  areaDecisions.has(area) ? areaDecisions.get(area) : areaDefaultChecked;

function matchesAreaFilter(conf) {
  return conf.areas && conf.areas.length ? conf.areas.some(isAreaChecked) : isAreaChecked(UNSET_AREA);
}

/** Areas of the listed conferences, plus any the URL asked for so a typo there stays visible. */
function knownAreas() {
  const areas = new Set(allConferences.flatMap((c) => c.areas || []));
  areaDecisions.forEach((checked, area) => {
    if (checked && area !== UNSET_AREA) areas.add(area);
  });
  return [...areas].sort((a, b) => a.localeCompare(b, 'ja'));
}

function renderAreaFilter() {
  const filter = document.getElementById('area-filter');
  const options = document.getElementById('area-options');
  const areas = knownAreas();
  // With no areas at all there is nothing to choose between
  const choices = areas.length ? [...areas, UNSET_AREA] : [];
  filter.hidden = !choices.length && areaDefaultChecked;
  const key = JSON.stringify([!!currentUser, choices]);
  if (key !== renderedAreaKey && renamingArea === null) {
    // Only rebuild when the list changes, so live updates don't take focus away (nor a name being typed)
    renderedAreaKey = key;
    options.innerHTML = choices
      .map(
        (area) => `<div class="area-row"><label class="area-option"><input type="checkbox" data-area="${escapeHtml(area)}" /> ${escapeHtml(area)}</label>${
          currentUser && area !== UNSET_AREA
            ? `<button type="button" class="btn btn-ghost btn-sm area-rename" data-rename="${escapeHtml(area)}" aria-label="「${escapeHtml(area)}」を改名">改名</button>`
            : ''
        }</div>`
      )
      .join('');
  }
  options.querySelectorAll('input[data-area]').forEach((input) => {
    input.checked = isAreaChecked(input.dataset.area);
  });
  renderAreaSummary();
}

/** What is selected, next to the heading, so a filter shows even while the list is folded. */
function renderAreaSummary() {
  const choices = [...document.querySelectorAll('#area-options input[data-area]')].map((i) => i.dataset.area);
  const checked = choices.filter(isAreaChecked);
  document.getElementById('area-summary').textContent =
    checked.length === choices.length ? 'すべて表示' : checked.length ? `${checked.join('、')} を表示` : '選択なし';
}

const AREAS_OPEN_KEY = 'uc-areas-open';

/** Folded at first; remembers whether this browser left it open. */
function setupAreaFold() {
  const filter = document.getElementById('area-filter');
  try {
    filter.open = localStorage.getItem(AREAS_OPEN_KEY) === '1';
  } catch {
    // storage can be refused in an iframe; it just starts folded
  }
  filter.addEventListener('toggle', () => {
    try {
      localStorage.setItem(AREAS_OPEN_KEY, filter.open ? '1' : '0');
    } catch {
      // not remembered then
    }
  });
}

/** Keep the URL matching the selection, so it survives a reload and can be used as an embed URL. */
function syncAreaParam() {
  const params = new URLSearchParams(location.search);
  params.delete('areas');
  const choices = [...document.querySelectorAll('#area-options input[data-area]')].map((i) => i.dataset.area);
  const checked = choices.filter(isAreaChecked);
  const parts = [...params.entries()].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  if (checked.length && checked.length < choices.length) {
    parts.push(`areas=${checked.map(encodeURIComponent).join(',')}`);
  }
  try {
    history.replaceState(null, '', parts.length ? `?${parts.join('&')}` : location.pathname);
  } catch {
    // can be refused in a sandboxed iframe; the selection still applies
  }
}

/** Replace an area's row with a field for its new name. */
function startAreaRename(area) {
  if (renamingArea !== null) finishAreaRename();
  // Found again by name: finishing another rename may have rebuilt the list
  const row = [...document.querySelectorAll('#area-options .area-rename')].find((b) => b.dataset.rename === area)?.closest('.area-row');
  if (!row) return;
  renamingArea = area;
  row.innerHTML = `<form class="area-rename-form">
      <input type="text" maxlength="50" required aria-label="「${escapeHtml(area)}」の新しい名前" value="${escapeHtml(area)}" />
      <button type="submit" class="btn btn-sm">保存</button>
      <button type="button" class="btn btn-ghost btn-sm" data-cancel>取消</button>
      <span class="hint" role="status"></span>
    </form>`;
  const form = row.firstElementChild;
  const input = form.querySelector('input');
  const save = form.querySelector('[type=submit]');
  const message = form.querySelector('[role=status]');
  let mergeInto = null; // the existing area the user was asked about
  input.focus();
  input.select();
  input.addEventListener('input', () => {
    mergeInto = null;
    save.textContent = '保存';
    message.textContent = '';
  });
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') finishAreaRename();
  });
  form.querySelector('[data-cancel]').addEventListener('click', finishAreaRename);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const to = input.value.trim();
    if (to === area) return finishAreaRename();
    save.disabled = input.disabled = true;
    try {
      await api('/api/conferences/areas/rename', { method: 'POST', body: { from: area, to, merge: mergeInto === to } });
    } catch (err) {
      save.disabled = input.disabled = false;
      message.textContent = err.message;
      if (err.status === 409) {
        mergeInto = to;
        save.textContent = '統合する';
        message.textContent += `。「${area}」をこの分野に統合しますか？`;
      }
      return;
    }
    // Keep the selection: the new name is shown if the old one was
    if (areaDecisions.has(area)) {
      areaDecisions.set(to, areaDecisions.get(area) || (mergeInto === to && isAreaChecked(to)));
      areaDecisions.delete(area);
    }
    try {
      await loadConferences();
    } catch (err) {
      console.error(err);
    }
    finishAreaRename();
    syncAreaParam();
  });
}

function finishAreaRename() {
  renamingArea = null;
  renderedAreaKey = null;
  renderAreaFilter();
}

function setupAreaFilter() {
  readAreaParam();
  setupAreaFold();
  document.getElementById('area-options').addEventListener('click', (e) => {
    const button = e.target.closest('[data-rename]');
    if (button) startAreaRename(button.dataset.rename);
  });
  document.getElementById('area-options').addEventListener('change', (e) => {
    if (e.target.dataset.area === undefined) return; // a name being edited
    areaDecisions.set(e.target.dataset.area, e.target.checked);
    renderAreaSummary();
    syncAreaParam();
    renderTables();
  });
  const setAll = (checked) => {
    areaDefaultChecked = checked;
    areaDecisions.clear();
    renamingArea = null;
    renderedAreaKey = null;
    renderAreaFilter();
    syncAreaParam();
    renderTables();
  };
  document.getElementById('btn-areas-all').addEventListener('click', () => setAll(true));
  document.getElementById('btn-areas-none').addEventListener('click', () => setAll(false));
}

/* ---------- Areas follow the tag ---------- */

let tagInfo = null; // tag -> { areas, count }; null until loaded
let formOriginalTag = '';
let areasBeforeAutofill = null; // what was typed, to restore if the tag stops matching

async function loadTagInfo() {
  tagInfo = null;
  try {
    const { tags } = await api('/api/conferences/tags');
    tagInfo = new Map(tags.map((t) => [t.tag, t]));
    document.getElementById('tag-options').innerHTML = tags
      .map((t) => `<option value="${escapeHtml(t.tag)}"></option>`)
      .join('');
    renderAreaTagHint();
  } catch (err) {
    console.error(err); // the form still works; submitting then leaves blank areas to the server
  }
}

/** How many other records saving this form would change. */
function renderAreaTagHint() {
  const form = document.getElementById('conf-form');
  const hint = document.getElementById('area-tag-hint');
  const tag = form.elements.tag.value.trim();
  const info = tagInfo && tagInfo.get(tag);
  const editingThisTag = form.elements.id.value && tag === formOriginalTag;
  const others = info ? info.count - (editingThisTag ? 1 : 0) : 0;
  hint.hidden = others <= 0;
  hint.textContent = others > 0 ? `分野はタグごとに共通です。保存すると、タグ「${tag}」の他の${others}件にも反映されます。` : '';
}

function onTagInput() {
  const form = document.getElementById('conf-form');
  const areasInput = form.elements.areas;
  const info = tagInfo && tagInfo.get(form.elements.tag.value.trim());
  if (info) {
    if (areasBeforeAutofill === null) areasBeforeAutofill = areasInput.value;
    areasInput.value = info.areas.join(', ');
  } else if (areasBeforeAutofill !== null) {
    areasInput.value = areasBeforeAutofill;
    areasBeforeAutofill = null;
  }
  renderAreaSuggestions();
  renderAreaTagHint();
}

/** Buttons for existing areas under the form's input, so the same name gets reused. */
function renderAreaSuggestions() {
  const input = document.getElementById('f-areas');
  const box = document.getElementById('area-suggestions');
  const current = splitAreas(input.value);
  const rest = [...new Set(allConferences.flatMap((c) => c.areas || []))]
    .filter((area) => !current.includes(area))
    .sort((a, b) => a.localeCompare(b, 'ja'));
  box.innerHTML = rest
    .map((area) => `<button type="button" class="area-chip" data-area="${escapeHtml(area)}">+ ${escapeHtml(area)}</button>`)
    .join('');
}

function deadlineCell(value, label, optional = false) {
  const cls = deadlineClass(value);
  return `<td class="deadline ${cls}${optional ? ' optional' : ''}" data-label="${escapeHtml(label)}">${escapeHtml(formatDate(value))}</td>`;
}

function deleteButton(c) {
  if (!currentUser || !currentUser.isAdmin) return '';
  return `<button type="button" class="btn btn-danger btn-sm" data-action="delete" data-id="${c.id}" data-name="${escapeHtml(c.name)}">削除</button>`;
}

function renderTable(type, rows, tbodyId) {
  const tbody = document.getElementById(tbodyId);
  if (!tbody) return;

  const ofType = rows.filter((c) => c.type === type);
  const filtered = ofType.filter(matchesAreaFilter);
  if (!filtered.length) {
    const message = ofType.length ? '選択した分野の学会はありません' : '登録されている学会はありません';
    tbody.innerHTML = `<tr><td colspan="8" class="empty">${message}</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map((c) => {
      const hiddenClass = c.isHidden ? 'hidden-row' : '';
      const hiddenBadge = c.isHidden
        ? ' <span class="badge badge-hidden">非表示</span>'
        : '';
      let actions = '';
      if (currentUser) {
        const hideBtn = !currentUser.isAdmin ? '' : c.isHidden
          ? `<button type="button" class="btn btn-secondary btn-sm" data-action="unhide" data-id="${c.id}">再表示</button>`
          : `<button type="button" class="btn btn-secondary btn-sm" data-action="hide" data-id="${c.id}">非表示</button>`;
        actions = `
          <td class="actions">
            <button type="button" class="btn btn-sm" data-action="edit" data-id="${c.id}">編集</button>
            ${hideBtn}
            ${deleteButton(c)}
          </td>`;
      } else {
        actions = `<td></td>`;
      }

      return `
        <tr class="${hiddenClass}" data-id="${c.id}">
          <td data-label="学会名"><div class="name-cell"><div>${c.website ? `<a href="${escapeHtml(c.website)}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(c.name)}</strong></a>` : `<strong>${escapeHtml(c.name)}</strong>`}${hiddenBadge}</div>${(c.areas || []).length ? `<div class="area-tags">${c.areas.map((a) => `<span class="area-tag">${escapeHtml(a)}</span>`).join('')}</div>` : ''}</div></td>
          ${deadlineCell(c.applicationDeadline, '申し込み期限', false)}
          ${deadlineCell(c.abstractDeadline, '抄録提出期限', true)}
          ${deadlineCell(c.manuscriptDeadline, '原稿提出期限', true)}
          ${deadlineCell(c.startDate, '開始日', false)}
          ${deadlineCell(c.endDate, '終了日', true)}
          <td data-label="場所">${escapeHtml(c.location || '—')}</td>
          ${actions.replace('<td class="actions">', '<td class="actions" data-label="操作">')}
        </tr>`;
    })
    .join('');
}

/**
 * Navigate to `url` the way `target="_blank"` would: try opening a new tab,
 * fall back to navigating the top window, and finally the current window.
 * Used when embedded in an iframe that may block popups or have restrictive sizing.
 */
function openInNewContext(url) {
  let opened = null;
  try {
    opened = window.open(url, '_blank');
  } catch (e) {
    opened = null;
  }
  if (opened) return;
  try {
    if (window.top && window.top !== window) {
      window.top.location.href = url;
      return;
    }
  } catch (e) {
    // ignore cross-origin access error
  }
  location.href = url;
}

function isEnded(conf) {
  if (!conf || !conf.endDate) return false;
  const end = (conf.endDate || '').slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  return end < today;
}

function getNextDeadlineValue(conf) {
  if (!conf) return '';
  const keys = ['applicationDeadline', 'abstractDeadline', 'manuscriptDeadline'];
  const dates = keys
    .map((k) => (conf[k] ? conf[k].slice(0, 10) : null))
    .filter(Boolean);
  if (!dates.length) return '';
  return dates.sort()[0];
}

function sortConferences() {
  if (!sortKey) return;
  allConferences.sort((a, b) => {
    let va, vb;
    if (sortKey === 'nextDeadline') {
      va = getNextDeadlineValue(a) || '';
      vb = getNextDeadlineValue(b) || '';
    } else {
      va = a[sortKey] || '';
      vb = b[sortKey] || '';
    }
    if (!va && !vb) return 0;
    if (!va) return 1 * sortDir;
    if (!vb) return -1 * sortDir;
    if (va < vb) return -1 * sortDir;
    if (va > vb) return 1 * sortDir;
    return 0;
  });
}

function isNonVisible(conf) {
  return !!(conf.isHidden || isEnded(conf));
}

function detectAllHiddenTags(list) {
  // Find tags where all records are non-visible (isHidden or ended)
  if (!Array.isArray(list) || !list.length) return [];
  const groups = new Map();
  list.forEach((c) => {
    const t = c.tag && String(c.tag).trim();
    if (!t) return;
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(c);
  });

  const results = [];
  groups.forEach((items, tag) => {
    // If every item is non-visible, report
    const allHidden = items.every((it) => isNonVisible(it));
    if (!allHidden) return;
    // Find latest item by date (startDate or endDate)
    const latest = items
      .slice()
      .sort((a, b) => {
        const da = (a.startDate || a.endDate || '').slice(0, 10) || '';
        const db = (b.startDate || b.endDate || '').slice(0, 10) || '';
        if (!da && !db) return 0;
        if (!da) return 1;
        if (!db) return -1;
        return da < db ? -1 : da > db ? 1 : 0;
      })
      .slice(-1)[0];
    results.push({ tag, latest, items });
  });
  return results;
}

/** Render the tag list opened from the "all records hidden" notice. */
function renderMissingTagsModal() {
  const body = document.getElementById('hidden-modal-body');
  if (!missingTags.length) {
    body.innerHTML = '<p class="hint">該当するタグはありません。</p>';
    return;
  }
  const isAdmin = currentUser && currentUser.isAdmin;
  const rows = missingTags.map((m) => {
    const latest = m.latest;
    const name = latest && latest.website ? `<a href="${escapeHtml(latest.website)}" target="_blank" rel="noopener noreferrer">${escapeHtml(latest.name)}</a>` : escapeHtml(latest && latest.name || m.tag);
    const dates = escapeHtml((latest && [latest.startDate, latest.endDate].filter(Boolean).join(' ~ ')) || '日付未設定');
    const deleteTag = isAdmin
      ? ` <button class="btn btn-danger btn-sm" data-action="delete-tag" data-tag="${escapeHtml(m.tag)}">タグごと削除（${m.items.length}件）</button>`
      : '';
    return `<tr data-tag="${escapeHtml(m.tag)}"><td>${name}</td><td>${escapeHtml(m.tag)}</td><td class="dates">${dates}</td><td class="actions"><button class="btn btn-sm" data-action="view-tag" data-tag="${escapeHtml(m.tag)}">過去の記録を見る</button>${deleteTag}</td></tr>`;
  }).join('\n');
  body.innerHTML = `
    <div class="hidden-table-wrap">
      <table class="hidden-list">
        <thead><tr><th>代表名</th><th>タグ</th><th>日付</th><th>操作</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

/** Permanently delete every record of a tag after confirmation, then refresh the list. */
async function confirmAndDeleteTag(tag) {
  const entry = missingTags.find((m) => m.tag === tag);
  if (!entry) return;
  const shown = entry.items.slice(0, 10).map((c) => `・${c.name}`).join('\n');
  const rest = entry.items.length > 10 ? `\n…ほか${entry.items.length - 10}件` : '';
  if (!confirm(`タグ「${tag}」の${entry.items.length}件をすべて完全に削除しますか？\n\n${shown}${rest}\n\nこの操作は取り消せません。`)) return;
  try {
    await api(`/api/conferences/by-tag/${encodeURIComponent(tag)}`, { method: 'DELETE' });
  } catch (err) {
    alert(err.message);
  }
  try {
    await loadConferences();
    renderMissingTagsModal();
  } catch (err) {
    alert(err.message);
  }
}

function renderAll(list) {
  // Detect tags where all records are non-visible and notify editors/admins
  try {
    missingTags = currentUser ? detectAllHiddenTags(list || []) : [];
    const noticeEl = document.getElementById('missing-next-notice');
    if (noticeEl) {
      if (missingTags.length) {
        noticeEl.hidden = false;
        const examples = missingTags.slice(0, 5).map((m) => escapeHtml(m.tag)).join(', ');
        noticeEl.innerHTML = `未登録（全記録非表示）の学会タグ: <strong>${missingTags.length}</strong> 件。` +
          ` <span class="hint">${examples}${missingTags.length>5? '…':''}</span>` +
          ` <button id="btn-open-missing-tags" class="btn btn-sm">過去の学会情報を見る</button>`;
        // attach handler
        setTimeout(() => {
          const btn = document.getElementById('btn-open-missing-tags');
          if (btn) {
            btn.addEventListener('click', () => {
              document.getElementById('hidden-modal-backdrop').hidden = false;
              renderMissingTagsModal();
            });
          }
        }, 10);
      } else {
        noticeEl.hidden = true;
        noticeEl.innerHTML = '';
      }
    }
  } catch (e) {
    console.error('detect missing tags failed', e);
  }

  // Filter out conferences that have already ended for main listing
  allConferences = (list || []).filter((c) => !isEnded(c));
  renderAreaFilter();
  renderTables();
}

/** Sort and draw the tables. The notice above them needs the unfiltered list, so renderAll owns it. */
function renderTables() {
  sortConferences();
  renderTable('domestic', allConferences, 'tbody-domestic');
  renderTable('international', allConferences, 'tbody-international');
  // Adjust layout when table content causes overflow
  checkTableOverflow();
}

async function loadConferences() {
  // Only request hidden data when current user is admin
  const includeHidden = currentUser && currentUser.isAdmin ? '1' : '0';
  const data = await api(`/api/conferences?includeHidden=${includeHidden}`);
  renderAll(data.conferences);
}

function setLiveStatus(connected) {
  const el = document.getElementById('live-status');
  if (!el) return;
  el.classList.toggle('connected', connected);
  el.classList.toggle('disconnected', !connected);
  el.querySelector('.live-label').textContent = connected
    ? 'リアルタイム接続中'
    : 'オフライン';
}

function connectSocket() {
  if (typeof io === 'undefined') {
    setLiveStatus(false);
    return null;
  }
  const socket = io({ path: '/socket.io' });
  socket.on('connect', () => {
    setLiveStatus(true);
    // Catch up on anything missed while disconnected
    if (currentUser) loadSuggestions();
  });
  // Sent to signed-in pages only, with no content: fetch the list through the API
  socket.on('suggestions:changed', () => {
    if (currentUser) loadSuggestions();
  });
  socket.on('disconnect', () => setLiveStatus(false));
  socket.on('conferences:update', (payload) => {
    if (payload && Array.isArray(payload.conferences)) {
      // Public socket list excludes hidden; if logged in, re-fetch full list
      if (currentUser) {
        loadConferences().catch(console.error);
      } else {
        renderAll(payload.conferences);
      }
    }
  });
  return socket;
}

// Detect if any table's content overflows its container and switch to stacked layout
function debounce(fn, wait) {
  let t = null;
  return (...args) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => fn(...args), wait);
  };
}

function checkTableOverflow() {
  try {
    const wraps = Array.from(document.querySelectorAll('.table-wrap'));
    let shouldStack = false;
    wraps.forEach((w) => {
      const table = w.querySelector('table.data');
      if (!table) return;
      // Prefer per-row measurement: if any data row's scrollWidth exceeds the wrap width,
      // that row cannot be displayed horizontally without overflow -> switch to stacked.
      const tbody = table.tBodies && table.tBodies[0];
      if (tbody && tbody.rows && tbody.rows.length) {
        for (let i = 0; i < tbody.rows.length; i++) {
          const row = tbody.rows[i];
          // Some environments may report small rounding differences, allow 1px tolerance
          if (row.scrollWidth > w.clientWidth + 1) {
            shouldStack = true;
            break;
          }
        }
      } else {
        // Fallback to table-level check
        if (table.scrollWidth > w.clientWidth + 1) {
          shouldStack = true;
        }
      }
    });
    if (shouldStack) document.body.classList.add('stacked-table');
    else document.body.classList.remove('stacked-table');
  } catch (e) {
    // ignore errors in detection
  }
}

window.addEventListener('resize', debounce(checkTableOverflow, 150));

function setupSorting() {
  const ths = Array.from(document.querySelectorAll('table.data thead th[data-sort-key]'));
  const select = document.getElementById('sort-select');

  function clearIndicators() {
    ths.forEach((t) => {
      t.querySelectorAll('.sort-indicator').forEach((s) => s.remove());
    });
  }

  ths.forEach((th) => {
    // store original text
    th.dataset.orig = th.textContent.trim();
    th.addEventListener('click', () => {
      const key = th.dataset.sortKey;
      if (sortKey === key) {
        sortDir = -sortDir; // toggle
      } else {
        sortKey = key;
        sortDir = 1;
      }
      // update indicators
      clearIndicators();
      const ind = document.createElement('span');
      ind.className = 'sort-indicator';
      ind.textContent = sortDir === 1 ? ' ▲' : ' ▼';
      th.appendChild(ind);

      // reflect in select if present
      if (select) select.value = sortKey;

      renderTables();
    });
  });

  if (select) {
    // set initial select value
    select.value = sortKey || '';
    select.addEventListener('change', () => {
      const key = select.value || null;
      sortKey = key;
      sortDir = 1;
      clearIndicators();
      // if key corresponds to a header, mark it
      const match = ths.find((t) => t.dataset.sortKey === key);
      if (match) {
        const ind = document.createElement('span');
        ind.className = 'sort-indicator';
        ind.textContent = ' ▲';
        match.appendChild(ind);
      }
      renderTables();
    });
  }
}

/* ---------- Modal form ---------- */

function openModal(conference) {
  pendingSuggestionId = null; // set again by openSuggestionInForm when it opens the form
  const backdrop = document.getElementById('modal-backdrop');
  const form = document.getElementById('conf-form');
  const title = document.getElementById('modal-title');
  const errEl = document.getElementById('form-error');
  errEl.textContent = '';

  form.reset();
  form.elements.id.value = conference ? conference.id : '';
  title.textContent = conference ? '学会情報の編集' : '学会情報の追加';

  if (conference) {
    form.elements.name.value = conference.name || '';
    form.elements.type.value = conference.type || 'domestic';
    form.elements.applicationDeadline.value = (conference.applicationDeadline || '').slice(0, 10);
    form.elements.abstractDeadline.value = (conference.abstractDeadline || '').slice(0, 10);
    form.elements.manuscriptDeadline.value = (conference.manuscriptDeadline || '').slice(0, 10);
    form.elements.startDate.value = (conference.startDate || '').slice(0, 10);
    form.elements.endDate.value = (conference.endDate || '').slice(0, 10);
    form.elements.location.value = conference.location || '';
    if (form.elements.website) form.elements.website.value = conference.website || '';
    if (form.elements.tag) form.elements.tag.value = conference.tag || '';
    form.elements.areas.value = (conference.areas || []).join(', ');
  }
  renderAreaSuggestions();
  formOriginalTag = conference ? conference.tag || '' : '';
  areasBeforeAutofill = null;
  renderAreaTagHint();
  loadTagInfo();
  formSnapshot = JSON.stringify(formToBody(form));
  backdrop.hidden = false;
  form.elements.name.focus();
}

function closeModal() {
  document.getElementById('modal-backdrop').hidden = true;
}

/** Close the edit modal on user request, asking first if the form was changed. */
function requestCloseModal() {
  const form = document.getElementById('conf-form');
  if (JSON.stringify(formToBody(form)) !== formSnapshot && !confirm('変更を破棄しますか？')) return;
  closeModal();
}


function formToBody(form) {
  return {
    name: form.elements.name.value.trim(),
    type: form.elements.type.value,
    applicationDeadline: form.elements.applicationDeadline.value || null,
    abstractDeadline: form.elements.abstractDeadline.value || null,
    manuscriptDeadline: form.elements.manuscriptDeadline.value || null,
    startDate: form.elements.startDate.value || null,
    endDate: form.elements.endDate.value || null,
    website: form.elements.website ? form.elements.website.value.trim() : '',
    tag: form.elements.tag ? form.elements.tag.value.trim() : '',
    areas: form.elements.areas.value.trim(),
    location: form.elements.location.value.trim(),
  };
}

async function onSubmitForm(e) {
  e.preventDefault();
  const form = e.target;
  const errEl = document.getElementById('form-error');
  errEl.textContent = '';
  const id = form.elements.id.value;
  const body = formToBody(form);
  // Tags not loaded means blank may just be an autofill that never happened.
  // Blank applies to the whole tag, so leave that case to the server.
  if (!tagInfo && !body.areas) delete body.areas;

  try {
    if (id) {
      await api(`/api/conferences/${id}`, { method: 'PUT', body });
    } else {
      await api('/api/conferences', { method: 'POST', body });
    }
    if (pendingSuggestionId != null) {
      const suggestionId = pendingSuggestionId;
      pendingSuggestionId = null;
      await api(`/api/suggestions/${suggestionId}/applied`, { method: 'POST' }).catch(console.error);
      loadSuggestions();
    }
    closeModal();
    await loadConferences();
  } catch (err) {
    errEl.textContent = err.message;
  }
}

/**
 * In an iframe the host page may show only part of this document, so position:
 * fixed alone can put a modal's buttons off screen. Keep modals within the part
 * of the frame that is actually visible (works for cross-origin hosts too).
 *
 * Watching the whole document isn't enough: in a frame taller than the window,
 * the visible ratio stays constant while the host scrolls, so no event fires.
 * Thin bands down the page do cross the window edge as it scrolls. Only fully
 * visible bands count, which errs on the side of staying inside the window.
 */
function fitModalsToVisibleFrame() {
  if (window.self === window.top || !('IntersectionObserver' in window)) return;
  const BAND_HEIGHT = 32;
  const root = document.documentElement;
  const visibleBands = new Set();

  function applyVisibleArea() {
    if (!visibleBands.size) return;
    const rects = [...visibleBands].map((band) => band.getBoundingClientRect());
    const top = Math.max(0, Math.min(...rects.map((r) => r.top)));
    const bottom = Math.min(window.innerHeight, Math.max(...rects.map((r) => r.bottom)));
    root.style.setProperty('--frame-hidden-top', `${top}px`);
    root.style.setProperty('--frame-hidden-bottom', `${window.innerHeight - bottom}px`);
    root.classList.add('frame-fitted');
  }

  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting && entry.intersectionRatio >= 1) visibleBands.add(entry.target);
      else visibleBands.delete(entry.target);
    });
    applyVisibleArea();
  }, { threshold: [0, 1] });

  const layer = document.createElement('div');
  layer.style.cssText = 'position:absolute;top:0;left:0;width:1px;visibility:hidden;pointer-events:none';
  document.body.appendChild(layer);

  function syncBands() {
    // Round down: bands must never extend the page, or the height reported to
    // the host would grow, resize the frame, and add more bands in a loop.
    const count = Math.floor(Math.max(document.body.offsetHeight, window.innerHeight) / BAND_HEIGHT);
    while (layer.children.length < count) {
      const band = document.createElement('div');
      band.style.cssText = `position:absolute;left:0;width:1px;height:${BAND_HEIGHT}px;top:${layer.children.length * BAND_HEIGHT}px`;
      layer.appendChild(band);
      observer.observe(band);
    }
    while (layer.children.length > count) {
      const band = layer.lastElementChild;
      observer.unobserve(band);
      visibleBands.delete(band);
      band.remove();
    }
  }

  syncBands();
  if ('ResizeObserver' in window) new ResizeObserver(syncBands).observe(document.body);
  window.addEventListener('resize', () => {
    syncBands();
    applyVisibleArea();
  });
  window.addEventListener('scroll', applyVisibleArea, { passive: true });
}

/** Permanently delete after confirmation. Resolves true if the record was deleted. */
async function confirmAndDelete(id, name) {
  if (!confirm(`「${name}」を完全に削除しますか？\nこの操作は取り消せません。`)) return false;
  try {
    await api(`/api/conferences/${id}`, { method: 'DELETE' });
    await loadConferences();
    return true;
  } catch (err) {
    alert(err.message);
    return false;
  }
}

function onTableClick(e) {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const id = parseInt(btn.dataset.id, 10);
  const action = btn.dataset.action;
  const conf = allConferences.find((c) => c.id === id);

  if (action === 'edit' && conf) {
    openModal(conf);
  } else if (action === 'hide') {
    api(`/api/conferences/${id}/hide`, { method: 'POST' })
      .then(() => loadConferences())
      .catch((err) => alert(err.message));
  } else if (action === 'unhide') {
    api(`/api/conferences/${id}/unhide`, { method: 'POST' })
      .then(() => loadConferences())
      .catch((err) => alert(err.message));
  } else if (action === 'delete') {
    confirmAndDelete(id, btn.dataset.name);
  }
}

/* ---------- Suggestions ---------- */

const SUGGESTION_KINDS = { text: '文章から', next_url: '次回のページ', page_update: 'サイトの更新', tagging: 'タグ・分野', area_change: '分野の統廃合' };
const FIELD_LABELS = {
  name: '学会名',
  type: '区分',
  tag: 'タグ',
  areas: '分野',
  applicationDeadline: '申込期限',
  abstractDeadline: '抄録提出期限',
  manuscriptDeadline: '原稿提出期限',
  startDate: '開始日',
  endDate: '終了日',
  location: '場所',
  website: 'ウェブサイト',
};
let suggestionState = { suggestions: [], llmEnabled: false };
let pendingSuggestionId = null; // a suggestion being saved through the form

function formatFieldValue(key, value) {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return '—';
  if (key === 'type') return value === 'domestic' ? '国内' : '国際';
  if (Array.isArray(value)) return value.join(', ');
  return String(value);
}

/** An area change touches many conferences, so it shows which, and has no form to adjust it in. */
function areaChangeCard(s) {
  const { areaFrom, areaTo, areaToIsNew } = s.fields;
  const names = areaFrom.map((area) => `「${area}」`).join('');
  const title = areaTo ? `${names}を「${areaTo}」${areaToIsNew ? '（新しい分野）' : ''}に統合` : `${names}を廃止`;
  const on = [...s.affected.tags, ...s.affected.untagged].join(', ');
  return `<article class="suggestion" data-id="${s.id}">
        <div class="suggestion-head"><span class="badge badge-pending">${SUGGESTION_KINDS[s.kind]}</span> <strong>${escapeHtml(title)}</strong></div>
        <div class="hint">出典: AIによる分類${s.evidence ? `<br>「${escapeHtml(s.evidence)}」` : ''}<br>変更される学会（非表示・終了を含む${s.affected.count}件）: ${escapeHtml(on)}</div>
        <div class="suggest-actions">
          <button type="button" class="btn btn-sm" data-suggest="apply">適用</button>
          <button type="button" class="btn btn-ghost btn-sm" data-suggest="dismiss">却下</button>
        </div>
      </article>`;
}

function renderSuggestions() {
  const list = document.getElementById('suggest-list');
  const items = suggestionState.suggestions;
  const badge = document.getElementById('suggestion-count');
  badge.hidden = !items.length;
  badge.textContent = items.length;
  if (!items.length) {
    list.innerHTML = '<p class="hint">確認待ちの提案はありません。</p>';
    return;
  }
  list.innerHTML = items
    .map((s) => {
      if (s.kind === 'area_change') return areaChangeCard(s);
      const isNew = s.conferenceId == null;
      const title = isNew ? `新規: ${s.fields.name || '（名前なし）'}` : s.current.name;
      const rows = Object.keys(FIELD_LABELS)
        .filter((key) => s.fields[key] !== undefined)
        .map(
          (key) => `<tr><th>${FIELD_LABELS[key]}</th>${isNew ? '' : `<td>${escapeHtml(formatFieldValue(key, s.current[key]))}</td>`}<td class="suggest-new">${escapeHtml(formatFieldValue(key, s.fields[key]))}</td></tr>`
        )
        .join('');
      const source = s.kind === 'tagging'
        ? 'AIによる分類'
        : /^https?:\/\//.test(s.source)
        ? `<a href="${escapeHtml(s.source)}" target="_blank" rel="noopener noreferrer">${escapeHtml(s.source)}</a>`
        : escapeHtml(s.source);
      return `<article class="suggestion" data-id="${s.id}">
        <div class="suggestion-head"><span class="badge badge-pending">${SUGGESTION_KINDS[s.kind] || s.kind}</span> <strong>${escapeHtml(title)}</strong></div>
        <div class="hint">出典: ${source}${s.evidence ? `<br>「${escapeHtml(s.evidence)}」` : ''}</div>
        <table class="suggest-table"><thead><tr><th>項目</th>${isNew ? '' : '<th>現在</th>'}<th>提案</th></tr></thead><tbody>${rows}</tbody></table>
        <div class="suggest-actions">
          <button type="button" class="btn btn-sm" data-suggest="apply">適用</button>
          <button type="button" class="btn btn-secondary btn-sm" data-suggest="form">フォームで確認</button>
          <button type="button" class="btn btn-ghost btn-sm" data-suggest="dismiss">却下</button>
        </div>
      </article>`;
    })
    .join('');
}

async function loadSuggestions() {
  if (!currentUser) return;
  try {
    suggestionState = await api('/api/suggestions');
  } catch (err) {
    console.error(err);
    return;
  }
  const read = document.getElementById('btn-suggest-read');
  const text = document.getElementById('suggest-text');
  read.disabled = text.disabled = !suggestionState.llmEnabled;
  for (const id of ['btn-suggest-tagging', 'btn-suggest-areas']) document.getElementById(id).disabled = !suggestionState.llmEnabled;
  document.getElementById('suggest-llm-hint').textContent = suggestionState.llmEnabled
    ? `貼り付けた文章はAI（${suggestionState.llmProvider}）に送られて読み取られます。メールアドレスと電話番号は送る前に伏せます。読み取った内容は提案として下に並び、確認してから反映します。`
    : '文章からの読み取りは、サーバーにAIのAPIキーが設定されると使えます。サイトの確認による提案は届きます。';
  const when = (run) => (run ? `${run.day}${run.manual ? '（手動）' : ''}` : 'まだありません');
  document.getElementById('watch-status').textContent = suggestionState.watching
    ? 'サイトを確認中です…'
    : `最終確認: サイト ${when(suggestionState.lastRun)} ／ 次回開催・タグ ${when(suggestionState.lastDailyRun)}`;
  renderSuggestions();
}

/**
 * Work runs in the background on the server, past any proxy's time limit;
 * ask for its result every two seconds until it is done.
 */
async function waitForJob(jobId, onTick) {
  const started = Date.now();
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const result = await api(`/api/suggestions/jobs/${jobId}`);
    if (result.status !== 'running') return result;
    if (Date.now() - started > 5 * 60 * 1000) throw new Error('処理が終わりませんでした。しばらくしてから「更新の提案」を開き直してください');
    onTick(Math.round((Date.now() - started) / 1000));
  }
}

/** Open the edit form filled in with a suggestion, so it can be adjusted before saving. */
function openSuggestionInForm(s) {
  document.getElementById('suggest-modal-backdrop').hidden = true;
  if (s.conferenceId != null) {
    openModal({ ...s.current, ...s.fields });
  } else {
    openModal({ type: 'international', ...s.fields });
    document.getElementById('conf-form').elements.id.value = '';
    document.getElementById('modal-title').textContent = '提案から学会情報を追加';
  }
  pendingSuggestionId = s.id;
}

function setupSuggestions() {
  const button = document.getElementById('btn-suggestions');
  if (!currentUser) return;
  button.hidden = false;
  const backdrop = document.getElementById('suggest-modal-backdrop');
  const status = document.getElementById('suggest-status');
  const close = () => {
    backdrop.hidden = true;
  };
  button.addEventListener('click', () => {
    backdrop.hidden = false;
    status.textContent = '';
    loadSuggestions();
  });
  document.getElementById('btn-close-suggest').addEventListener('click', close);
  closeOnBackdropClick(backdrop, close);

  // Everything that calls the AI is for admins; editors review what arrives
  document.getElementById('suggest-ai').hidden = !currentUser.isAdmin;
  document.getElementById('suggest-admin-only').hidden = currentUser.isAdmin;
  const startCheck = (buttonId, what, message) => {
    const btn = document.getElementById(buttonId);
    btn.hidden = !currentUser.isAdmin;
    btn.addEventListener('click', async () => {
      try {
        await api('/api/suggestions/check', { method: 'POST', body: { what } });
        document.getElementById('watch-status').textContent = message;
      } catch (err) {
        alert(err.message);
      }
    });
  };
  startCheck('btn-watch-now', 'pages', 'サイトの確認を始めました。数分後に開き直してください。');
  startCheck('btn-daily-now', 'daily', '次回開催とタグ・分野の確認を始めました。数分後に開き直してください。');

  /** A button that has the AI look over the list, then shows how many suggestions came of it. */
  const askButton = (buttonId, url, working, nothingToAsk) => {
    const btn = document.getElementById(buttonId);
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      status.textContent = working;
      try {
        const { jobId } = await api(url, { method: 'POST' });
        const result = await waitForJob(jobId, (seconds) => {
          status.textContent = `${working}（${seconds}秒）`;
        });
        const by = result.model ? `（${result.model}）` : '';
        status.textContent = result.nothingToAsk
          ? nothingToAsk
          : by + (result.created.length ? `${result.created.length}件の提案を作りました。内容を確認してください。` : '提案できるものはありませんでした。');
        await loadSuggestions();
      } catch (err) {
        status.textContent = err.message;
      } finally {
        btn.disabled = !suggestionState.llmEnabled;
      }
    });
  };
  askButton('btn-suggest-tagging', '/api/suggestions/tagging', 'AIがタグと分野を考えています…', 'タグと分野はすべて設定済みか、確認待ちです。');
  askButton('btn-suggest-areas', '/api/suggestions/area-changes', 'AIが分野の統廃合を考えています…', '分野が2つ以上登録されると使えます。');

  const read = document.getElementById('btn-suggest-read');
  read.addEventListener('click', async () => {
    const text = document.getElementById('suggest-text');
    if (!text.value.trim()) {
      status.textContent = '文章を貼り付けてください。';
      return;
    }
    read.disabled = true;
    status.textContent = '読み取り中です…（数十秒かかることがあります）';
    try {
      const { jobId } = await api('/api/suggestions/from-text', { method: 'POST', body: { text: text.value } });
      const result = await waitForJob(jobId, (seconds) => {
        status.textContent = `読み取り中です…（${seconds}秒）`;
      });
      text.value = '';
      const by = result.model ? `（${result.model}）` : '';
      status.textContent = by + (result.created.length
        ? `${result.created.length}件の提案を作りました。内容を確認してください。`
        : result.found
          ? '読み取った情報は、登録済みの内容と同じでした。'
          : '学会の情報は見つかりませんでした。');
      await loadSuggestions();
    } catch (err) {
      status.textContent = err.message;
    } finally {
      read.disabled = !suggestionState.llmEnabled;
    }
  });

  document.getElementById('suggest-list').addEventListener('click', async (e) => {
    const action = e.target.closest('[data-suggest]');
    if (!action) return;
    const id = Number(action.closest('.suggestion').dataset.id);
    const s = suggestionState.suggestions.find((x) => x.id === id);
    if (!s) return;
    if (action.dataset.suggest === 'form') {
      openSuggestionInForm(s);
      return;
    }
    action.disabled = true;
    try {
      await api(`/api/suggestions/${id}/${action.dataset.suggest === 'apply' ? 'apply' : 'dismiss'}`, { method: 'POST' });
      await Promise.all([loadSuggestions(), loadConferences()]);
    } catch (err) {
      alert(err.message);
      action.disabled = false;
    }
  });

  loadSuggestions();
}

/** The dialog that builds a subscription URL for calendar apps. */
function setupCalendarModal() {
  const backdrop = document.getElementById('calendar-modal-backdrop');
  const typeSelect = document.getElementById('calendar-type');
  const includeSelect = document.getElementById('calendar-include');
  const urlInput = document.getElementById('calendar-url');
  const copyBtn = document.getElementById('btn-calendar-copy');

  function update() {
    const params = new URLSearchParams();
    if (typeSelect.value) params.set('type', typeSelect.value);
    if (includeSelect.value) params.set('include', includeSelect.value);
    const query = params.toString();
    urlInput.value = `${location.origin}/api/conferences/calendar.ics${query ? `?${query}` : ''}`;
    // Google's cid parameter is reported to reject https:// feed URLs but accept webcal://
    const webcalUrl = urlInput.value.replace(/^https?:/, 'webcal:');
    document.getElementById('calendar-google').href =
      `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcalUrl)}`;
    copyBtn.textContent = 'URLをコピー';
  }

  document.getElementById('btn-calendar').addEventListener('click', () => {
    update();
    backdrop.hidden = false;
  });
  typeSelect.addEventListener('change', update);
  includeSelect.addEventListener('change', update);
  urlInput.addEventListener('focus', () => urlInput.select());
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(urlInput.value);
      copyBtn.textContent = 'コピーしました';
    } catch {
      // Clipboard access can be refused, such as in an iframe or over plain HTTP
      urlInput.focus();
      urlInput.select();
      copyBtn.textContent = '選択中のURLをコピーしてください';
    }
  });
  const close = () => {
    backdrop.hidden = true;
  };
  document.getElementById('btn-close-calendar').addEventListener('click', close);
  closeOnBackdropClick(backdrop, close);
}

function setupEditorUI() {
  const addBtn1 = document.getElementById('btn-add-conference1');
  const addBtn2 = document.getElementById('btn-add-conference2');
  const viewHiddenBtn = document.getElementById('btn-view-hidden');
  setupCalendarModal();
  setupSuggestions();
  setupAreaFilter();
  document.getElementById('btn-api').addEventListener('click', (e) => {
    // In a frame, leave it rather than replacing the embedded list
    if (window.self === window.top) return;
    e.preventDefault();
    openInNewContext(e.currentTarget.href);
  });
  const embedAuth = document.getElementById('embed-auth');
  if (embedAuth) {
    // The site header (with its login links) is removed inside an iframe, so
    // anonymous embedded viewers get these links instead.
    embedAuth.hidden = !!currentUser || window.self === window.top;
    embedAuth.addEventListener('click', (e) => {
      const link = e.target.closest('a');
      if (!link) return;
      e.preventDefault();
      openInNewContext(link.href);
    });
  }
  if (addBtn1) {
    // Always attach handler: redirect viewers to login, editors open the modal
    addBtn1.addEventListener('click', () => {
      if (!currentUser) {
        openInNewContext('/login.html');
        return;
      }
      openModal(null);
    });
    // visibility toggled based on auth state
    addBtn1.hidden = !currentUser;
  }
  if (addBtn2) {
    // Always attach handler: redirect viewers to login, editors open the modal
    addBtn2.addEventListener('click', () => {
      if (!currentUser) {
        openInNewContext('/login.html');
        return;
      }
      openModal(null);
    });
    // visibility toggled based on auth state
    addBtn2.hidden = !currentUser;
  }

  if (viewHiddenBtn) {
    viewHiddenBtn.addEventListener('click', async () => {
      if (!currentUser || !currentUser.isAdmin) {
        openInNewContext('/login.html');
        return;
      }
      // Embedded in an iframe: open the site in a new tab (target=_blank
      // equivalent) instead of showing the modal inline, since the parent
      // frame may not have room to display it. The admin can click the
      // button again once there.
      if (window.self !== window.top) {
        openInNewContext('/');
        return;
      }
      const backdrop = document.getElementById('hidden-modal-backdrop');
      const body = document.getElementById('hidden-modal-body');
      body.innerHTML = '<p class="hint">読み込み中…</p>';
      backdrop.hidden = false;
      try {
        const data = await api('/api/conferences?includeHidden=1');
        // Consider both explicitly hidden and automatically hidden (ended) as "hidden"
        const hidden = (data.conferences || []).filter((c) => c.isHidden || isEnded(c));
        if (!hidden.length) {
          body.innerHTML = '<p class="hint">非表示の学会はありません。</p>';
        } else {
          // Render a compact table for easier scanning and action
          const rows = hidden.map((c) => {
            const name = c.website
              ? `<a href="${escapeHtml(c.website)}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.name)}</a>`
              : `${escapeHtml(c.name)}`;
            const tag = escapeHtml(c.tag || '');
            const dates = escapeHtml([c.startDate, c.endDate].filter(Boolean).join(' ~ ') || '日付未設定');
            const loc = escapeHtml(c.location || '—');
            return `<tr data-id="${c.id}">
              <td class="name">${name}</td>
              <td class="tag">${tag}</td>
              <td class="dates">${dates}</td>
              <td class="loc">${loc}</td>
              <td class="actions">
                <button class="btn btn-sm" data-action="edit" data-id="${c.id}">編集</button>
                <button class="btn btn-secondary btn-sm" data-action="unhide" data-id="${c.id}">再表示</button>
                ${deleteButton(c)}
              </td>
            </tr>`;
          }).join('\n');

          body.innerHTML = `
            <div class="hidden-table-wrap">
              <table class="hidden-list">
                <thead>
                  <tr><th>学会名</th><th>タグ</th><th>日付</th><th>場所</th><th>操作</th></tr>
                </thead>
                <tbody>
                  ${rows}
                </tbody>
              </table>
            </div>
          `;
        }
      } catch (err) {
        body.innerHTML = `<p class="flash flash-error">読み込みに失敗しました: ${escapeHtml(err.message)}</p>`;
      }
    });
    viewHiddenBtn.hidden = !(currentUser && currentUser.isAdmin);
  }

  if (currentUser) {
    document.getElementById('conf-form').addEventListener('submit', onSubmitForm);
    document.getElementById('btn-cancel-modal').addEventListener('click', requestCloseModal);
    document.getElementById('f-areas').addEventListener('input', () => {
      areasBeforeAutofill = null; // typed by hand now, so keep it
      renderAreaSuggestions();
    });
    document.getElementById('f-tag').addEventListener('input', onTagInput);
    document.getElementById('area-suggestions').addEventListener('click', (e) => {
      const chip = e.target.closest('.area-chip');
      if (!chip) return;
      const input = document.getElementById('f-areas');
      input.value = [...splitAreas(input.value), chip.dataset.area].join(', ');
      areasBeforeAutofill = null;
      renderAreaSuggestions();
      input.focus();
    });
    closeOnBackdropClick(document.getElementById('modal-backdrop'), requestCloseModal);
  }

  const closeHidden = document.getElementById('btn-close-hidden');
  const hiddenBackdrop = document.getElementById('hidden-modal-backdrop');
  const closeHiddenModal = () => {
    hiddenBackdrop.hidden = true;
  };
  if (closeHidden) closeHidden.addEventListener('click', closeHiddenModal);
  closeOnBackdropClick(hiddenBackdrop, closeHiddenModal);

  document.addEventListener('keydown', (e) => {
    // During Japanese input, Esc cancels the conversion rather than the modal
    if (e.key !== 'Escape' || e.isComposing) return;
    if (!document.getElementById('modal-backdrop').hidden) requestCloseModal();
    else if (!hiddenBackdrop.hidden) closeHiddenModal();
    else if (!document.getElementById('suggest-modal-backdrop').hidden) document.getElementById('suggest-modal-backdrop').hidden = true;
    else document.getElementById('calendar-modal-backdrop').hidden = true;
  });

  // Delegate click handling inside hidden modal for edit/unhide actions
  const hiddenBody = document.getElementById('hidden-modal-body');
  if (hiddenBody) {
    hiddenBody.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const id = parseInt(btn.dataset.id, 10);
      if (action === 'edit') {
        document.getElementById('hidden-modal-backdrop').hidden = true;
        const conf = allConferences.find((c) => c.id === id);
        if (conf) {
          openModal(conf);
        } else {
          api(`/api/conferences/${id}`).then((res) => {
            if (res && res.conference) openModal(res.conference);
          }).catch((err) => alert(err.message));
        }
      } else if (action === 'unhide') {
        if (!confirm('この学会を再表示しますか？（必要であれば日付を更新してください）')) return;
        api(`/api/conferences/${id}/unhide`, { method: 'POST' })
          .then(() => {
            // refresh both hidden modal and main list
            viewHiddenBtn.click();
            loadConferences();
            alert('再表示しました（必要なら日付を編集してください）。');
          })
          .catch((err) => alert(err.message));
      } else if (action === 'delete') {
        confirmAndDelete(id, btn.dataset.name).then((deleted) => {
          if (deleted) viewHiddenBtn.click(); // refresh the modal's list
        });
      } else if (action === 'delete-tag') {
        confirmAndDeleteTag(btn.dataset.tag);
      } else if (action === 'duplicate') {
        // Duplicate: open modal prefilled but clear id for creating new record
        document.getElementById('hidden-modal-backdrop').hidden = true;
        api(`/api/conferences/${id}`).then((res) => {
          const conf = res.conference;
          if (conf) {
            openModal(conf);
            // clear id to force create
            const form = document.getElementById('conf-form');
            form.elements.id.value = '';
            document.getElementById('modal-title').textContent = '学会情報の複製（新規作成）';
          }
        }).catch((err) => alert(err.message));
      } else if (action === 'view-tag') {
        const tag = btn.dataset.tag;
        // render past records for this tag
        const backdrop = document.getElementById('hidden-modal-backdrop');
        const body = document.getElementById('hidden-modal-body');
        body.innerHTML = '<p class="hint">読み込み中…</p>';
        api(`/api/conferences?includeHidden=1`).then((data) => {
          const items = (data.conferences || []).filter((c) => (c.tag || '') === tag);
          if (!items.length) {
            body.innerHTML = '<p class="hint">該当する過去の記録はありません。</p>';
            return;
          }
          const rows = items.map((c) => `<tr><td>${c.website?`<a href="${escapeHtml(c.website)}" target="_blank">${escapeHtml(c.name)}</a>`:escapeHtml(c.name)}</td><td>${escapeHtml(c.tag||'')}</td><td class="dates">${escapeHtml([c.startDate,c.endDate].filter(Boolean).join(' ~ ')||'日付未設定')}</td><td class="actions"><button class="btn btn-sm" data-action="edit" data-id="${c.id}">編集</button> <button class="btn btn-sm" data-action="duplicate" data-id="${c.id}">複製して新規作成</button></td></tr>`).join('');
          body.innerHTML = `\n            <div class="hidden-table-wrap">\n              <table class="hidden-list">\n                <thead><tr><th>学会名</th><th>タグ</th><th>日付</th><th>操作</th></tr></thead>\n                <tbody>${rows}</tbody>\n              </table>\n            </div>\n          `;
        }).catch((err) => { body.innerHTML = `<p class="flash flash-error">読み込みに失敗しました: ${escapeHtml(err.message)}</p>`; });
      }
    });
  }

  // Always attach table click handlers so viewers can interact safely (no edit buttons shown)
  const tbodyDom = document.getElementById('tbody-domestic');
  if (tbodyDom) tbodyDom.addEventListener('click', onTableClick);
  const tbodyIntl = document.getElementById('tbody-international');
  if (tbodyIntl) tbodyIntl.addEventListener('click', onTableClick);
}

async function main() {
  fitModalsToVisibleFrame();
  currentUser = await renderNavAuth();
  setupEditorUI();
  setupSorting();
  try {
    await loadConferences();
  } catch (err) {
    console.error(err);
    document.getElementById('tbody-domestic').innerHTML =
      `<tr><td colspan="8" class="empty">読み込みに失敗しました: ${escapeHtml(err.message)}</td></tr>`;
  }
  connectSocket();
  scheduleDailyReload(1, () => {
    const modal = document.getElementById('modal-backdrop');
    const hiddenModal = document.getElementById('hidden-modal-backdrop');
    const suggestModal = document.getElementById('suggest-modal-backdrop');
    return (modal && !modal.hidden) || (hiddenModal && !hiddenModal.hidden) || (suggestModal && !suggestModal.hidden);
  });
}

document.addEventListener('DOMContentLoaded', main);
