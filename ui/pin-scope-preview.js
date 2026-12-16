'use strict';

const { ipcRenderer } = require('electron');
let latest = 0;
let list;
let labels = [];
let selected = null;

window.addEventListener('DOMContentLoaded', () => { list = document.getElementById('scopes'); }, { once: true });

ipcRenderer.on('pin-scope:render', (_event, version, nextLabels, pending) => {
  if (!list) return;
  latest = version;
  if (labels.length !== nextLabels.length || labels.some((label, i) => label !== nextLabels[i])) {
    const rows = document.createDocumentFragment();
    for (const label of nextLabels) {
      const row = document.createElement('li');
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', 'false');
      row.textContent = label;
      rows.append(row);
    }
    list.replaceChildren(rows);
    labels = nextLabels;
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
