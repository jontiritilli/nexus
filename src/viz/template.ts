import type { VizData } from './compute.js';

export function buildDashboardHtml(data: VizData): string {
  const dataJson = JSON.stringify(data);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Nexus · Memory Visualizer</title>
<style>
:root {
  --bg: #0d1117;
  --surface: #161b22;
  --surface2: #21262d;
  --border: #30363d;
  --text: #c9d1d9;
  --muted: #8b949e;
  --accent: #58a6ff;
  --red: #f85149;
  --red-bg: #3d1010;
  --green: #3fb950;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { height: 100%; overflow: hidden; }
body {
  background: var(--bg); color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  font-size: 13px; display: flex; flex-direction: column;
}

/* ── Header ── */
#header {
  display: flex; align-items: center; gap: 10px;
  background: var(--surface); border-bottom: 1px solid var(--border);
  padding: 10px 16px; flex-shrink: 0; z-index: 10;
}
#header h1 { font-size: 13px; font-weight: 600; letter-spacing: 0.02em; }
#header .subtitle { font-size: 11px; color: var(--muted); }
#header .spacer { flex: 1; }
.hbtn {
  padding: 5px 12px; border-radius: 6px; border: 1px solid var(--border);
  background: none; color: var(--muted); cursor: pointer; font-size: 11px;
  transition: all 0.15s;
}
.hbtn:hover { background: var(--surface2); color: var(--text); }

/* ── Layout ── */
#app { display: flex; flex: 1; overflow: hidden; }

/* ── Sidebar ── */
#sidebar {
  width: 230px; min-width: 230px; background: var(--surface);
  border-right: 1px solid var(--border); display: flex; flex-direction: column;
  overflow: hidden;
}
#sidebar-inner { flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 14px; }

.s-section {}
.s-label {
  font-size: 9px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em;
  color: var(--muted); margin-bottom: 8px;
}

.stat-big { font-size: 32px; font-weight: 700; line-height: 1; color: var(--text); }
.stat-sub { font-size: 10px; color: var(--muted); margin-top: 4px; }

.type-row { display: flex; align-items: center; gap: 6px; cursor: pointer; border-radius: 4px; padding: 3px 4px; }
.type-row:hover { background: var(--surface2); }
.type-row.active { background: var(--surface2); outline: 1px solid var(--border); }
.type-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.type-name { flex: 1; color: var(--muted); font-size: 11px; }
.type-cnt { font-size: 11px; font-weight: 600; color: var(--text); }

.mem-row {
  display: flex; align-items: flex-start; gap: 6px;
  padding: 5px 6px; border-radius: 5px; cursor: pointer;
  border: 1px solid transparent; transition: background 0.1s;
}
.mem-row:hover { background: var(--surface2); border-color: var(--border); }
.mem-row.focused { background: var(--surface2); border-color: var(--accent); }
.mem-row-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; margin-top: 3px; }
.mem-row-body { min-width: 0; flex: 1; }
.mem-row-title { font-size: 11px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mem-row-meta { font-size: 10px; color: var(--muted); margin-top: 1px; }

/* Deletion queue */
#queue-section { flex-shrink: 0; border-top: 1px solid var(--border); padding: 12px 14px; }
.queue-label { font-size: 9px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin-bottom: 8px; }
#queue-list { display: flex; flex-direction: column; gap: 3px; margin-bottom: 8px; max-height: 120px; overflow-y: auto; }
.queue-item { display: flex; align-items: center; gap: 5px; padding: 3px 4px; border-radius: 4px; }
.queue-item-title { font-size: 10px; color: var(--text); flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.queue-remove { background: none; border: none; color: var(--muted); cursor: pointer; font-size: 12px; padding: 0 2px; line-height: 1; }
.queue-remove:hover { color: var(--red); }
#delete-btn {
  width: 100%; padding: 8px; border-radius: 7px; border: none; cursor: pointer;
  font-size: 12px; font-weight: 600; background: var(--red-bg); color: var(--red);
  transition: background 0.15s;
}
#delete-btn:hover:not(:disabled) { background: #5a1818; }
#delete-btn:disabled { opacity: 0.35; cursor: default; }

/* ── Main ── */
#main { flex: 1; display: flex; flex-direction: column; overflow: hidden; min-width: 0; }

#tab-bar {
  display: flex; align-items: center; gap: 0;
  background: var(--surface); border-bottom: 1px solid var(--border);
  padding: 0 12px; flex-shrink: 0; overflow: hidden;
}
.tab-btn {
  padding: 11px 14px; border: none; border-bottom: 2px solid transparent;
  background: none; color: var(--muted); cursor: pointer; font-size: 12px; font-weight: 500;
  transition: color 0.15s, border-color 0.15s; white-space: nowrap; flex-shrink: 0; line-height: 1;
}
.tab-btn:not(.active):hover { color: var(--text); }
.tab-btn.active { color: var(--text); border-bottom-color: var(--accent); font-weight: 600; }
.tab-sep { width: 1px; height: 16px; background: var(--border); margin: 0 8px; align-self: center; }
.tab-meta { font-size: 10px; color: var(--muted); margin-left: auto; }

#viz-container { flex: 1; overflow: hidden; position: relative; background: var(--bg); }
#viz-container svg { display: block; }

/* ── Detail Panel ── */
#detail {
  width: 310px; min-width: 310px; background: var(--surface);
  border-left: 1px solid var(--border); display: flex; flex-direction: column;
  overflow: hidden; flex-shrink: 0;
}
#detail.hidden { display: none; }
#detail-close-bar { display: flex; justify-content: flex-end; padding: 6px 8px 0; flex-shrink: 0; }
#detail-close {
  background: none; border: none; color: var(--muted); cursor: pointer;
  font-size: 16px; line-height: 1; padding: 3px 6px; border-radius: 4px;
}
#detail-close:hover { color: var(--text); background: var(--surface2); }
#detail-inner { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 12px; }

.d-title { font-size: 14px; font-weight: 600; line-height: 1.35; }
.d-badge {
  display: inline-block; padding: 2px 8px; border-radius: 99px;
  font-size: 9px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase;
}
.d-row { display: flex; align-items: center; gap: 8px; }
.d-key { color: var(--muted); font-size: 11px; min-width: 68px; }
.d-val { color: var(--text); font-size: 11px; }
.wbar-wrap { flex: 1; height: 4px; background: var(--border); border-radius: 2px; overflow: hidden; }
.wbar-fill { height: 100%; border-radius: 2px; background: var(--accent); }
.d-content {
  background: var(--surface2); border: 1px solid var(--border); border-radius: 7px;
  padding: 10px 12px; font-size: 11px; line-height: 1.65; color: var(--text);
  min-height: 140px; max-height: 280px; overflow-y: auto; white-space: pre-wrap; word-break: break-word;
}
/* Detail panel accordions */
.d-accordion { border-top: 1px solid var(--border); }
.d-accordion-hdr {
  display: flex; justify-content: space-between; align-items: center;
  padding: 8px 0; cursor: pointer; color: var(--muted);
  font-size: 9px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.07em;
  user-select: none;
}
.d-accordion-hdr:hover { color: var(--text); }
.d-accordion-chev { font-size: 9px; transition: transform 0.15s; }
.d-accordion-chev.open { transform: rotate(180deg); }
.d-accordion-body { display: none; padding-bottom: 10px; }
.d-accordion-body.open { display: flex; flex-direction: column; gap: 8px; }
.tags-row { display: flex; flex-wrap: wrap; gap: 4px; }
.tag {
  background: var(--surface2); border: 1px solid var(--border); border-radius: 4px;
  padding: 2px 7px; font-size: 10px; color: var(--muted);
}
.d-sep { border: none; border-top: 1px solid var(--border); }

#detail-footer { padding: 12px 16px; border-top: 1px solid var(--border); display: flex; gap: 8px; }
.foot-btn {
  flex: 1; padding: 9px; border-radius: 7px; border: none; cursor: pointer;
  font-size: 12px; font-weight: 600; transition: background 0.15s;
}
.foot-btn.mark { background: var(--red-bg); color: var(--red); }
.foot-btn.mark:hover { background: #5a1818; }
.foot-btn.unmark { background: var(--surface2); color: var(--muted); border: 1px solid var(--border); }
.foot-btn.unmark:hover { background: var(--border); color: var(--text); }
.foot-btn.edit { background: var(--surface2); color: var(--text); border: 1px solid var(--border); }
.foot-btn.edit:hover { background: var(--border); }
.foot-btn.save { background: #17351f; color: var(--green); }
.foot-btn.save:hover { background: #1d4526; }
.foot-btn.cancel { background: var(--surface2); color: var(--muted); border: 1px solid var(--border); }
.foot-btn.cancel:hover { background: var(--border); color: var(--text); }

/* Edit form fields */
.edit-field { display: flex; flex-direction: column; gap: 4px; }
.edit-field label { font-size: 10px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
.edit-field input[type=text], .edit-field textarea {
  background: var(--bg); border: 1px solid var(--border); border-radius: 6px;
  color: var(--text); font-size: 11px; padding: 7px 9px; font-family: inherit; width: 100%;
}
.edit-field textarea { resize: vertical; min-height: 120px; line-height: 1.6; }
.edit-field input[type=text]:focus, .edit-field textarea:focus { outline: none; border-color: var(--accent); }
.edit-slider-row { display: flex; align-items: center; gap: 8px; }
.edit-slider-row input[type=range] { flex: 1; accent-color: var(--accent); }
.edit-slider-val { font-size: 11px; color: var(--text); min-width: 32px; text-align: right; }

/* Sidebar row mark toggle */
.mem-row-mark {
  background: none; border: 1px solid var(--border); border-radius: 4px;
  color: var(--muted); cursor: pointer; font-size: 11px; line-height: 1;
  width: 18px; height: 18px; flex-shrink: 0; display: flex;
  align-items: center; justify-content: center; padding: 0; margin-top: 1px;
  visibility: hidden;
}
.mem-row:hover .mem-row-mark { visibility: visible; }
.mem-row-mark.queued { visibility: visible; background: var(--red-bg); color: var(--red); border-color: var(--red); }
.mem-row-mark:hover { border-color: var(--red); color: var(--red); }

/* Toolbar mark-shown button */
#mark-shown-btn {
  margin-left: 10px; padding: 4px 12px; border-radius: 5px; border: 1px solid var(--border);
  background: none; color: var(--muted); cursor: pointer; font-size: 11px; transition: all 0.15s;
}
#mark-shown-btn:hover { background: var(--red-bg); color: var(--red); border-color: var(--red); }

#empty-detail {
  flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 8px; color: var(--muted); padding: 24px;
}
#empty-detail p { font-size: 12px; text-align: center; line-height: 1.5; }

/* ── Tooltip ── */
#tooltip {
  position: fixed; pointer-events: none; z-index: 999;
  background: var(--surface2); border: 1px solid var(--border);
  border-radius: 8px; padding: 8px 11px; font-size: 11px;
  max-width: 220px; box-shadow: 0 4px 20px rgba(0,0,0,0.5);
}
#tooltip.hidden { display: none; }
#tooltip strong { display: block; margin-bottom: 3px; color: var(--text); font-size: 11px; }
#tooltip .t-meta { color: var(--muted); font-size: 10px; line-height: 1.5; }

/* ── Scrollbars ── */
::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
::-webkit-scrollbar-thumb:hover { background: var(--muted); }

/* ── Global utility ── */
.hidden { display: none !important; }

/* ── Legend ── */
#legend { display: flex; align-items: center; gap: 10px; }
.leg-item { display: flex; align-items: center; gap: 4px; }
.leg-dot { width: 8px; height: 8px; border-radius: 50%; }
.leg-label { font-size: 10px; color: var(--muted); }

/* ── No-data ── */
#no-vector-warn {
  position: absolute; bottom: 12px; left: 50%; transform: translateX(-50%);
  background: var(--surface2); border: 1px solid var(--border); border-radius: 7px;
  padding: 8px 14px; font-size: 11px; color: var(--muted);
}

