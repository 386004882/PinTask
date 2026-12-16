'use strict';

const { ipcRenderer } = require('electron');
let latest = 0;
let list;
let rows = [];
let selected = null;

window.addEventListener('DOMContentLoaded', () => { list = document.getElementById('scopes'); }, { once: true });

const validCount = count => Number.isSafeInteger(count) && count >= 0;
ipcRenderer.on('pin-scope:render', (_event, version, nextRows, pending) => {
  if (!list || !Number.isSafeInteger(version) || version <= latest ||
      !Array.isArray(nextRows) || !Number.isSafeInteger(pending) || pending < 0 || pending >= nextRows.length ||
      !nextRows.every(row => row && typeof row.label === 'string' && validCount(row.opened) && validCount(row.total))) return;
  latest = version;
  if (rows.length !== nextRows.length || rows.some(({ label, opened, total }, i) =>
    label !== nextRows[i].label || opened !== nextRows[i].opened || total !== nextRows[i].total)) {
    const fragment = document.createDocumentFragment();
    for (const { label, opened, total } of nextRows) {
      const row = document.createElement('li');
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', 'false');
      row.setAttribute('aria-label', `${label}，已打开贴图 ${opened}，任务总数 ${total}`);
      const name = document.createElement('span');
      name.className = 'scope-label';
      name.textContent = label;
      const count = document.createElement('span');
      count.className = 'scope-count';
      count.textContent = `(${opened} / ${total})`;
      row.append(name, count);
      fragment.append(row);
    }
    list.replaceChildren(fragment);
    rows = nextRows;
  }
  selected?.setAttribute('aria-selected', 'false');
  selected = list.children[pending];
  if (!selected) return;
  selected.setAttribute('aria-selected', 'true');
  if (selected.offsetTop < list.scrollTop) list.scrollTop = selected.offsetTop;
  else if (selected.offsetTop + selected.offsetHeight > list.scrollTop + list.clientHeight) {
    list.scrollTop = selected.offsetTop + selected.offsetHeight - list.clientHeight;
  }
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (latest === version) ipcRenderer.send('pin-scope:shown', version);
  }));
});