/* ── KPI Panel ── */
#memories-panel { position: absolute; inset: 0; overflow-y: auto; padding: 16px 18px; }
#kpi-panel { position: absolute; inset: 0; overflow-y: auto; padding: 16px 18px; display: flex; flex-direction: column; gap: 28px; }
.kpi-label { font-size: 9px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin-bottom: 10px; }
.kpi-table { width: 100%; border-collapse: collapse; font-size: 11px; }
.kpi-table th { text-align: left; padding: 5px 8px; color: var(--muted); font-weight: 600; font-size: 10px; border-bottom: 1px solid var(--border); cursor: pointer; white-space: nowrap; user-select: none; }
.kpi-table th:hover { color: var(--text); }
.kpi-table th.kth-active { color: var(--accent); }
.kpi-table td { padding: 4px 8px; border-bottom: 1px solid var(--surface2); vertical-align: middle; white-space: nowrap; }
.kpi-table td:first-child { white-space: normal; max-width: 220px; }
.kpi-table tbody tr { cursor: pointer; }
.kpi-table tbody tr:hover { background: var(--surface2); }
.kpi-table tbody tr.krow-selected { background: var(--surface2); outline: 1px solid var(--accent); }
.krow-mark { background: none; border: 1px solid var(--border); border-radius: 4px; color: var(--muted); cursor: pointer; font-size: 10px; width: 18px; height: 18px; padding: 0; display: inline-flex; align-items: center; justify-content: center; visibility: hidden; }
.kpi-table tbody tr:hover .krow-mark { visibility: visible; }
.krow-mark.queued { visibility: visible; background: var(--red-bg); color: var(--red); border-color: var(--red); }

/* Distribution bars */
.dist-sub-label { font-size: 10px; font-weight: 600; color: var(--muted); margin-bottom: 6px; margin-top: 14px; }
.dist-sub-label:first-child { margin-top: 0; }
.dist-row { display: flex; align-items: center; gap: 8px; margin-bottom: 3px; }
.dist-bar-label { font-size: 10px; color: var(--muted); min-width: 52px; text-align: right; }
.dist-bar-wrap { flex: 1; height: 9px; background: var(--surface2); border-radius: 3px; overflow: hidden; }
.dist-bar-fill { height: 100%; border-radius: 3px; background: var(--accent); transition: width 0.2s; }
.dist-bar-count { font-size: 10px; color: var(--muted); min-width: 24px; }

/* Health flags */
.health-flags { display: flex; flex-direction: column; gap: 6px; }
.health-flag { background: var(--surface2); border: 1px solid var(--border); border-radius: 7px; overflow: hidden; }
.health-flag-header { display: flex; align-items: center; gap: 8px; padding: 7px 10px; cursor: pointer; }
.health-flag-header:hover { background: var(--surface); }
.health-flag-count { font-size: 12px; font-weight: 700; color: var(--text); min-width: 24px; }
.health-flag-label { flex: 1; font-size: 11px; color: var(--muted); }
.health-flag-chevron { font-size: 9px; color: var(--muted); }
.health-flag-list { display: none; border-top: 1px solid var(--border); padding: 6px; max-height: 160px; overflow-y: auto; }
.health-flag-list.open { display: block; }
.health-item { padding: 3px 8px; border-radius: 4px; cursor: pointer; font-size: 11px; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.health-item:hover { background: var(--surface); color: var(--accent); }

/* Token usage */
#build-stamp {
  font-size: 10px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  margin-right: 10px; white-space: nowrap;
}
.d-flag {
  display: inline-block; font-size: 9px; font-weight: 700; letter-spacing: 0.04em;
  text-transform: uppercase; padding: 2px 6px; border-radius: 3px; margin-left: 6px;
}
.d-reason { font-size: 10px; color: var(--muted); line-height: 1.45; }
.tok-stat { display: flex; justify-content: space-between; align-items: center; padding: 3px 0; }
.tok-stat-label { font-size: 11px; color: var(--muted); }
.tok-stat-val { font-size: 11px; font-weight: 600; color: var(--text); }
.tok-spark { font-size: 15px; letter-spacing: -1px; color: var(--accent); }
.tok-chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
.tok-mem-chip { display: inline-block; padding: 2px 8px; border-radius: 4px; background: var(--surface2); border: 1px solid var(--border); font-size: 10px; color: var(--muted); cursor: pointer; }
.tok-mem-chip:hover { color: var(--accent); border-color: var(--accent); }

/* ── Episodes Panel ── */
#ep-panel { position: absolute; inset: 0; overflow-y: auto; padding: 16px 18px; }
.ep-month-header { font-size: 9px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); padding: 20px 0 8px; border-bottom: 1px solid var(--border); margin-bottom: 10px; }
.ep-month-header:first-child { padding-top: 0; }
.ep-item { border: 1px solid var(--border); border-radius: 8px; margin-bottom: 8px; overflow: hidden; background: var(--surface); }
.ep-item-header { padding: 10px 12px; cursor: pointer; display: flex; flex-direction: column; gap: 5px; }
.ep-item-header:hover { background: var(--surface2); }
.ep-item-title { font-size: 13px; font-weight: 600; color: var(--text); }
.ep-item-meta { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.ep-date { font-size: 10px; color: var(--muted); }
.ep-chip { display: inline-block; padding: 1px 7px; border-radius: 4px; font-size: 10px; }
.ep-chip.project { background: rgba(88,166,255,0.12); color: var(--accent); }
.ep-chip.tag { background: var(--surface2); color: var(--muted); border: 1px solid var(--border); }
.ep-chip.mem-link { background: rgba(52,211,153,0.12); color: #34d399; border: 1px solid rgba(52,211,153,0.25); cursor: pointer; }
.ep-chip.mem-link:hover { background: rgba(52,211,153,0.25); }
.ep-chip.mem-absent { background: var(--surface2); color: var(--muted); border: 1px solid var(--border); font-style: italic; }
.ep-mem-row { padding: 5px 12px 8px; border-top: 1px solid var(--border); background: var(--surface2); display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
.ep-mem-row-label { font-size: 10px; color: var(--muted); margin-right: 2px; }
.ep-summary-section { border-top: 1px solid var(--border); padding: 10px 12px; font-size: 11px; color: var(--muted); white-space: pre-wrap; line-height: 1.65; display: none; }
.ep-summary-section.open { display: block; }
.ep-none { color: var(--muted); font-size: 12px; text-align: center; padding: 64px 24px; }

/* Detail panel episode cross-link */
.d-ep-link { font-size: 11px; color: var(--accent); cursor: pointer; display: block; padding: 2px 0; text-decoration: none; }
.d-ep-link:hover { text-decoration: underline; }

/* Provenance timeline */
.prov-trust { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; padding: 1px 7px; border-radius: 99px; border: 1px solid currentColor; }
.prov-timeline { display: flex; flex-direction: column; gap: 2px; margin-top: 4px; }
.prov-event { display: flex; align-items: baseline; gap: 6px; padding: 2px 0; font-size: 11px; }
.prov-icon { flex-shrink: 0; width: 16px; text-align: center; color: var(--muted); font-size: 12px; }
.prov-desc { flex: 1; color: var(--text); }
.prov-ts { flex-shrink: 0; font-size: 10px; color: var(--muted); }
</style>
</head>
<body>

<div id="header">
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#58a6ff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
  </svg>
  <h1>Nexus</h1>
  <span class="subtitle">Memory Visualizer</span>
  <div class="spacer"></div>
  <span id="build-stamp" title=""></span>
  <button class="hbtn" onclick="refresh()">&#8635; Refresh</button>
</div>

<div id="app">

  <aside id="sidebar">
    <div id="sidebar-inner">

      <div class="s-section">
        <div class="s-label">Vault</div>
        <div class="stat-big" id="total-count">0</div>
        <div class="stat-sub" id="total-sub"></div>
      </div>

      <div class="s-section">
        <div class="s-label">By Type</div>
        <div id="type-breakdown"></div>
      </div>

      <div class="s-section">
        <div class="s-label">Lifecycle</div>
        <div id="status-breakdown"></div>
      </div>

      <div class="s-section">
        <div class="s-label">Top Accessed</div>
        <div id="top-list"></div>
      </div>

      <div class="s-section">
        <div class="s-label">Lowest Weight</div>
        <div id="low-list"></div>
      </div>

    </div>

    <div id="queue-section">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
        <div class="queue-label" style="margin-bottom:0">Deletion Queue (<span id="queue-count">0</span>)</div>
        <button id="unmark-all-btn" onclick="unmarkAll()" style="background:none;border:none;color:var(--muted);cursor:pointer;font-size:10px;padding:0" disabled>Clear all</button>
      </div>
      <div id="queue-list"></div>
      <button id="delete-btn" disabled onclick="executeDelete()">Delete Marked Memories</button>
    </div>
  </aside>

  <main id="main">
    <div id="tab-bar">
      <button class="tab-btn active" onclick="switchView('network')" id="tab-network">Network Graph</button>
      <button class="tab-btn" onclick="switchView('pca')" id="tab-pca">Semantic Map</button>
      <button class="tab-btn" onclick="switchView('memories')" id="tab-memories">Memories</button>
      <button class="tab-btn" onclick="switchView('kpi')" id="tab-kpi">KPIs</button>
      <button class="tab-btn" onclick="switchView('episodes')" id="tab-episodes">Episodes</button>
      <div class="tab-sep"></div>
      <div id="legend"></div>
      <div class="tab-meta" id="tab-meta"></div>
      <button id="mark-shown-btn" onclick="markAllShown()" title="Queue every currently visible node for deletion">Mark shown</button>
    </div>
    <div id="viz-container">
      <div id="no-vector-warn" class="hidden">No embedding vectors found — run <code>nexus index</code> to build the index.</div>
    </div>
  </main>

  <div id="detail" class="hidden">
    <div id="detail-close-bar">
      <button id="detail-close" onclick="clearSelection()" title="Close">&#215;</button>
    </div>
    <div id="empty-detail">
      <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#30363d" stroke-width="1.5"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>
      <p>Click a node to inspect a memory</p>
    </div>
    <div id="detail-inner" class="hidden"></div>
    <div id="detail-footer" class="hidden"></div>
  </div>

</div>

<div id="tooltip" class="hidden">
  <strong id="t-title"></strong>
  <div class="t-meta" id="t-meta"></div>
</div>

<script src="https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js"></script>
<script>
// ─── Bootstrap ────────────────────────────────────────────────────────────────
var INITIAL = ${dataJson};

var TYPE_COLORS = {
  preference: '#a78bfa',
  pattern:    '#34d399',
  context:    '#fbbf24',
  style:      '#f472b6',
  decision:   '#f87171'
};

var LOW_CONF_THRESH = 0.5; // matches searchMemories confidence filter

// Lifecycle status palette. Anything other than active is dimmed in the graph
// so archived and superseded records are never mistaken for live memory.
var STATUS_COLORS = {
  active:     '#3fb950',
  contested:  '#d29922',
  superseded: '#8b949e',
  archived:   '#6e7681'
};
var STATUS_ORDER = ['active', 'contested', 'superseded', 'archived'];

function statusColor(s) { return STATUS_COLORS[s] || '#8b949e'; }

// Dim non-active nodes rather than hiding them: lineage stays legible.
function statusOpacity(d) { return d.status && d.status !== 'active' ? 0.32 : 0.88; }

var state = null;
var selectedId = null;
var activeTypeFilter = null;
var editMode = false;
var deletionQueue = new Set();
var currentView = 'network';
var currentSim = null;
var kpiSort = { col: 'weight', dir: -1 }; // dir: -1 = desc, 1 = asc
var metricsCache = null;
var episodesCache = null;
var detailAccordions = { prov: false, ep: false };

function nodeRadius(d) {
  return 5 + d.centrality * 11 + Math.min(4, d.access_count * 0.4);
}

function typeColor(t) { return TYPE_COLORS[t] || '#8b949e'; }

function escHtml(s) {
  return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escAttr(s) {
  return escHtml(s).replace(/"/g, '&quot;');
}

function relDate(iso) {
  if (!iso) return '—';
  var d = new Date(iso);
  var diff = Date.now() - d.getTime();
  var days = Math.floor(diff / 86400000);
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return days + 'd ago';
  if (days < 365) return Math.floor(days / 30) + 'mo ago';
  return Math.floor(days / 365) + 'yr ago';
}

// ─── Init ─────────────────────────────────────────────────────────────────────
function init(data) {
  state = data;
  selectedId = null;
  renderBuildStamp();
  renderMetrics();
  renderLegend();
  renderQueue();
  renderView();
  document.getElementById('detail').className = 'hidden';
}

// Stamps the same version + source revision the CLI and MCP server report, so a
// dashboard left open in a tab cannot be mistaken for a newer build.
function renderBuildStamp() {
  var el = document.getElementById('build-stamp');
  if (!el) return;
  var build = state.build || {};
  el.textContent = build.display || '';
  el.title = build.builtAt ? 'Built ' + build.builtAt : '';
}

// ─── Metrics sidebar ──────────────────────────────────────────────────────────
function renderMetrics() {
  var m = state.metrics;
  document.getElementById('total-count').textContent = m.total;
  var tierParts = Object.entries(m.byTier).map(function(e) { return e[1] + ' ' + e[0]; });
  document.getElementById('total-sub').textContent = tierParts.join(' · ');

  var tb = document.getElementById('type-breakdown');
  tb.innerHTML = '';

  // "All" reset row
  var allRow = document.createElement('div');
  allRow.className = 'type-row' + (!activeTypeFilter ? ' active' : '');
  allRow.id = 'trow-all';
  allRow.onclick = function() { filterByType(null); };
  allRow.innerHTML = '<div class="type-dot" style="background:var(--muted)"></div>' +
    '<span class="type-name">all</span>' +
    '<span class="type-cnt">' + m.total + '</span>';
  tb.appendChild(allRow);

  Object.entries(m.byType).sort(function(a,b){return b[1]-a[1];}).forEach(function(e) {
    var row = document.createElement('div');
    row.className = 'type-row' + (activeTypeFilter === e[0] ? ' active' : '');
    row.id = 'trow-' + e[0];
    row.onclick = function() { filterByType(e[0]); };
    row.innerHTML = '<div class="type-dot" style="background:' + typeColor(e[0]) + '"></div>' +
      '<span class="type-name">' + escHtml(e[0]) + '</span>' +
      '<span class="type-cnt">' + e[1] + '</span>';
    tb.appendChild(row);
  });

  var sb = document.getElementById('status-breakdown');
  sb.innerHTML = '';
  var statuses = Object.keys(m.byStatus || {}).sort(function(a, b) {
    var ia = STATUS_ORDER.indexOf(a), ib = STATUS_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  var pruneCount = state.nodes.filter(function(n) { return n.prune_candidate; }).length;
  if (!statuses.length) {
    sb.innerHTML = '<div style="color:var(--muted);font-size:11px">None</div>';
  } else {
    statuses.forEach(function(s) {
      var row = document.createElement('div');
      row.className = 'type-row';
      row.innerHTML = '<div class="type-dot" style="background:' + statusColor(s) + '"></div>' +
        '<span class="type-name">' + escHtml(s) + '</span>' +
        '<span class="type-cnt">' + m.byStatus[s] + '</span>';
      sb.appendChild(row);
    });
  }
  var pruneRow = document.createElement('div');
  pruneRow.className = 'type-row';
  pruneRow.title = 'Would be removed by nexus prune';
  pruneRow.innerHTML = '<div class="type-dot" style="background:#d29922"></div>' +
    '<span class="type-name">prune candidates</span>' +
    '<span class="type-cnt">' + pruneCount + '</span>';
  sb.appendChild(pruneRow);

  renderMemList('top-list', m.topAccessed, function(x) {
    return 'accessed ' + x.access_count + 'x';
  });
  renderMemList('low-list', m.lowestRanked, function(x) {
    return 'weight ' + x.weight.toFixed(2);
  });

  // renderMemList emits every mark button unmarked, so repaint queue state onto
  // the freshly built rows. Otherwise any standalone renderMetrics call (a save,
  // for instance) visually clears marks that are still queued.
  updateMarkedRings();
}

function renderMemList(elId, items, metaFn) {
  var el = document.getElementById(elId);
  el.innerHTML = '';
  if (!items.length) { el.innerHTML = '<div style="color:var(--muted);font-size:11px">None</div>'; return; }
  items.forEach(function(item) {
    var row = document.createElement('div');
    row.className = 'mem-row' + (selectedId === item.id ? ' focused' : '');
    row.id = 'mrow-' + item.id;
    row.innerHTML = '<div class="mem-row-dot" style="background:' + typeColor(item.type) + '"></div>' +
      '<div class="mem-row-body">' +
        '<div class="mem-row-title">' + escHtml(item.title) + '</div>' +
        '<div class="mem-row-meta">' + escHtml(metaFn(item)) + '</div>' +
      '</div>' +
      '<button class="mem-row-mark" data-id="' + escAttr(item.id) + '">+</button>';
    row.querySelector('.mem-row-body').onclick = function() { focusNode(item.id); };
    row.querySelector('.mem-row-dot').onclick = function() { focusNode(item.id); };
    row.querySelector('.mem-row-mark').onclick = function(ev) {
      ev.stopPropagation();
      toggleQueue(item.id);
    };
    el.appendChild(row);
  });
}

function renderLegend() {
  var el = document.getElementById('legend');
  el.innerHTML = '';
  Object.entries(TYPE_COLORS).forEach(function(e) {
    var item = document.createElement('div');
    item.className = 'leg-item';
    item.innerHTML = '<div class="leg-dot" style="background:' + e[1] + '"></div><span class="leg-label">' + e[0] + '</span>';
    el.appendChild(item);
  });
}

// ─── Tab / view switching ─────────────────────────────────────────────────────
function switchView(v) {
  currentView = v;
  ['network', 'pca', 'memories', 'kpi', 'episodes'].forEach(function(name) {
    var el = document.getElementById('tab-' + name);
    if (el) el.className = 'tab-btn' + (v === name ? ' active' : '');
  });
  renderView();
}

function renderView() {
  if (currentSim) { currentSim.stop(); currentSim = null; }
  // Clear SVGs and any HTML panels from the KPI/Episodes views.
  d3.select('#viz-container').selectAll('svg').remove();
  ['kpi-panel', 'memories-panel', 'ep-panel'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.remove();
  });

  // Graph-only chrome: legend, mark-shown button, and no-vector warning.
  var isGraph = currentView === 'network' || currentView === 'pca';
  document.getElementById('legend').style.display = isGraph ? '' : 'none';
  document.getElementById('mark-shown-btn').style.display = isGraph ? '' : 'none';
  if (!isGraph) document.getElementById('no-vector-warn').className = 'hidden';

  if (currentView === 'network') renderNetwork();
  else if (currentView === 'pca') renderPca();
  else if (currentView === 'memories') renderMemories();
  else if (currentView === 'kpi') renderKpi();
  else if (currentView === 'episodes') renderEpisodes();

  if (isGraph) {
    updateMarkShownLabel();
    if (activeTypeFilter) {
      d3.selectAll('.nd').style('opacity', function(d) {
        return d.type === activeTypeFilter ? 1 : 0.15;
      });
    }
  }
}

// ─── Network graph ────────────────────────────────────────────────────────────
function renderNetwork() {
  var container = document.getElementById('viz-container');
  var W = container.clientWidth, H = container.clientHeight;
  var hasEdges = state.edges.length > 0;

  document.getElementById('tab-meta').textContent =
    state.nodes.length + ' nodes · ' + state.edges.length + ' edges';
  document.getElementById('no-vector-warn').className = hasEdges ? 'hidden' : '';

  var svg = d3.select('#viz-container').append('svg')
    .attr('width', W).attr('height', H);

  var g = svg.append('g');

  svg.call(d3.zoom().scaleExtent([0.05, 10]).on('zoom', function(ev) {
    g.attr('transform', ev.transform);
  }));
  svg.on('click', function() { clearSelection(); });

  // Deep-copy so D3 can mutate without affecting state
  var nodes = state.nodes.map(function(d) { return Object.assign({}, d); });
  var edges = state.edges.map(function(e) { return { source: e.source, target: e.target, similarity: e.similarity, kind: e.kind || 'similarity' }; });

  var link = g.selectAll('.lnk').data(edges).join('line')
    .attr('class', 'lnk')
    // Declared supersession lineage is drawn as a distinct dashed amber edge so
    // it reads as provenance rather than as vector proximity.
    .attr('stroke', function(d) { return d.kind === 'supersedes' ? '#d29922' : '#30363d'; })
    .attr('stroke-dasharray', function(d) { return d.kind === 'supersedes' ? '4,3' : null; })
    .attr('stroke-opacity', function(d) {
      return d.kind === 'supersedes' ? 0.8 : 0.25 + (d.similarity - 0.72) * 2.5;
    })
    .attr('stroke-width', function(d) {
      return d.kind === 'supersedes' ? 1.6 : 0.5 + (d.similarity - 0.72) * 5;
    });

  var nodeG = g.selectAll('.nd').data(nodes, function(d) { return d.id; }).join('g')
    .attr('class', 'nd')
    .style('cursor', 'pointer');

  // Glow halo (behind)
  nodeG.append('circle')
    .attr('r', function(d) { return nodeRadius(d) * 2.2; })
    .attr('fill', function(d) { return typeColor(d.type); })
    .attr('fill-opacity', function(d) { return 0.04 + d.centrality * 0.12; })
    .attr('pointer-events', 'none');

  // Main circle. Non-active records are dimmed and outlined in their lifecycle
  // colour so archived/superseded memory is visibly not live.
  nodeG.append('circle').attr('class', 'nc')
    .attr('r', function(d) { return nodeRadius(d); })
    .attr('fill', function(d) { return typeColor(d.type); })
    .attr('fill-opacity', statusOpacity)
    .attr('stroke', function(d) { return d.status && d.status !== 'active' ? statusColor(d.status) : 'none'; })
    .attr('stroke-width', 2);

  // Prune-candidate ring (amber, dotted) — surfaces maintenance state in place.
  nodeG.append('circle').attr('class', 'pr')
    .attr('r', function(d) { return nodeRadius(d) + 7; })
    .attr('fill', 'none')
    .attr('stroke', function(d) { return d.prune_candidate ? '#d29922' : 'none'; })
    .attr('stroke-width', 1.5)
    .attr('stroke-dasharray', '1,3')
    .attr('pointer-events', 'none');

  // Marked-for-deletion ring (red, dashed)
  nodeG.append('circle').attr('class', 'mr')
    .attr('r', function(d) { return nodeRadius(d) + 4; })
    .attr('fill', 'none')
    .attr('stroke', function(d) { return deletionQueue.has(d.id) ? '#f85149' : 'none'; })
    .attr('stroke-width', 2)
    .attr('stroke-dasharray', '3,2')
    .attr('pointer-events', 'none');

  // Selection ring
  nodeG.append('circle').attr('class', 'sr')
    .attr('r', function(d) { return nodeRadius(d) + 4; })
    .attr('fill', 'none')
    .attr('stroke', function(d) { return selectedId === d.id ? '#58a6ff' : 'none'; })
    .attr('stroke-width', 2)
    .attr('pointer-events', 'none');

  var sim = d3.forceSimulation(nodes)
    .force('link', d3.forceLink(edges).id(function(d) { return d.id; })
      .distance(function(d) { return 50 + (1 - d.similarity) * 80; })
      .strength(function(d) { return Math.pow(d.similarity - 0.7, 2) * 3; }))
    .force('charge', d3.forceManyBody().strength(-120))
    .force('center', d3.forceCenter(W / 2, H / 2))
    .force('collision', d3.forceCollide(function(d) { return nodeRadius(d) + 4; }));

  currentSim = sim;

  var dragBeh = d3.drag()
    .on('start', function(ev, d) {
      if (!ev.active) sim.alphaTarget(0.3).restart();
      d.fx = d.x; d.fy = d.y;
    })
    .on('drag', function(ev, d) { d.fx = ev.x; d.fy = ev.y; })
    .on('end', function(ev, d) {
      if (!ev.active) sim.alphaTarget(0);
      d.fx = null; d.fy = null;
    });

  nodeG.call(dragBeh)
    .on('click', function(ev, d) {
      ev.stopPropagation();
      if (ev.shiftKey || ev.metaKey || ev.ctrlKey) toggleQueue(d.id);
      else selectNode(d.id);
    })
    .on('mouseover', showTooltip)
    .on('mouseout', hideTooltip);

  sim.on('tick', function() {
    link
      .attr('x1', function(d) { return d.source.x; })
      .attr('y1', function(d) { return d.source.y; })
      .attr('x2', function(d) { return d.target.x; })
      .attr('y2', function(d) { return d.target.y; });
    nodeG.attr('transform', function(d) { return 'translate(' + d.x + ',' + d.y + ')'; });
  });
}

// ─── PCA scatter ──────────────────────────────────────────────────────────────
function renderPca() {
  var container = document.getElementById('viz-container');
  var W = container.clientWidth, H = container.clientHeight;
  var pad = 60;

  var hasPca = state.nodes.some(function(n) { return n.pcaX !== 0.5 || n.pcaY !== 0.5; });
  document.getElementById('tab-meta').textContent = hasPca ? 'PCA projection of ' + state.nodes.length + ' embeddings' : 'No embedding data';
  document.getElementById('no-vector-warn').className = hasPca ? 'hidden' : '';

  var svg = d3.select('#viz-container').append('svg')
    .attr('width', W).attr('height', H);
  var g = svg.append('g');

  svg.call(d3.zoom().scaleExtent([0.1, 10]).on('zoom', function(ev) {
    g.attr('transform', ev.transform);
  }));
  svg.on('click', function() { clearSelection(); });

  var xS = d3.scaleLinear().domain([0, 1]).range([pad, W - pad]);
  var yS = d3.scaleLinear().domain([0, 1]).range([pad, H - pad]);

  var nodeG = g.selectAll('.nd').data(state.nodes, function(d) { return d.id; }).join('g')
    .attr('class', 'nd')
    .style('cursor', 'pointer')
    .attr('transform', function(d) { return 'translate(' + xS(d.pcaX) + ',' + yS(d.pcaY) + ')'; });

  nodeG.append('circle')
    .attr('r', function(d) { return nodeRadius(d) * 2.5; })
    .attr('fill', function(d) { return typeColor(d.type); })
    .attr('fill-opacity', function(d) { return 0.05 + d.centrality * 0.12; })
    .attr('pointer-events', 'none');

  nodeG.append('circle').attr('class', 'nc')
    .attr('r', function(d) { return nodeRadius(d); })
    .attr('fill', function(d) { return typeColor(d.type); })
    .attr('fill-opacity', 0.88)
    .attr('stroke', function(d) { return selectedId === d.id ? '#fff' : 'none'; })
    .attr('stroke-width', 2);

  nodeG.append('circle').attr('class', 'mr')
    .attr('r', function(d) { return nodeRadius(d) + 4; })
    .attr('fill', 'none')
    .attr('stroke', function(d) { return deletionQueue.has(d.id) ? '#f85149' : 'none'; })
    .attr('stroke-width', 2)
    .attr('stroke-dasharray', '3,2')
    .attr('pointer-events', 'none');

  nodeG.append('circle').attr('class', 'sr')
    .attr('r', function(d) { return nodeRadius(d) + 4; })
    .attr('fill', 'none')
    .attr('stroke', function(d) { return selectedId === d.id ? '#58a6ff' : 'none'; })
    .attr('stroke-width', 2)
    .attr('pointer-events', 'none');

  nodeG
    .on('click', function(ev, d) {
      ev.stopPropagation();
      if (ev.shiftKey || ev.metaKey || ev.ctrlKey) toggleQueue(d.id);
      else selectNode(d.id);
    })
    .on('mouseover', showTooltip)
    .on('mouseout', hideTooltip);
}

// ─── KPI tab ──────────────────────────────────────────────────────────────────
// Prune eligibility is decided server-side by assessPruneEligibility and shipped
// on each node, so the rule is never reimplemented here. The pre-P4 version of
// this function duplicated the thresholds and had to be kept in sync by hand.
function isStale(n) {
  return !!n.prune_candidate;
}

function sortKpiBy(col) {
  if (kpiSort.col === col) kpiSort.dir = -kpiSort.dir;
  else { kpiSort.col = col; kpiSort.dir = -1; }
  renderView();
}

function buildKpiTable(section) {
  var cols = [
    { key: 'title', label: 'Title' },
    { key: 'type', label: 'Type' },
    { key: 'tier', label: 'Tier' },
    { key: 'weight', label: 'Weight' },
    { key: 'confidence', label: 'Conf' },
    { key: 'access_count', label: 'Accesses' },
    { key: 'created', label: 'Age' },
    { key: 'last_accessed', label: 'Last Seen' },
    { key: 'centrality', label: 'Centrality' },
  ];

  var baseNodes = activeTypeFilter
    ? state.nodes.filter(function(n) { return n.type === activeTypeFilter; })
    : state.nodes;

  var sorted = baseNodes.slice().sort(function(a, b) {
    var col = kpiSort.col;
    var av = a[col], bv = b[col];
    if (col === 'created' || col === 'last_accessed') {
      av = av ? new Date(av).getTime() : 0;
      bv = bv ? new Date(bv).getTime() : 0;
    }
    if (av < bv) return -kpiSort.dir;
    if (av > bv) return kpiSort.dir;
    return 0;
  });

  var labelEl = document.createElement('div');
  labelEl.className = 'kpi-label';
  labelEl.textContent = (activeTypeFilter ? activeTypeFilter + ' memories' : 'All Memories') + ' (' + baseNodes.length + ')';
  section.appendChild(labelEl);

  var scrollWrap = document.createElement('div');
  scrollWrap.style.overflowX = 'auto';
  section.appendChild(scrollWrap);

  var table = document.createElement('table');
  table.className = 'kpi-table';
  scrollWrap.appendChild(table);

  var thead = document.createElement('thead');
  var headerRow = document.createElement('tr');
  cols.forEach(function(c) {
    var th = document.createElement('th');
    th.setAttribute('data-col', c.key);
    if (kpiSort.col === c.key) {
      th.className = 'kth-active';
      th.textContent = c.label + (kpiSort.dir > 0 ? ' ↑' : ' ↓');
    } else {
      th.textContent = c.label;
    }
    th.addEventListener('click', function() { sortKpiBy(c.key); });
    headerRow.appendChild(th);
  });
  // Mark column header (no label, no sort)
  var markTh = document.createElement('th');
  headerRow.appendChild(markTh);
  thead.appendChild(headerRow);
  table.appendChild(thead);

  var tbody = document.createElement('tbody');
  sorted.forEach(function(n) {
    var ageDays = n.created ? Math.floor((Date.now() - new Date(n.created).getTime()) / 86400000) : null;
    var tr = document.createElement('tr');
    tr.setAttribute('data-id', n.id);
    if (selectedId === n.id) tr.className = 'krow-selected';

    var cells = [
      escHtml(n.title),
      '<span style="color:' + typeColor(n.type) + '">' + escHtml(n.type) + '</span>',
      escHtml(n.tier),
      n.weight.toFixed(2),
      n.confidence.toFixed(2),
      String(n.access_count),
      ageDays !== null ? ageDays + 'd' : '—',
      escHtml(relDate(n.last_accessed)),
      n.centrality.toFixed(2),
    ];
    cells.forEach(function(html) {
      var td = document.createElement('td');
      td.innerHTML = html;
      tr.appendChild(td);
    });

    var markTd = document.createElement('td');
    var markBtn = document.createElement('button');
    markBtn.className = 'krow-mark' + (deletionQueue.has(n.id) ? ' queued' : '');
    markBtn.setAttribute('data-id', n.id);
    markBtn.textContent = deletionQueue.has(n.id) ? '✕' : '+';
    markBtn.addEventListener('click', function(ev) {
      ev.stopPropagation();
      toggleQueue(markBtn.getAttribute('data-id'));
    });
    markTd.appendChild(markBtn);
    tr.appendChild(markTd);

    tr.addEventListener('click', function(ev) {
      if (ev.target === markBtn) return;
      selectNode(tr.getAttribute('data-id'));
    });
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
}

function buildKpiTokens(section, cache) {
  section.innerHTML = '';
  var labelEl = document.createElement('div');
  labelEl.className = 'kpi-label';
  labelEl.textContent = 'Token Usage';
  section.appendChild(labelEl);

  var summary = cache && cache.summary;

  if (!summary) {
    var msg = document.createElement('div');
    msg.style.cssText = 'color:var(--muted);font-size:11px;line-height:1.6';
    msg.textContent = 'No injection data yet. Run nexus in Claude Code to generate metrics.';
    section.appendChild(msg);
    return;
  }

  [
    ['Total injections', String(summary.totalTurns)],
    ['Avg tokens / turn', summary.avgTokensPerTurn.toLocaleString()],
    ['Avg memories / turn', summary.avgMemoriesPerTurn.toFixed(1)],
  ].forEach(function(pair) {
    var row = document.createElement('div');
    row.className = 'tok-stat';
    var lbl = document.createElement('span');
    lbl.className = 'tok-stat-label';
    lbl.textContent = pair[0];
    var val = document.createElement('span');
    val.className = 'tok-stat-val';
    val.textContent = pair[1];
    row.appendChild(lbl);
    row.appendChild(val);
    section.appendChild(row);
  });

  if (summary.dailyTokens && summary.dailyTokens.length > 0) {
    var vals = summary.dailyTokens.map(function(d) { return d.tokens; });
    var maxV = Math.max.apply(null, vals);
    var SPARK = '▁▂▃▄▅▆▇█';
    var spark = vals.map(function(v) {
      return SPARK[Math.min(SPARK.length - 1, Math.floor(v / Math.max(1, maxV) * SPARK.length))];
    }).join('');
    var sparkRow = document.createElement('div');
    sparkRow.className = 'tok-stat';
    var sLbl = document.createElement('span');
    sLbl.className = 'tok-stat-label';
    sLbl.textContent = 'Daily trend (14d)';
    var sVal = document.createElement('span');
    sVal.className = 'tok-spark';
    sVal.textContent = spark;
    sparkRow.appendChild(sLbl);
    sparkRow.appendChild(sVal);
    section.appendChild(sparkRow);
  }

  if (summary.topMemories && summary.topMemories.length > 0) {
    var topLbl = document.createElement('div');
    topLbl.className = 'kpi-label';
    topLbl.style.marginTop = '10px';
    topLbl.textContent = 'Top Injected';
    section.appendChild(topLbl);
    var chips = document.createElement('div');
    chips.className = 'tok-chips';
    section.appendChild(chips);
    summary.topMemories.forEach(function(m) {
      var node = state.nodes.find(function(n) { return n.id === m.id; });
      var chip = document.createElement('span');
      chip.className = 'tok-mem-chip';
      chip.textContent = (node ? node.title.slice(0, 24) : m.id.slice(0, 18)) + ' ×' + m.count;
      chip.setAttribute('data-id', m.id);
      chip.addEventListener('click', function() {
        var nid = chip.getAttribute('data-id');
        if (state.nodes.find(function(n) { return n.id === nid; })) selectNode(nid);
      });
      chips.appendChild(chip);
    });
  }
}

function buildKpiDistributions(section) {
  var labelEl = document.createElement('div');
  labelEl.className = 'kpi-label';
  labelEl.textContent = 'Distributions';
  section.appendChild(labelEl);

  function makeBar(label, count, max, color) {
    var row = document.createElement('div');
    row.className = 'dist-row';
    row.innerHTML = '<span class="dist-bar-label">' + escHtml(String(label)) + '</span>' +
      '<div class="dist-bar-wrap"><div class="dist-bar-fill" style="width:' +
      (max > 0 ? (count / max * 100).toFixed(0) : 0) + '%;background:' + (color || 'var(--accent)') + '"></div></div>' +
      '<span class="dist-bar-count">' + count + '</span>';
    return row;
  }

  // Weight histogram
  var wSub = document.createElement('div');
  wSub.className = 'dist-sub-label';
  wSub.textContent = 'Weight';
  section.appendChild(wSub);
  var wBuckets = [0, 0, 0, 0, 0];
  var wLabels = ['0–0.2', '0.2–0.4', '0.4–0.6', '0.6–0.8', '0.8–1'];
  state.nodes.forEach(function(n) { wBuckets[Math.min(4, Math.floor(n.weight * 5))]++; });
  var maxW = Math.max.apply(null, wBuckets);
  wBuckets.forEach(function(c, i) { section.appendChild(makeBar(wLabels[i], c, maxW, 'var(--accent)')); });

  // Access-count histogram
  var aSub = document.createElement('div');
  aSub.className = 'dist-sub-label';
  aSub.textContent = 'Access Count';
  section.appendChild(aSub);
  var aBuckets = [0, 0, 0, 0, 0];
  var aLabels = ['0', '1–3', '4–10', '11–30', '31+'];
  state.nodes.forEach(function(n) {
    var c = n.access_count;
    aBuckets[c === 0 ? 0 : c <= 3 ? 1 : c <= 10 ? 2 : c <= 30 ? 3 : 4]++;
  });
  var maxA = Math.max.apply(null, aBuckets);
  aBuckets.forEach(function(c, i) { section.appendChild(makeBar(aLabels[i], c, maxA, '#34d399')); });

  // Created over time (last 6 months)
  var cSub = document.createElement('div');
  cSub.className = 'dist-sub-label';
  cSub.textContent = 'Created (last 6 months)';
  section.appendChild(cSub);
  var nowDate = new Date();
  var cMonths = [];
  var cCounts = {};
  for (var mo = 5; mo >= 0; mo--) {
    var md = new Date(nowDate.getFullYear(), nowDate.getMonth() - mo, 1);
    var ym = md.getFullYear() + '-' + String(md.getMonth() + 1).padStart(2, '0');
    cMonths.push(ym);
    cCounts[ym] = 0;
  }
  state.nodes.forEach(function(n) {
    if (!n.created) return;
    var ym = n.created.slice(0, 7);
    if (ym in cCounts) cCounts[ym]++;
  });
  var maxC = Math.max.apply(null, cMonths.map(function(m) { return cCounts[m]; }));
  cMonths.forEach(function(ym) {
    section.appendChild(makeBar(ym.slice(5), cCounts[ym], Math.max(maxC, 1), '#f472b6'));
  });

  // Type breakdown
  var tySub = document.createElement('div');
  tySub.className = 'dist-sub-label';
  tySub.textContent = 'By Type';
  section.appendChild(tySub);
  var tyEntries = Object.entries(state.metrics.byType).sort(function(a, b) { return b[1] - a[1]; });
  var maxTy = Math.max.apply(null, tyEntries.map(function(e) { return e[1]; }));
  tyEntries.forEach(function(e) { section.appendChild(makeBar(e[0], e[1], maxTy, typeColor(e[0]))); });

  // Tier breakdown
  var tierSub = document.createElement('div');
  tierSub.className = 'dist-sub-label';
  tierSub.textContent = 'By Tier';
  section.appendChild(tierSub);
  var tierEntries = Object.entries(state.metrics.byTier).sort(function(a, b) { return b[1] - a[1]; });
  var maxTier = Math.max.apply(null, tierEntries.map(function(e) { return e[1]; }));
  tierEntries.forEach(function(e) { section.appendChild(makeBar(e[0], e[1], maxTier, '#fbbf24')); });
}

function buildKpiHealth(section) {
  var labelEl = document.createElement('div');
  labelEl.className = 'kpi-label';
  labelEl.textContent = 'Health Flags';
  section.appendChild(labelEl);

  var wrap = document.createElement('div');
  wrap.className = 'health-flags';
  section.appendChild(wrap);

  // Low-centrality threshold: bottom quartile of mean pairwise similarity scores.
  var centralities = state.nodes.map(function(n) { return n.centrality; }).sort(function(a,b){return a-b;});
  var p25 = centralities[Math.floor(centralities.length * 0.25)] || 0;

  var flags = [
    { label: 'Stale (would be pruned)', nodes: state.nodes.filter(isStale), warn: true },
    { label: 'Low confidence (< ' + LOW_CONF_THRESH + ')', nodes: state.nodes.filter(function(n) { return n.confidence < LOW_CONF_THRESH; }), warn: false },
    { label: 'Low centrality (bottom 25%)', nodes: state.nodes.filter(function(n) { return n.centrality <= p25; }), warn: false },
    { label: 'Never accessed', nodes: state.nodes.filter(function(n) { return n.access_count === 0; }), warn: false },
  ];

  flags.forEach(function(flag, i) {
    var flagEl = document.createElement('div');
    flagEl.className = 'health-flag';

    var header = document.createElement('div');
    header.className = 'health-flag-header';
    var countEl = document.createElement('span');
    countEl.className = 'health-flag-count';
    if (flag.warn && flag.nodes.length > 0) countEl.style.color = 'var(--red)';
    countEl.textContent = String(flag.nodes.length);
    var lblEl = document.createElement('span');
    lblEl.className = 'health-flag-label';
    lblEl.textContent = flag.label;
    var chevEl = document.createElement('span');
    chevEl.className = 'health-flag-chevron';
    chevEl.textContent = '▼';
    header.appendChild(countEl);
    header.appendChild(lblEl);
    header.appendChild(chevEl);

    var list = document.createElement('div');
    list.className = 'health-flag-list';

    if (flag.nodes.length === 0) {
      var noneEl = document.createElement('div');
      noneEl.style.cssText = 'font-size:11px;color:var(--muted);padding:4px 8px';
      noneEl.textContent = 'None';
      list.appendChild(noneEl);
    } else {
      flag.nodes.forEach(function(n) {
        var item = document.createElement('div');
        item.className = 'health-item';
        item.setAttribute('data-id', n.id);
        item.textContent = n.title;
        item.addEventListener('click', function() { selectNode(item.getAttribute('data-id')); });
        list.appendChild(item);
      });
    }

    header.addEventListener('click', function() {
      list.classList.toggle('open');
      chevEl.textContent = list.classList.contains('open') ? '▲' : '▼';
    });

    flagEl.appendChild(header);
    flagEl.appendChild(list);
    wrap.appendChild(flagEl);
  });
}

function renderMemories() {
  var container = document.getElementById('viz-container');
  var panel = document.createElement('div');
  panel.id = 'memories-panel';
  container.appendChild(panel);

  var tableSection = document.createElement('div');
  tableSection.id = 'kpi-table-section';
  buildKpiTable(tableSection);
  panel.appendChild(tableSection);
}

async function renderKpi() {
  var container = document.getElementById('viz-container');
  var panel = document.createElement('div');
  panel.id = 'kpi-panel';
  container.appendChild(panel);

  if (!metricsCache) {
    var loadingEl = document.createElement('div');
    loadingEl.style.cssText = 'position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);color:var(--muted);font-size:11px';
    loadingEl.textContent = 'Loading…';
    panel.appendChild(loadingEl);
    try {
      var mRes = await fetch('/api/metrics');
      metricsCache = await mRes.json();
    } catch (e) {
      metricsCache = { summary: null, records: [] };
    }
    if (!document.getElementById('kpi-panel')) return;
    panel.innerHTML = '';
  }

  var tokSection = document.createElement('div');
  tokSection.className = 'kpi-section';
  buildKpiTokens(tokSection, metricsCache);
  panel.appendChild(tokSection);

  var distSection = document.createElement('div');
  distSection.className = 'kpi-section';
  buildKpiDistributions(distSection);
  panel.appendChild(distSection);

  var healthSection = document.createElement('div');
  healthSection.className = 'kpi-section';
  buildKpiHealth(healthSection);
  panel.appendChild(healthSection);
}

// ─── Episodes tab ─────────────────────────────────────────────────────────────
function formatMonth(ym) {
  try {
    var parts = ym.split('-');
    var d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, 1);
    return d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  } catch (e) { return ym; }
}

function buildEpisodeItem(ep) {
  var item = document.createElement('div');
  item.className = 'ep-item';
  item.id = 'ep-' + ep.id;

  var header = document.createElement('div');
  header.className = 'ep-item-header';

  var titleEl = document.createElement('div');
  titleEl.className = 'ep-item-title';
  titleEl.textContent = ep.title;
  header.appendChild(titleEl);

  var meta = document.createElement('div');
  meta.className = 'ep-item-meta';
  var dateChip = document.createElement('span');
  dateChip.className = 'ep-date';
  dateChip.textContent = ep.created ? ep.created.slice(0, 10) : '';
  meta.appendChild(dateChip);
  if (ep.project) {
    var projChip = document.createElement('span');
    projChip.className = 'ep-chip project';
    projChip.textContent = ep.project;
    meta.appendChild(projChip);
  }
  (ep.tags || []).forEach(function(t) {
    var tagChip = document.createElement('span');
    tagChip.className = 'ep-chip tag';
    tagChip.textContent = t;
    meta.appendChild(tagChip);
  });
  header.appendChild(meta);

  header.addEventListener('click', function() {
    var summaryEl = item.querySelector('.ep-summary-section');
    if (summaryEl) summaryEl.classList.toggle('open');
  });
  item.appendChild(header);

  // Linked memories row
  var memIds = ep.memoryIds || [];
  var memRow = document.createElement('div');
  memRow.className = 'ep-mem-row';
  var memLabel = document.createElement('span');
  memLabel.className = 'ep-mem-row-label';
  memLabel.textContent = 'Memories:';
  memRow.appendChild(memLabel);

  if (!memIds.length) {
    var noneSpan = document.createElement('span');
    noneSpan.style.cssText = 'font-size:10px;color:var(--muted)';
    noneSpan.textContent = '(none linked)';
    memRow.appendChild(noneSpan);
  } else {
    memIds.forEach(function(memId) {
      var chip = document.createElement('span');
      var node = state.nodes.find(function(n) { return n.id === memId; });
      if (node) {
        chip.className = 'ep-chip mem-link';
        chip.textContent = node.title.slice(0, 28);
        chip.setAttribute('data-id', memId);
        chip.addEventListener('click', function(ev) {
          ev.stopPropagation();
          selectNode(chip.getAttribute('data-id'));
        });
      } else {
        chip.className = 'ep-chip mem-absent';
        chip.textContent = '(not present)';
      }
      memRow.appendChild(chip);
    });
  }
  item.appendChild(memRow);

  // Collapsible summary (plain text, no Markdown)
  if (ep.summary) {
    var summaryEl = document.createElement('div');
    summaryEl.className = 'ep-summary-section';
    summaryEl.textContent = ep.summary; // textContent is inherently safe
    item.appendChild(summaryEl);
  }

  return item;
}

async function renderEpisodes() {
  var container = document.getElementById('viz-container');
  var panel = document.createElement('div');
  panel.id = 'ep-panel';
  container.appendChild(panel);

  if (!episodesCache) {
    panel.innerHTML = '<div class="ep-none">Loading…</div>';
    try {
      var eRes = await fetch('/api/episodes');
      episodesCache = await eRes.json();
    } catch (e) {
      if (document.getElementById('ep-panel')) {
        panel.innerHTML = '<div class="ep-none">Failed to load episodes.</div>';
      }
      return;
    }
    if (!document.getElementById('ep-panel')) return;
    panel.innerHTML = '';
  }

  if (!episodesCache.length) {
    panel.innerHTML = '<div class="ep-none">No episodes found.</div>';
    return;
  }

  // Group by YYYY-MM, preserving server-sorted order (newest first).
  var months = {};
  var monthOrder = [];
  episodesCache.forEach(function(ep) {
    var ym = ep.created ? ep.created.slice(0, 7) : 'unknown';
    if (!months[ym]) { months[ym] = []; monthOrder.push(ym); }
    months[ym].push(ep);
  });
  // monthOrder is already newest-first from the sorted server response;
  // sort defensively to guarantee it.
  monthOrder.sort().reverse();

  monthOrder.forEach(function(ym) {
    var mHeader = document.createElement('div');
    mHeader.className = 'ep-month-header';
    mHeader.textContent = formatMonth(ym);
    panel.appendChild(mHeader);
    months[ym].forEach(function(ep) { panel.appendChild(buildEpisodeItem(ep)); });
  });
}

// ─── Detail panel accordion builder ──────────────────────────────────────────
function buildDetailAccordion(label, bodyId, stateKey) {
  var wrapper = document.createElement('div');
  wrapper.className = 'd-accordion';

  var open = detailAccordions[stateKey];

  var hdr = document.createElement('div');
  hdr.className = 'd-accordion-hdr';
  var lbl = document.createElement('span');
  lbl.textContent = label;
  var chev = document.createElement('span');
  chev.className = 'd-accordion-chev';
  chev.textContent = open ? '▲' : '▼';
  hdr.appendChild(lbl);
  hdr.appendChild(chev);

  var body = document.createElement('div');
  body.className = 'd-accordion-body' + (open ? ' open' : '');
  body.id = bodyId;

  hdr.addEventListener('click', function() {
    var nowOpen = body.classList.toggle('open');
    detailAccordions[stateKey] = nowOpen;
    chev.textContent = nowOpen ? '▲' : '▼';
  });

  wrapper.appendChild(hdr);
  wrapper.appendChild(body);
  return wrapper;
}

// ─── Provenance helpers ────────────────────────────────────────────────────────
function provEventIcon(type) {
  return { created: '✦', edited: '✎', feedback: '★', reinforced: '↑',
           merged: '⊕', derived: '⤵', deleted: '✕', pruned: '⌛' }[type] || '·';
}

function provEventDesc(ev) {
  if (ev.event === 'created') return 'Created' + (ev.source ? ' via ' + ev.source : '');
  if (ev.event === 'edited') return 'Edited: ' + (ev.fields || []).join(', ');
  if (ev.event === 'feedback') return 'Feedback: ' + (ev.outcome || '');
  if (ev.event === 'reinforced') return ev.from !== undefined ? 'Reinforced: ' + ev.from.toFixed(2) + ' to ' + ev.to.toFixed(2) : 'Reinforced';
  if (ev.event === 'merged') return 'Merged from ' + (ev.derived_from ? ev.derived_from.length : '?') + ' memor' + (ev.derived_from && ev.derived_from.length === 1 ? 'y' : 'ies');
  if (ev.event === 'derived') return 'Derived from ' + (ev.derived_from || []).length + ' sources';
  if (ev.event === 'deleted') return 'Deleted';
  if (ev.event === 'pruned') return 'Age-out prune';
  return ev.event;
}

async function loadDetailProvenance(node) {
  var el = document.getElementById('detail-prov-body');
  if (!el) return;

  var events = [];
  try {
    var res = await fetch('/api/provenance/' + encodeURIComponent(node.id));
    events = await res.json();
  } catch (e) { return; }

  el = document.getElementById('detail-prov-body');
  if (!el) return; // user navigated away

  // Trust badge
  var feedbackEvts = events.filter(function(e) { return e.event === 'feedback'; });
  var helpful = feedbackEvts.filter(function(e) { return e.outcome === 'helpful'; }).length;
  var negative = feedbackEvts.filter(function(e) { return e.outcome === 'wrong' || e.outcome === 'stale'; }).length;
  var score = (node.source === 'manual' ? 2 : 0) +
    (node.confidence >= 0.8 ? 2 : node.confidence >= 0.5 ? 1 : 0) +
    helpful - negative * 2;
  var trustLevel = score >= 3 ? 'high' : score >= 1 ? 'medium' : 'low';
  var trustColor = trustLevel === 'high' ? 'var(--green)' : trustLevel === 'medium' ? '#fbbf24' : 'var(--red)';

  var trustRow = document.createElement('div');
  trustRow.className = 'd-row';
  var trustKey = document.createElement('span');
  trustKey.className = 'd-key';
  trustKey.textContent = 'Trust';
  var trustBadge = document.createElement('span');
  trustBadge.className = 'prov-trust';
  trustBadge.style.color = trustColor;
  trustBadge.textContent = trustLevel;
  var trustMeta = document.createElement('span');
  trustMeta.style.cssText = 'font-size:10px;color:var(--muted);margin-left:4px';
  trustMeta.textContent = (node.source || 'manual') + (node.confidence < 1 ? ' · conf ' + node.confidence.toFixed(2) : '');
  trustRow.appendChild(trustKey);
  trustRow.appendChild(trustBadge);
  trustRow.appendChild(trustMeta);
  el.appendChild(trustRow);

  // Derivation
  if (node.derived_from && node.derived_from.length > 0) {
    var derivKey = document.createElement('div'); derivKey.className = 'd-key'; derivKey.textContent = 'Consolidated from'; el.appendChild(derivKey);
    var chips = document.createElement('div'); chips.className = 'tags-row'; el.appendChild(chips);
    node.derived_from.forEach(function(parentId) {
      var chip = document.createElement('span');
      chip.className = 'tag';
      var parentNode = state.nodes.find(function(n) { return n.id === parentId; });
      if (parentNode) {
        chip.style.cssText = 'color:var(--accent);cursor:pointer';
        chip.textContent = parentNode.title.slice(0, 28);
        chip.setAttribute('data-id', parentId);
        chip.addEventListener('click', function() { selectNode(chip.getAttribute('data-id')); });
      } else {
        chip.style.cssText = 'color:var(--muted);font-style:italic';
        chip.textContent = parentId.slice(0, 18) + ' (gone)';
      }
      chips.appendChild(chip);
    });
  }

  // Timeline
  if (events.length === 0) return;
  var tl = document.createElement('div'); tl.className = 'prov-timeline'; el.appendChild(tl);
  events.slice().reverse().forEach(function(ev) {
    var row = document.createElement('div');
    row.className = 'prov-event';
    var icon = document.createElement('span'); icon.className = 'prov-icon'; icon.textContent = provEventIcon(ev.event);
    var desc = document.createElement('span'); desc.className = 'prov-desc'; desc.textContent = provEventDesc(ev);
    var ts = document.createElement('span'); ts.className = 'prov-ts'; ts.textContent = relDate(ev.ts);
    row.appendChild(icon); row.appendChild(desc); row.appendChild(ts);
    tl.appendChild(row);
  });
}

// Detail panel episode cross-link (async, fire-and-forget from renderDetail).
async function loadDetailEpisodes(memId) {
  if (!episodesCache) {
    try {
      var eRes = await fetch('/api/episodes');
      episodesCache = await eRes.json();
    } catch (e) { return; }
  }
  var el = document.getElementById('detail-ep-body');
  if (!el) return; // user navigated away
  var linked = episodesCache.filter(function(ep) {
    return (ep.memoryIds || []).indexOf(memId) !== -1;
  });
  if (!linked.length) {
    var none = document.createElement('div');
    none.style.cssText = 'font-size:11px;color:var(--muted)';
    none.textContent = 'No episodes reference this memory yet.';
    el.appendChild(none);
    return;
  }

  linked.forEach(function(ep) {
    var a = document.createElement('a');
    a.className = 'd-ep-link';
    a.href = '#';
    a.textContent = ep.title;
    a.setAttribute('data-ep-id', ep.id);
    a.addEventListener('click', function(ev) {
      ev.preventDefault();
      switchView('episodes');
      requestAnimationFrame(function() {
        var epEl = document.getElementById('ep-' + a.getAttribute('data-ep-id'));
        if (epEl) epEl.scrollIntoView({ behavior: 'smooth' });
      });
    });
    el.appendChild(a);
  });
}

// ─── Selection ────────────────────────────────────────────────────────────────
function selectNode(id) {
  selectedId = id;
  updateRings();
  updateSidebarFocus();
  var node = state.nodes.find(function(n) { return n.id === id; });
  if (node) renderDetail(node);
}

function clearSelection() {
  selectedId = null;
  editMode = false;
  updateRings();
  updateSidebarFocus();
  renderDetail(null);
}

function focusNode(id) {
  selectNode(id);
  // Centre view on this node in network graph (best-effort)
}

function updateRings() {
  d3.selectAll('.sr').attr('stroke', function(d) {
    return selectedId === d.id ? '#58a6ff' : 'none';
  });
  d3.selectAll('.nc').attr('stroke', function(d) {
    return selectedId === d.id ? '#fff' : 'none';
  });
}

function updateSidebarFocus() {
  document.querySelectorAll('.mem-row').forEach(function(el) {
    el.classList.remove('focused');
  });
  if (selectedId) {
    var el = document.getElementById('mrow-' + selectedId);
    if (el) el.classList.add('focused');
  }

  // Keep Memories table in sync with the shared selectedId.
  document.querySelectorAll('#memories-panel tbody tr[data-id]').forEach(function(tr) {
    tr.classList.toggle('krow-selected', tr.getAttribute('data-id') === selectedId);
  });
}

function filterByType(type) {
  // Toggle: clicking the active filter clears it
  activeTypeFilter = (activeTypeFilter === type) ? null : type;

  d3.selectAll('.nd').style('opacity', function(d) {
    return !activeTypeFilter || d.type === activeTypeFilter ? 1 : 0.15;
  });

  // Update sidebar row highlights
  document.querySelectorAll('.type-row').forEach(function(el) { el.classList.remove('active'); });
  var activeId = activeTypeFilter ? 'trow-' + activeTypeFilter : 'trow-all';
  var activeEl = document.getElementById(activeId);
  if (activeEl) activeEl.classList.add('active');

  updateMarkShownLabel();

  // Re-render the memory table in place when the filter changes while on that tab.
  if (currentView === 'memories') {
    var tableSection = document.getElementById('kpi-table-section');
    if (tableSection) {
      tableSection.innerHTML = '';
      buildKpiTable(tableSection);
    }
  }
}

function updateMarkShownLabel() {
  var btn = document.getElementById('mark-shown-btn');
  if (!btn) return;
  var shown = state.nodes.filter(function(n) { return !activeTypeFilter || n.type === activeTypeFilter; });
  var allMarked = shown.length > 0 && shown.every(function(n) { return deletionQueue.has(n.id); });
  if (allMarked) {
    btn.textContent = 'Unmark all';
    btn.title = 'Remove all from deletion queue';
  } else {
    btn.textContent = 'Mark ' + shown.length + ' shown';
    btn.title = 'Queue every currently visible node for deletion';
  }
}

// ─── Detail panel ─────────────────────────────────────────────────────────────
function renderDetail(node) {
  var detail = document.getElementById('detail');
  var inner = document.getElementById('detail-inner');
  var footer = document.getElementById('detail-footer');
  var empty = document.getElementById('empty-detail');

  if (!node) {
    detail.className = 'hidden';
    return;
  }

  detail.className = '';
  empty.className = 'hidden';
  inner.className = '';
  footer.className = '';

  if (editMode) { renderDetailEdit(node); return; }

  var inQueue = deletionQueue.has(node.id);
  footer.innerHTML =
    '<button class="foot-btn edit" onclick="toggleEdit()">Edit</button>' +
    '<button class="foot-btn ' + (inQueue ? 'unmark' : 'mark') + '" onclick="toggleMark()">' +
      (inQueue ? 'Remove from Queue' : 'Mark for Deletion') + '</button>';

  inner.innerHTML =
    '<div class="d-title">' + escHtml(node.title) + '</div>' +
    '<div><span class="d-badge" style="background:' + typeColor(node.type) + '22;color:' + typeColor(node.type) + '">' + escHtml(node.type) + '</span>' +
      (node.status && node.status !== 'active'
        ? '<span class="d-flag" style="background:' + statusColor(node.status) + '22;color:' + statusColor(node.status) + '">' + escHtml(node.status) + '</span>'
        : '') +
      (node.prune_candidate ? '<span class="d-flag" style="background:#d2992222;color:#d29922">prune candidate</span>' : '') +
      (node.sensitivity && node.sensitivity !== 'normal'
        ? '<span class="d-flag" style="background:#f8514922;color:#f85149">' + escHtml(node.sensitivity) + '</span>'
        : '') +
      (node.injection_policy && node.injection_policy !== 'automatic'
        ? '<span class="d-flag" style="background:#8b949e22;color:#8b949e">inject: ' + escHtml(node.injection_policy) + '</span>'
        : '') +
      (node.tier === 'project' && node.project ? ' <span style="color:var(--muted);font-size:10px">· ' + escHtml(node.project) + '</span>' : '') +
    '</div>' +
    (node.prune_reason ? '<div class="d-reason">' + escHtml(node.prune_reason) + '</div>' : '') +
    '<hr class="d-sep">' +
    '<div class="d-row"><span class="d-key">Weight</span><div class="wbar-wrap"><div class="wbar-fill" style="width:' + (node.weight * 100).toFixed(0) + '%"></div></div><span class="d-val" style="min-width:32px">' + node.weight.toFixed(2) + '</span></div>' +
    '<div class="d-row"><span class="d-key">Confidence</span><div class="wbar-wrap"><div class="wbar-fill" style="width:' + (node.confidence * 100).toFixed(0) + '%;background:#34d399"></div></div><span class="d-val" style="min-width:32px">' + node.confidence.toFixed(2) + '</span></div>' +
    '<div class="d-row"><span class="d-key">Centrality</span><div class="wbar-wrap"><div class="wbar-fill" style="width:' + (node.centrality * 100).toFixed(0) + '%;background:#a78bfa"></div></div><span class="d-val" style="min-width:32px">' + node.centrality.toFixed(2) + '</span></div>' +
    '<div class="d-row"><span class="d-key">Accesses</span><span class="d-val">' + node.access_count + '</span></div>' +
    '<div class="d-row"><span class="d-key">Created</span><span class="d-val">' + escHtml(relDate(node.created)) + '</span></div>' +
    '<div class="d-row"><span class="d-key">Last seen</span><span class="d-val">' + escHtml(relDate(node.last_accessed)) + '</span></div>' +
    (node.observed_at ? '<div class="d-row"><span class="d-key">Observed</span><span class="d-val">' + escHtml(relDate(node.observed_at)) + '</span></div>' : '') +
    (node.valid_from ? '<div class="d-row"><span class="d-key">Valid from</span><span class="d-val">' + escHtml(relDate(node.valid_from)) + '</span></div>' : '') +
    (node.expires_at ? '<div class="d-row"><span class="d-key">Expires</span><span class="d-val">' + escHtml(relDate(node.expires_at)) + '</span></div>' : '') +
    (node.supersedes && node.supersedes.length
      ? '<div class="d-row"><span class="d-key">Supersedes</span><span class="d-val">' + node.supersedes.length + '</span></div>' +
        node.supersedes.map(function(pid) {
          return '<div class="d-reason" style="cursor:pointer;text-decoration:underline" onclick="selectNode(' + JSON.stringify(pid) + ')">' + escHtml(pid) + '</div>';
        }).join('')
      : '') +
    (node.evidence_refs && node.evidence_refs.length
      ? '<div class="d-row"><span class="d-key">Evidence</span><span class="d-val">' + node.evidence_refs.length + '</span></div>' +
        node.evidence_refs.map(function(ref) { return '<div class="d-reason">' + escHtml(ref) + '</div>'; }).join('')
      : '') +
    (node.schema_version ? '<div class="d-row"><span class="d-key">Schema</span><span class="d-val">v' + node.schema_version + '</span></div>' : '') +
    (node.tags && node.tags.length ? '<div class="tags-row">' + node.tags.map(function(t) { return '<span class="tag">' + escHtml(t) + '</span>'; }).join('') + '</div>' : '') +
    '<div class="d-content">' + escHtml(node.content) + '</div>' +
    '<div style="font-size:9px;color:var(--muted);word-break:break-all">' + escHtml(node.id) + '</div>';

  inner.appendChild(buildDetailAccordion('Provenance', 'detail-prov-body', 'prov'));
  loadDetailProvenance(node);

  inner.appendChild(buildDetailAccordion('Episodes', 'detail-ep-body', 'ep'));
  loadDetailEpisodes(node.id);
}

function renderDetailEdit(node) {
  var inner = document.getElementById('detail-inner');
  var footer = document.getElementById('detail-footer');

  footer.innerHTML =
    '<button class="foot-btn cancel" onclick="cancelEdit()">Cancel</button>' +
    '<button class="foot-btn save" id="save-btn" onclick="saveEdit()">Save</button>';

  inner.innerHTML =
    '<div class="d-title">Editing memory</div>' +
    '<div><span class="d-badge" style="background:' + typeColor(node.type) + '22;color:' + typeColor(node.type) + '">' + escHtml(node.type) + '</span></div>' +
    '<hr class="d-sep">' +
    '<div class="edit-field"><label>Weight</label><div class="edit-slider-row">' +
      '<input type="range" id="edit-weight" min="0" max="1" step="0.01" value="' + node.weight + '" oninput="document.getElementById(\\'ew-val\\').textContent=(+this.value).toFixed(2)">' +
      '<span class="edit-slider-val" id="ew-val">' + node.weight.toFixed(2) + '</span></div></div>' +
    '<div class="edit-field"><label>Confidence</label><div class="edit-slider-row">' +
      '<input type="range" id="edit-confidence" min="0" max="1" step="0.01" value="' + node.confidence + '" oninput="document.getElementById(\\'ec-val\\').textContent=(+this.value).toFixed(2)">' +
      '<span class="edit-slider-val" id="ec-val">' + node.confidence.toFixed(2) + '</span></div></div>' +
    '<div class="edit-field"><label>Tags (comma-separated)</label>' +
      '<input type="text" id="edit-tags" value="' + escAttr((node.tags || []).join(', ')) + '"></div>' +
    '<div class="edit-field"><label>Content</label>' +
      '<textarea id="edit-content">' + escHtml(node.content) + '</textarea></div>';
}

// ─── Editing ──────────────────────────────────────────────────────────────────
function toggleEdit() {
  if (!selectedId) return;
  editMode = true;
  var node = state.nodes.find(function(n) { return n.id === selectedId; });
  if (node) renderDetail(node);
}

function cancelEdit() {
  editMode = false;
  var node = state.nodes.find(function(n) { return n.id === selectedId; });
  if (node) renderDetail(node);
}

async function saveEdit() {
  if (!selectedId) return;
  var node = state.nodes.find(function(n) { return n.id === selectedId; });
  if (!node) return;

  var patch = {
    content: document.getElementById('edit-content').value,
    tags: document.getElementById('edit-tags').value.split(',').map(function(t) { return t.trim(); }).filter(Boolean),
    weight: parseFloat(document.getElementById('edit-weight').value),
    confidence: parseFloat(document.getElementById('edit-confidence').value)
  };

  var saveBtn = document.getElementById('save-btn');
  saveBtn.disabled = true;
  saveBtn.textContent = 'Saving…';

  try {
    var res = await fetch('/api/memories/' + encodeURIComponent(selectedId), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    var result = await res.json();
    if (!res.ok || !result.ok) { alert('Save failed.'); saveBtn.disabled = false; saveBtn.textContent = 'Save'; return; }

    // Apply locally
    node.content = patch.content;
    node.tags = patch.tags;
    node.weight = patch.weight;
    node.confidence = patch.confidence;
    node.title = (patch.content.split('\\n')[0].replace(/^#+\\s*/, '').trim() || node.title).slice(0, 80);

    editMode = false;

    if (result.embeddingChanged) {
      // Embedding moved — reflow PCA + edges from the server
      await reloadData(selectedId);
    } else {
      recomputeMetrics();
      renderMetrics();
      renderDetail(node);
    }
  } catch (e) {
    alert('Save failed: ' + e.message);
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save';
  }
}

// Refetch graph data WITHOUT clearing the deletion queue or selection.
async function reloadData(keepId) {
  var res = await fetch('/api/data');
  var data = await res.json();
  state = data;
  // Drop queue entries for memories that no longer exist
  Array.from(deletionQueue).forEach(function(id) {
    if (!state.nodes.find(function(n) { return n.id === id; })) deletionQueue.delete(id);
  });
  renderMetrics();
  renderLegend();
  renderQueue();
  renderView();
  if (keepId && state.nodes.find(function(n) { return n.id === keepId; })) selectNode(keepId);
}

// ─── Deletion queue ───────────────────────────────────────────────────────────
function toggleQueue(id) {
  if (deletionQueue.has(id)) deletionQueue.delete(id);
  // Never queue an id the current graph does not contain: it could only be a
  // memory that has already left the vault, and it would sit in the queue
  // failing forever.
  else if (state.nodes.find(function(n) { return n.id === id; })) deletionQueue.add(id);
  else return;
  renderQueue();
  if (selectedId === id && !editMode) {
    var node = state.nodes.find(function(n) { return n.id === id; });
    if (node) renderDetail(node);
  }
}

function toggleMark() {
  if (selectedId) toggleQueue(selectedId);
}

function removeFromQueue(id) {
  deletionQueue.delete(id);
  renderQueue();
  if (selectedId === id && !editMode) {
    var node = state.nodes.find(function(n) { return n.id === id; });
    if (node) renderDetail(node);
  }
}

function markAllShown() {
  var shown = state.nodes.filter(function(n) { return !activeTypeFilter || n.type === activeTypeFilter; });
  var allMarked = shown.length > 0 && shown.every(function(n) { return deletionQueue.has(n.id); });
  if (allMarked) {
    shown.forEach(function(n) { deletionQueue.delete(n.id); });
  } else {
    shown.forEach(function(n) { deletionQueue.add(n.id); });
  }
  renderQueue();
  if (selectedId && !editMode) {
    var node = state.nodes.find(function(n) { return n.id === selectedId; });
    if (node) renderDetail(node);
  }
}

function updateMarkedRings() {
  d3.selectAll('.mr').attr('stroke', function(d) {
    return deletionQueue.has(d.id) ? '#f85149' : 'none';
  });
  // Sidebar row toggles
  document.querySelectorAll('.mem-row-mark').forEach(function(el) {
    var queued = deletionQueue.has(el.dataset.id);
    el.className = 'mem-row-mark' + (queued ? ' queued' : '');
    el.textContent = queued ? '\\u2715' : '+';
    el.title = queued ? 'Remove from deletion queue' : 'Mark for deletion';
  });
  // Memory-table mark buttons. Selected without a panel prefix: buildKpiTable
  // renders into #memories-panel, so scoping to #kpi-panel matched nothing and
  // the table's +/x never tracked the queue.
  document.querySelectorAll('.krow-mark[data-id]').forEach(function(btn) {
    var queued = deletionQueue.has(btn.getAttribute('data-id'));
    btn.className = 'krow-mark' + (queued ? ' queued' : '');
    btn.textContent = queued ? '\\u2715' : '+';
  });
}

function unmarkAll() {
  deletionQueue.clear();
  renderQueue();
  if (selectedId && !editMode) {
    var node = state.nodes.find(function(n) { return n.id === selectedId; });
    if (node) renderDetail(node);
  }
}

function renderQueue() {
  var list = document.getElementById('queue-list');
  var countEl = document.getElementById('queue-count');
  var btn = document.getElementById('delete-btn');
  var unmarkBtn = document.getElementById('unmark-all-btn');
  var n = deletionQueue.size;
  countEl.textContent = n;
  btn.disabled = n === 0;
  // Owned here so the transient "Deleting…" label from executeDelete can never
  // stick and make a working button look permanently hung.
  btn.textContent = 'Delete Marked Memories';
  if (unmarkBtn) {
    unmarkBtn.disabled = n === 0;
    unmarkBtn.style.display = n > 0 ? '' : 'none';
  }
  list.innerHTML = '';
  deletionQueue.forEach(function(id) {
    var node = state.nodes.find(function(n) { return n.id === id; });
    if (!node) return;
    var item = document.createElement('div');
    item.className = 'queue-item';
    item.innerHTML =
      '<div class="mem-row-dot" style="background:' + typeColor(node.type) + '"></div>' +
      '<span class="queue-item-title">' + escHtml(node.title) + '</span>' +
      '<button class="queue-remove" onclick="removeFromQueue(\\'' + id + '\\')" title="Remove">&#215;</button>';
    list.appendChild(item);
  });
  updateMarkedRings();
  updateMarkShownLabel();
}

async function executeDelete() {
  var ids = Array.from(deletionQueue);
  if (ids.length === 0) return;
  var msg = 'Delete ' + ids.length + ' memor' + (ids.length === 1 ? 'y' : 'ies') + '? This cannot be undone.';
  if (!confirm(msg)) return;

  var btn = document.getElementById('delete-btn');
  btn.disabled = true;
  btn.textContent = 'Deleting…';

  var failed = [];
  var alreadyGone = [];
  for (var i = 0; i < ids.length; i++) {
    var id = ids[i];
    try {
      var res = await fetch('/api/memories/' + encodeURIComponent(id), { method: 'DELETE' });
      // A 404 means the vault no longer holds it — another process removed it
      // first. Drop it like a success so it cannot wedge the queue, but say so
      // rather than letting it vanish unexplained.
      if (res.ok || res.status === 404) {
        if (res.status === 404) alreadyGone.push(id);
        deletionQueue.delete(id);
        state.nodes = state.nodes.filter(function(n) { return n.id !== id; });
        state.edges = state.edges.filter(function(e) { return e.source !== id && e.target !== id; });
        if (selectedId === id) { selectedId = null; renderDetail(null); }
      } else {
        failed.push(id);
      }
    } catch (e) {
      failed.push(id);
    }
  }

  // Recompute metrics from remaining nodes
  recomputeMetrics();
  renderMetrics();
  renderQueue();
  renderView();

  var notes = [];
  if (failed.length) {
    notes.push('Failed to delete ' + failed.length + ' memor' + (failed.length === 1 ? 'y' : 'ies') + '.');
  }
  if (alreadyGone.length) {
    notes.push(alreadyGone.length + ' memor' + (alreadyGone.length === 1 ? 'y was' : 'ies were') +
      ' already removed from the vault by another process.');
  }
  if (notes.length) alert(notes.join('\\n'));
}

function recomputeMetrics() {
  var byType = {}, byTier = {}, byStatus = {};
  state.nodes.forEach(function(n) {
    byType[n.type] = (byType[n.type] || 0) + 1;
    byTier[n.tier] = (byTier[n.tier] || 0) + 1;
    // byStatus was omitted here, so the status breakdown collapsed to "None"
    // after the first deletion until the next refresh.
    byStatus[n.status] = (byStatus[n.status] || 0) + 1;
  });
  var sorted = state.nodes.slice().sort(function(a,b) { return b.access_count - a.access_count; });
  state.metrics = {
    total: state.nodes.length,
    byType: byType,
    byTier: byTier,
    byStatus: byStatus,
    topAccessed: sorted.slice(0, 8).map(function(n) {
      return { id: n.id, title: n.title, access_count: n.access_count, type: n.type };
    }),
    lowestRanked: state.nodes.filter(function(n) { return n.type !== 'decision'; })
      .slice().sort(function(a,b) { return a.weight - b.weight; }).slice(0, 8)
      .map(function(n) { return { id: n.id, title: n.title, weight: n.weight, type: n.type }; })
  };
}

// ─── Tooltip ──────────────────────────────────────────────────────────────────
function showTooltip(ev, d) {
  var tip = document.getElementById('tooltip');
  document.getElementById('t-title').textContent = d.title;
  document.getElementById('t-meta').innerHTML =
    '<span style="color:' + typeColor(d.type) + '">' + escHtml(d.type) + '</span>' +
    (d.project ? ' · ' + escHtml(d.project) : '') +
    '<br>Weight: ' + d.weight.toFixed(2) +
    ' · Accesses: ' + d.access_count +
    (d.centrality > 0 ? '<br>Centrality: ' + d.centrality.toFixed(2) + ' (' + state.edges.filter(function(e) { return e.source === d.id || e.target === d.id; }).length + ' connections)' : '');
  tip.className = '';
  posTooltip(ev);
}

function hideTooltip() { document.getElementById('tooltip').className = 'hidden'; }

function posTooltip(ev) {
  var tip = document.getElementById('tooltip');
  var x = ev.clientX + 14, y = ev.clientY - 36;
  tip.style.left = Math.min(x, window.innerWidth - 240) + 'px';
  tip.style.top = Math.max(y, 6) + 'px';
}

document.addEventListener('mousemove', function(ev) {
  var tip = document.getElementById('tooltip');
  if (!tip.classList.contains('hidden')) posTooltip(ev);
});

// ─── Refresh ──────────────────────────────────────────────────────────────────
async function refresh() {
  var btn = document.querySelector('.hbtn');
  btn.textContent = 'Loading…';
  btn.disabled = true;
  try {
    var res = await fetch('/api/data');
    var data = await res.json();
    deletionQueue.clear();
    metricsCache = null;
    episodesCache = null;
    init(data);
  } catch (e) {
    alert('Refresh failed: ' + e.message);
  } finally {
    btn.textContent = '↻ Refresh';
    btn.disabled = false;
  }
}

// ─── Start ────────────────────────────────────────────────────────────────────
init(INITIAL);
</script>
</body>
</html>`;
}
