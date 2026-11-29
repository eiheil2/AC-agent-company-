window.__ModuleLoader__.load({
  id: 'dsh-opencode-link',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'opencodeLink';
    const ENTRY_ID = 'opencode-link';
    const API = 'api/plugins/opencode-link';
    const STYLE_ATTR = 'data-plugin';
    const STYLE_VALUE = 'dsh-opencode-link';
    const MODEL_LINE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@+-]*(?:#[A-Za-z0-9._:-]+)?$/u;
    const MAX_MODEL_BYTES = 256;

    const CSS = `
.dsh-oc-section {
  max-width: 780px;
  min-width: 0;
}
.dsh-oc-panel {
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family, inherit);
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding-bottom: 12px;
  min-width: 0;
}
.dsh-oc-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh-oc-title-wrap {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  min-width: 0;
  flex: 1 1 280px;
}
.dsh-oc-mark {
  width: 36px;
  height: 36px;
  flex-shrink: 0;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l3));
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-primary);
}
.dsh-oc-title-text {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.dsh-oc-h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--dsw-alias-label-primary);
}
.dsh-oc-h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--dsw-alias-label-primary);
}
.dsh-oc-muted {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.dsh-oc-header-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  max-width: 100%;
}
.dsh-oc-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 11px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.2;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l3);
  color: var(--dsw-alias-label-secondary);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-oc-status-pill.is-ok {
  background: var(--dsw-alias-state-success-tertiary, var(--dsw-alias-bg-layer-2));
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 35%, var(--dsw-alias-border-l3));
  color: var(--dsw-alias-state-success-primary);
}
.dsh-oc-status-pill.is-error {
  background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-bg-layer-2));
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, var(--dsw-alias-border-l3));
  color: var(--dsw-alias-state-error-primary);
}
.dsh-oc-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: currentColor;
  flex-shrink: 0;
}
.dsh-oc-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 13px;
  border-radius: var(--dsw-radius-sm, 8px);
  font-size: 12.5px;
  line-height: 1.45;
  border: 1px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
}
.dsh-oc-banner.is-success {
  background: var(--dsw-alias-state-success-tertiary, var(--dsw-alias-bg-layer-2));
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 38%, transparent);
}
.dsh-oc-banner.is-error {
  background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-bg-layer-2));
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-oc-banner.is-warn {
  background: var(--dsw-alias-state-warn-tertiary, var(--dsw-alias-bg-layer-2));
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-label) 35%, var(--dsw-alias-border-l2));
  color: var(--dsw-alias-label-secondary);
}
.dsh-oc-block {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.dsh-oc-block-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-oc-surface {
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2));
  border: 1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l3));
  overflow: hidden;
  min-width: 0;
}
.dsh-oc-surface-pad {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.dsh-oc-default-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  background: var(--dsw-alias-bg-layer-1);
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  flex-wrap: wrap;
}
.dsh-oc-default-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 200px;
}
.dsh-oc-default-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 260px;
  min-width: 0;
  max-width: 100%;
}
.dsh-oc-list {
  display: flex;
  flex-direction: column;
}
.dsh-oc-model-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  min-width: 0;
  transition: background-color 0.14s ease;
}
.dsh-oc-model-row:last-child {
  border-bottom: none;
}
.dsh-oc-model-row:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-oc-model-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 220px;
}
.dsh-oc-model-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}
.dsh-oc-model-title-line {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
.dsh-oc-model-name {
  font-size: 13px;
  font-weight: 550;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsh-oc-model-id {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  overflow-wrap: anywhere;
}
.dsh-oc-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.3;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  border: 1px solid var(--dsw-alias-border-l2);
  white-space: nowrap;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-oc-tag.is-accent {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 34%, transparent);
  color: var(--dsw-alias-state-business-primary);
}
.dsh-oc-tag.is-success {
  background: var(--dsw-alias-state-success-tertiary, var(--dsw-alias-bg-layer-1));
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 32%, transparent);
  color: var(--dsw-alias-state-success-primary);
}
.dsh-oc-tag.is-warn {
  background: var(--dsw-alias-state-warn-tertiary, var(--dsw-alias-bg-layer-1));
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-label) 36%, transparent);
  color: var(--dsw-alias-label-secondary);
}
.dsh-oc-row-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  flex-wrap: wrap;
}
.dsh-oc-input,
.dsh-oc-select {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  min-height: 34px;
  padding: 6px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  transition: border-color 0.14s ease, background-color 0.14s ease;
}
.dsh-oc-select option {
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
}
.dsh-oc-input:hover:not(:disabled),
.dsh-oc-select:hover:not(:disabled) {
  border-color: var(--dsw-alias-border-l3);
}
.dsh-oc-input:disabled,
.dsh-oc-select:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.dsh-oc-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 32px;
  padding: 5px 12px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  max-width: 100%;
  transition: background-color 0.14s ease, border-color 0.14s ease, opacity 0.14s ease;
}
.dsh-oc-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l3);
}
.dsh-oc-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.dsh-oc-btn.is-primary {
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-state-business-primary));
  border-color: transparent;
  color: var(--dsw-alias-label-primary-foreground);
  font-weight: 600;
}
.dsh-oc-btn.is-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-state-business-primary));
  border-color: transparent;
}
.dsh-oc-btn.is-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--dsw-alias-label-secondary);
  padding: 4px 8px;
  min-height: 28px;
}
.dsh-oc-btn.is-ghost:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-oc-btn.is-danger-ghost:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-oc-btn.is-sm {
  min-height: 28px;
  padding: 4px 10px;
  font-size: 12px;
}
.dsh-oc-custom-add {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px;
  background: var(--dsw-alias-bg-layer-1);
  border-top: 1px solid var(--dsw-alias-border-l2);
  flex-wrap: wrap;
}
.dsh-oc-catalog-toolbar {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-oc-filter-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-oc-chips {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dsh-oc-chip-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.dsh-oc-chip-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l3);
  color: var(--dsw-alias-label-primary);
}
.dsh-oc-chip-btn.is-active {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, var(--dsw-alias-bg-layer-1));
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, var(--dsw-alias-border-l3));
  color: var(--dsw-alias-state-business-primary);
  font-weight: 600;
}
.dsh-oc-catalog-scroll {
  max-height: 300px;
  overflow-y: auto;
}
.dsh-oc-empty {
  padding: 20px 16px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
}
.dsh-oc-scanning-bar {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 10px 16px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 7%, var(--dsw-alias-bg-layer-1));
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-oc-spinner {
  width: 14px;
  height: 14px;
  border-radius: 999px;
  border: 2px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 28%, transparent);
  border-top-color: var(--dsw-alias-state-business-primary);
  animation: dsh-oc-spin 0.8s linear infinite;
  flex-shrink: 0;
}
@keyframes dsh-oc-spin {
  to { transform: rotate(360deg); }
}
.dsh-oc-check {
  width: 16px;
  height: 16px;
  accent-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-state-business-primary));
  cursor: pointer;
  flex-shrink: 0;
}
.dsh-oc-metrics-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
.dsh-oc-metric-card {
  padding: 12px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.dsh-oc-metric-label {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}
.dsh-oc-metric-val {
  font-size: 18px;
  font-weight: 650;
  line-height: 1.25;
  color: var(--dsw-alias-label-primary);
  font-variant-numeric: tabular-nums;
}
.dsh-oc-progress-track {
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l2);
  overflow: hidden;
}
.dsh-oc-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-state-success-primary);
  transition: width 0.25s ease;
}
.dsh-oc-progress-fill.is-warn {
  background: var(--dsw-alias-state-warn-label);
}
.dsh-oc-progress-fill.is-danger {
  background: var(--dsw-alias-state-error-primary);
}
.dsh-oc-cal-history {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 4px;
}
.dsh-oc-cal-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 6px 10px;
  border-radius: var(--dsw-radius-xs, 4px);
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-oc-details {
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2));
  border: 1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l3));
  overflow: hidden;
}
.dsh-oc-details.is-sub {
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
}
.dsh-oc-summary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 13px 16px;
  cursor: pointer;
  user-select: none;
  transition: background-color 0.14s ease;
}
.dsh-oc-details.is-sub .dsh-oc-summary {
  padding: 10px 12px;
}
.dsh-oc-summary::-webkit-details-marker {
  display: none;
}
.dsh-oc-summary:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-oc-summary-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex-wrap: wrap;
}
.dsh-oc-chevron {
  width: 16px;
  height: 16px;
  color: var(--dsw-alias-label-secondary);
  transition: transform 0.18s ease;
  flex-shrink: 0;
}
.dsh-oc-details[open] .dsh-oc-chevron {
  transform: rotate(180deg);
}
.dsh-oc-details-body {
  padding: 14px 16px 16px;
  border-top: 1px solid var(--dsw-alias-border-l2);
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.dsh-oc-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.dsh-oc-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.dsh-oc-field-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12.5px;
  font-weight: 550;
  color: var(--dsw-alias-label-primary);
}
.dsh-oc-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 0;
}
.dsh-oc-switch-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsh-oc-switch {
  position: relative;
  width: 38px;
  height: 22px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-state-idle-primary, var(--dsw-alias-border-l3));
  padding: 0;
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 0.16s ease, border-color 0.16s ease;
}
.dsh-oc-switch[aria-checked="true"] {
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-state-business-primary));
  border-color: transparent;
}
.dsh-oc-switch:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.dsh-oc-switch-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  background: var(--dsw-alias-switch-thumb);
  transition: transform 0.16s ease, background-color 0.16s ease;
  box-shadow: var(--dsw-elevation-stroke);
}
.dsh-oc-switch[aria-checked="true"] .dsh-oc-switch-thumb {
  transform: translateX(16px);
  background: var(--dsw-alias-label-primary-foreground);
}
.dsh-oc-test-result {
  padding: 12px 14px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsh-oc-test-pre {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
}
.dsh-oc-usage-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dsh-oc-savebar {
  position: sticky;
  bottom: 8px;
  z-index: 4;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 11px 14px;
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-module-platform);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 42%, var(--dsw-alias-border-l3));
  box-shadow: var(--dsw-elevation-prominent);
}
.dsh-oc-panel button:focus-visible,
.dsh-oc-panel input:focus-visible,
.dsh-oc-panel select:focus-visible,
.dsh-oc-panel summary:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
@media (max-width: 640px) {
  .dsh-oc-grid,
  .dsh-oc-metrics-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .dsh-oc-default-bar,
  .dsh-oc-model-row,
  .dsh-oc-savebar {
    padding-left: 12px;
    padding-right: 12px;
  }
  .dsh-oc-row-actions {
    width: 100%;
    justify-content: flex-end;
  }
}
`;

    const EN = {
      title: 'OpenCode CLI',
      summary: 'Discover OpenCode models, switch defaults, track local quota metering, and configure the CLI.',
      intro: 'Connect DSH to your local OpenCode CLI. Selected models are published to the DSH /model switcher.',
      dismiss: 'Dismiss',
      providerFilterLabel: 'Filter by provider',
      absoluteWorkspaceRequired: 'Enter an absolute workspace path or leave it blank.',
      modelRequired: 'Choose a default model before saving.',
      modelInvalid: 'Enter a valid provider/model ID matching OpenCode format (max 256 bytes, no spaces).',
      timeoutInvalid: 'Timeout must be between 1,000 and 3,600,000 ms.',
      keepOneModel: 'Keep at least one enabled model.',
      scanSuccess: 'Discovered {count} model(s) from OpenCode.',
      scanFailed: 'Could not scan OpenCode models.',
      scanningHint: 'Querying OpenCode CLI (--standalone)… this usually takes 30–60s.',
      statusLoading: 'Checking OpenCode CLI…',
      statusUnavailable: 'Settings are unavailable in this session.',
      statusRefreshed: 'OpenCode CLI is ready ({version}).',
      errorCli: 'Could not start OpenCode CLI. Check the executable path and Host permissions.',
      errorTimeout: 'OpenCode CLI timed out while waiting for a response.',
      errorAuth: 'OpenCode requires a valid provider login or API configuration.',
      errorQuota: 'The selected provider reported that its usage quota is unavailable.',
      errorRateLimit: 'The provider rate limit was reached. Wait briefly and retry.',
      errorEmpty: 'OpenCode completed without returning text.',
      errorUnknown: 'Operation failed. Check the OpenCode CLI in the DSH Host environment.',
      modelSection: 'Models & DSH Switcher',
      modelSectionHint: 'Choose a default model and toggle which OpenCode models appear in DSH /model.',
      defaultModel: 'Default OpenCode model',
      defaultModelHint: 'Used when selecting OpenCode as default or when fallback applies.',
      selectDefault: 'Select default model…',
      enabledHeading: 'Published to DSH',
      enabledCount: '{count} published',
      defaultBadge: 'Default',
      inDshBadge: 'In DSH',
      setDefault: 'Set default',
      renameModel: 'Rename label',
      renamePlaceholder: 'Display name in DSH',
      doneRename: 'Done',
      removeModel: 'Remove model',
      customAddTitle: 'Add model manually',
      customIdPlaceholder: 'provider/model-id (e.g. opencode/deepseek-v4.1-flash-free)',
      customNamePlaceholder: 'Optional label',
      addCustom: 'Add',
      catalogHeading: 'OpenCode model catalog',
      scan: 'Scan OpenCode',
      rescan: 'Rescan',
      scanning: 'Scanning…',
      scanMetaCached: 'Cached · {duration}',
      scanMetaFresh: 'Fresh scan · {duration}',
      scanMetaStale: 'Cached from earlier',
      noModels: 'No scanned model catalog cached yet. Scan your local OpenCode CLI once to pick and switch models without typing IDs manually.',
      noModelsScanned: 'OpenCode CLI returned 0 models. Check provider configuration or sign-in on the Host.',
      filterPlaceholder: 'Filter by model ID or provider…',
      providerAll: 'All',
      addVisible: 'Publish visible ({count})',
      noFilterMatch: 'No discovered models match "{query}".',
      enableInDsh: 'Publish to DSH /model',

      quotaSection: 'Usage metering & multi-round calibration',
      quotaSectionHint: 'Tracks DSH bridge turns locally and reconciles multi-round drift (OpenCode CLI has no unauthenticated official balance API).',
      quotaSyncBtn: 'Sync CLI stats',
      quotaSyncing: 'Syncing…',
      quotaSynced: 'Synced local OpenCode CLI stats ({steps} steps).',
      quotaSyncFailed: 'Could not read local OpenCode CLI statistics.',
      quotaModeMeterOnly: 'Metering mode',
      quotaModeTracked: 'Quota tracked',
      quotaMetricEstimate: 'Calibrated cycle usage',
      quotaMetricMetered: 'DSH live meter',
      quotaMetricCliStats: 'OpenCode CLI (7d DB)',
      quotaDriftUnverified: '1.00× raw',
      quotaDriftAnchored: 'Anchor set ({count})',
      quotaDriftMulti: '{factor}× ({count} rounds)',
      quotaRemaining: '{remaining} left ({pct}%)',
      quotaLimitLabel: 'of {limit}',
      quotaReqsLabel: '{count} reqs',
      quotaCliNotSynced: 'Not synced yet',
      quotaCliMeta: '{sessions} sessions · {prompts} prompts · {steps} steps',
      quotaHitAlert: 'Provider reported quota limit reached on {model} at ~{value}.',
      quotaAdoptLimit: 'Adopt as quota limit',
      quotaCalibrateHeading: 'Budget & multi-round calibration',
      quotaCalibrateSummary: 'Configure reference cap, enter observed actual usage across rounds, or reset cycle.',
      quotaUnitLabel: 'Tracked unit',
      quotaUnitTokens: 'Tokens (in + out + reasoning)',
      quotaUnitRequests: 'Requests / turns',
      quotaCycleLabel: 'Reset cycle',
      quotaCycleDaily: 'Daily',
      quotaCycleWeekly: 'Weekly',
      quotaCycleMonthly: 'Monthly',
      quotaCycleTotal: 'Manual only',
      quotaLimitInput: 'Reference limit (0 = metering only)',
      quotaSaveBudget: 'Save budget',
      quotaCalModeLabel: 'Calibration input',
      quotaCalModeUsed: 'Actual used so far',
      quotaCalModeRemaining: 'Remaining quota left',
      quotaCalValueLabel: 'Observed reading',
      quotaCalNoteLabel: 'Round note (optional)',
      quotaCalNotePlaceholder: 'e.g. Round 2 dashboard check',
      quotaCalApply: 'Apply calibration',
      quotaCalInvalid: 'Enter a valid non-negative reading (and positive limit when using Remaining).',
      quotaCalApplied: 'Recorded calibration round #{count}. Current drift factor: {factor}×.',
      quotaBudgetSaved: 'Usage budget settings updated.',
      quotaResetCycle: 'Reset cycle',
      quotaResetDone: 'Current cycle counters reset.',
      quotaHistoryHeading: 'Recent calibration rounds',
      quotaRoundAnchor: 'Baseline anchor · raw {raw} -> observed {obs}',
      quotaRoundInterval: '+{dRaw} raw / +{dObs} observed ({factor}×)',
      quotaBreakdownHeading: 'Cycle breakdown by model',

      runtimeHeading: 'CLI & runtime settings',
      runtimeHint: 'Executable path, workspace, agent permissions, and timeouts.',
      executable: 'OpenCode executable',
      executableHint: 'Absolute path or command in the DSH Host PATH.',
      workspace: 'Workspace directory',
      workspaceHint: 'Absolute path; leave blank to use the DSH Host working directory.',
      agent: 'OpenCode agent',
      agentHint: 'Runs with OpenCode’s own tools and permissions, outside DSH tool approval.',
      standalone: 'Isolated server per call (--standalone)',
      standaloneHint: 'Avoids stale state or version mismatch against background OpenCode services.',
      thinking: 'Stream reasoning blocks',
      thinkingHint: 'Forward OpenCode reasoning output to DSH when the model emits it.',
      timeout: 'Request timeout (ms)',
      timeoutHint: '1,000–3,600,000 ms for chat/test generation runs.',
      testSection: 'Connection test',
      testModelLabel: 'Model to verify',
      testCaveat: 'Explicit only: sends one tiny prompt to verify the selected saved model (may consume provider quota). Runs in a temporary empty directory with OpenCode agent plugins/tools active, outside DSH sandbox.',
      test: 'Send test prompt',
      testing: 'Testing…',
      testSuccess: 'Connection verified ({model}).',
      testFailure: 'Connection test failed.',
      testNeedsSave: 'Save pending changes before running a test.',
      testNeedsModel: 'Save at least one model before testing.',
      response: 'Reply',
      usage: 'Usage',
      usageInput: 'Input',
      usageOutput: 'Output',
      usageReasoning: 'Reasoning',
      usageTotal: 'Total',
      usageCacheRead: 'Cache read',
      usageCacheWrite: 'Cache write',
      cliAvailable: 'CLI ready',
      cliUnavailable: 'CLI unavailable',
      cliCustomPath: 'Custom path',
      cliSystemPath: 'Host PATH',
      workspaceCustom: 'Workspace set',
      refreshStatus: 'Refresh CLI',
      refreshing: 'Checking…',
      unsavedTitle: 'Unsaved changes',
      unsavedHint: 'Save & publish to update DSH /model immediately.',
      save: 'Save & Publish',
      saving: 'Saving…',
      discard: 'Discard',
      saved: 'Saved and published {count} model(s) to DSH.',
      saveFailed: 'Could not save settings. Review Host permissions or retry.',
      quota: 'Provider quotas are enforced remotely by OpenCode / upstream providers.',
    };

    const ZH = {
      title: 'OpenCode CLI',
      summary: '扫描 OpenCode 模型目录、一键切换默认模型、记录本地用量与多轮纠偏。',
      intro: '将 DSH 接入本地 OpenCode CLI；勾选保存的模型会自动同步到 DSH 的 /model 选择器。',
      dismiss: '关闭提示',
      providerFilterLabel: '按 Provider 筛选',
      absoluteWorkspaceRequired: '工作区须填写绝对路径，或留空使用 Host 当前目录。',
      modelRequired: '保存前请选择默认模型。',
      modelInvalid: '请输入有效的 provider/model ID（不能包含空格，最长 256 字节）。',
      timeoutInvalid: '超时时间须在 1,000 到 3,600,000 毫秒之间。',
      keepOneModel: '至少保留一个已发布模型。',
      scanSuccess: '已从 OpenCode 发现 {count} 个可用模型。',
      scanFailed: '扫描 OpenCode 模型失败。',
      scanningHint: '正在通过 OpenCode CLI (--standalone) 读取模型目录… 通常需要 30–60 秒。',
      statusLoading: '正在检查 OpenCode CLI…',
      statusUnavailable: '当前会话无法读取设置。',
      statusRefreshed: 'OpenCode CLI 就绪（{version}）。',
      errorCli: '无法启动 OpenCode CLI，请检查可执行路径与 Host 权限。',
      errorTimeout: 'OpenCode CLI 响应超时。',
      errorAuth: 'OpenCode 需要有效的 Provider 登录或配置。',
      errorQuota: '所选模型服务返回额度不足或不可用。',
      errorRateLimit: '模型服务触发速率限制，请稍后重试。',
      errorEmpty: 'OpenCode 已结束但未返回任何文本。',
      errorUnknown: '操作失败，请在 DSH Host 环境检查 OpenCode CLI。',
      modelSection: '模型列表与切换',
      modelSectionHint: '切换 OpenCode 默认模型，并勾选要发布到 DSH /model 选择器的模型。',
      defaultModel: '默认模型',
      defaultModelHint: '作为 OpenCode Provider 的默认回退或首选模型。',
      selectDefault: '选择默认模型…',
      enabledHeading: '已发布到 DSH /model',
      enabledCount: '已启用 {count} 个',
      defaultBadge: '当前默认',
      inDshBadge: '已发布',
      setDefault: '设为默认',
      renameModel: '编辑显示名',
      renamePlaceholder: '在 DSH 中显示的名称',
      doneRename: '完成',
      removeModel: '移除',
      customAddTitle: '手动添加模型 ID',
      customIdPlaceholder: 'provider/model-id（如 opencode/deepseek-v4.1-flash-free）',
      customNamePlaceholder: '可选显示名称',
      addCustom: '添加',
      catalogHeading: 'OpenCode 模型目录',
      scan: '扫描 OpenCode 模型',
      rescan: '重新扫描',
      scanning: '扫描中…',
      scanMetaCached: '缓存 · 耗时 {duration}',
      scanMetaFresh: '本次扫描 · 耗时 {duration}',
      scanMetaStale: '来自之前扫描缓存',
      noModels: '暂无缓存的模型目录。点击右侧扫描按钮即可拉取本地 OpenCode 支持的全部模型，无需手动输入 ID。',
      noModelsScanned: 'OpenCode CLI 返回了 0 个模型，请检查 Host 上的 Provider 登录或配置。',
      filterPlaceholder: '搜索模型 ID 或 Provider…',
      providerAll: '全部',
      addVisible: '一键启用当前筛选 ({count})',
      noFilterMatch: '没有匹配“{query}”的已发现模型。',
      enableInDsh: '发布到 DSH /model',

      quotaSection: '用量计量与多轮纠偏',
      quotaSectionHint: '本地计量每轮 DSH 调用并支持多轮校准偏差（官方 CLI 无未登录查余量接口）。',
      quotaSyncBtn: '同步 CLI 统计',
      quotaSyncing: '同步中…',
      quotaSynced: '已同步本地 OpenCode CLI 统计（{steps} 步）。',
      quotaSyncFailed: '无法读取本地 OpenCode CLI 统计数据。',
      quotaModeMeterOnly: '纯计量模式',
      quotaModeTracked: '配额追踪中',
      quotaMetricEstimate: '纠偏后本周期估算',
      quotaMetricMetered: 'DSH 实时计量',
      quotaMetricCliStats: 'OpenCode CLI (近7天)',
      quotaDriftUnverified: '1.00× 原始值',
      quotaDriftAnchored: '已设基准 ({count} 次)',
      quotaDriftMulti: '{factor}× 修正 ({count} 轮)',
      quotaRemaining: '剩余约 {remaining}（已用 {pct}%）',
      quotaLimitLabel: '参考上限 {limit}',
      quotaReqsLabel: '{count} 次调用',
      quotaCliNotSynced: '尚未同步',
      quotaCliMeta: '{sessions} 会话 · {prompts} 提示 · {steps} 步',
      quotaHitAlert: '模型 {model} 在约 {value} 时触发了 Provider 额度上限错误。',
      quotaAdoptLimit: '设为参考上限',
      quotaCalibrateHeading: '参考限额与多轮数据纠偏',
      quotaCalibrateSummary: '设置参考配额、录入多轮实际消耗进行系数纠偏，或重置周期计数。',
      quotaUnitLabel: '计量维度',
      quotaUnitTokens: 'Token 用量 (输入 + 输出 + 推理)',
      quotaUnitRequests: '请求轮次 / 次数',
      quotaCycleLabel: '重置周期',
      quotaCycleDaily: '按天',
      quotaCycleWeekly: '按周',
      quotaCycleMonthly: '按月',
      quotaCycleTotal: '仅手动重置',
      quotaLimitInput: '参考上限（填 0 表示仅计量）',
      quotaSaveBudget: '保存限额设置',
      quotaCalModeLabel: '纠偏录入方式',
      quotaCalModeUsed: '当前实际已用',
      quotaCalModeRemaining: '当前剩余额度',
      quotaCalValueLabel: '实际观测数值',
      quotaCalNoteLabel: '轮次备注（可选）',
      quotaCalNotePlaceholder: '例如：第2轮后核对账单',
      quotaCalApply: '记录本次纠偏',
      quotaCalInvalid: '请输入有效的非负数值（选择“剩余额度”时须先设定大于 0 的上限）。',
      quotaCalApplied: '已记录第 {count} 轮纠偏，当前多轮修正系数：{factor}×。',
      quotaBudgetSaved: '用量周期与参考限额已更新。',
      quotaResetCycle: '重置本周期计数',
      quotaResetDone: '本周期本地计量已归零重置。',
      quotaHistoryHeading: '近期多轮纠偏记录',
      quotaRoundAnchor: '基准锚点 · 原始 {raw} -> 实测 {obs}',
      quotaRoundInterval: '+{dRaw} 计量 / +{dObs} 实测 ({factor}×)',
      quotaBreakdownHeading: '本周期分模型用量',

      runtimeHeading: 'CLI 与运行时设置',
      runtimeHint: '可执行文件路径、工作区目录、Agent 权限与超时。',
      executable: 'OpenCode 可执行文件',
      executableHint: 'DSH Host 上的绝对路径或 PATH 命令名。',
      workspace: '工作区目录',
      workspaceHint: '绝对路径；留空则使用 DSH Host 当前工作目录。',
      agent: 'OpenCode Agent',
      agentHint: '使用 OpenCode 自身工具与权限体系，不受 DSH 工具审批流限制。',
      standalone: '每次调用使用独立服务 (--standalone)',
      standaloneHint: '避免与后台服务版本或状态冲突。',
      thinking: '输出推理思考过程',
      thinkingHint: '当模型返回思考块时同步展示给 DSH。',
      timeout: '请求超时（毫秒）',
      timeoutHint: '1,000–3,600,000 毫秒，作用于对话与测试请求。',
      testSection: '连接测试',
      testModelLabel: '测试目标模型',
      testCaveat: '仅在手动点击时发送一条极简提示验证已保存模型（可能消耗 Provider 额度）。测试在临时空目录运行，但并非沙箱：OpenCode 配置的插件与工具仍处于生效状态。',
      test: '发送测试提示',
      testing: '测试中…',
      testSuccess: '模型 {model} 连接测试通过。',
      testFailure: '连接测试失败。',
      testNeedsSave: '请先保存当前未保存修改再执行测试。',
      testNeedsModel: '请先保存至少一个模型再测试。',
      response: '回复内容',
      usage: 'Token 用量',
      usageInput: '输入',
      usageOutput: '输出',
      usageReasoning: '推理',
      usageTotal: '总计',
      usageCacheRead: '缓存读取',
      usageCacheWrite: '缓存写入',
      cliAvailable: 'CLI 就绪',
      cliUnavailable: 'CLI 不可用',
      cliCustomPath: '自定义路径',
      cliSystemPath: 'Host PATH',
      workspaceCustom: '已配置工作区',
      refreshStatus: '刷新状态',
      refreshing: '检查中…',
      unsavedTitle: '有未保存的更改',
      unsavedHint: '保存后将立即刷新 DSH /model 模型列表。',
      save: '保存并发布',
      saving: '保存中…',
      discard: '放弃更改',
      saved: '已保存并向 DSH 发布 {count} 个 OpenCode 模型。',
      saveFailed: '保存失败，请检查 Host 返回信息或稍后重试。',
      quota: '额度限制由上游模型服务判定；OpenCode CLI 为开源桥接程序。',
    };

    function utf8ByteLength(text) {
      if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
      return unescape(encodeURIComponent(text)).length;
    }

    function isLikelyModelId(id) {
      const clean = String(id || '').trim();
      return Boolean(clean) && clean.includes('/') && utf8ByteLength(clean) <= MAX_MODEL_BYTES && MODEL_LINE_RE.test(clean);
    }

    function splitModelId(id) {
      const idx = id.indexOf('/');
      return idx > 0
        ? { provider: id.slice(0, idx), shortName: id.slice(idx + 1) }
        : { provider: 'other', shortName: id };
    }

    function normalizeModels(list) {
      const seen = new Set();
      const items = [];
      for (const item of Array.isArray(list) ? list : []) {
        if (!item || typeof item.id !== 'string') continue;
        const id = item.id.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
        const contextWindow = item.contextWindow;
        items.push({ id, name, ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}) });
      }
      return items;
    }

    function readValues(snapshot) {
      const value = snapshot && snapshot.value && typeof snapshot.value === 'object' ? snapshot.value : {};
      return {
        opencodeBin: typeof value.opencodeBin === 'string' ? value.opencodeBin : '',
        workspaceRoot: typeof value.workspaceRoot === 'string' ? value.workspaceRoot : '',
        agent: typeof value.agent === 'string' ? value.agent : 'plan',
        defaultModel: typeof value.defaultModel === 'string' ? value.defaultModel : '',
        models: normalizeModels(value.models),
        standalone: value.standalone !== false,
        showThinking: value.showThinking !== false,
        timeoutMs: Number.isFinite(value.timeoutMs) ? value.timeoutMs : 600000,
      };
    }

    function sameDraft(left, right) { return JSON.stringify(left) === JSON.stringify(right); }

    function absolutePath(value, platform) {
      if (!value.trim()) return true;
      return platform === 'win32'
        ? /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('\\\\')
        : value.startsWith('/');
    }

    function formatDurationMs(ms) {
      const n = Number(ms);
      if (!Number.isFinite(n) || n <= 0) return '';
      if (n < 1000) return `${Math.round(n)}ms`;
      const secs = n / 1000;
      if (secs < 60) return `${secs.toFixed(secs < 10 ? 1 : 0)}s`;
      const mins = Math.floor(secs / 60);
      const rem = Math.round(secs % 60);
      return rem ? `${mins}m ${rem}s` : `${mins}m`;
    }

    function formatCount(value) {
      const n = Number(value);
      if (!Number.isFinite(n)) return '0';
      return Math.round(n).toLocaleString();
    }

    function parseUsageMetrics(usage) {
      if (!usage || typeof usage !== 'object') return [];
      const pick = (...keys) => {
        for (const k of keys) {
          if (Number.isFinite(usage[k])) return usage[k];
        }
        return null;
      };
      return [
        ['usageInput', pick('inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens')],
        ['usageOutput', pick('outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens')],
        ['usageReasoning', pick('reasoningTokens', 'reasoning_tokens')],
        ['usageCacheRead', pick('cacheReadTokens', 'cache_read_tokens')],
        ['usageCacheWrite', pick('cacheWriteTokens', 'cache_write_tokens')],
        ['usageTotal', pick('totalTokens', 'total_tokens')],
      ].filter(([, v]) => v !== null);
    }

    function SwitchControl(props) {
      return h('div', { className: 'dsh-oc-switch-row' },
        h('div', { className: 'dsh-oc-switch-text' },
          h('span', { id: props.id, style: { fontSize: '13px', fontWeight: 500 } }, props.label),
          props.hint ? h('span', { className: 'dsh-oc-muted' }, props.hint) : null),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': String(Boolean(props.checked)),
          'aria-labelledby': props.id,
          className: 'dsh-oc-switch',
          disabled: props.disabled,
          onClick: () => props.onChange(!props.checked),
        }, h('span', { className: 'dsh-oc-switch-thumb' })));
    }

    function ChevronIcon() {
      return h('svg', { className: 'dsh-oc-chevron', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M4 6l4 4 4-4', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }));
    }

    function OpenCodeIcon(props) {
      return h('svg', { width: props?.size || 18, height: props?.size || 18, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M8.5 6.5 3.5 12l5 5.5M15.5 6.5l5 5.5-5 5.5', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M13.5 4.5 10.5 19.5', stroke: 'var(--dsw-alias-state-business-primary)', strokeWidth: 1.8, strokeLinecap: 'round' }));
    }

    function OpenCodePanel(props) {
      const form = props.form;
      const subscribe = React.useCallback(listener => form.subscribe(listener), [form]);
      const getSnapshot = React.useCallback(() => form.getSnapshot(), [form]);
      const snapshot = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
      const accepted = React.useMemo(() => readValues(snapshot), [snapshot]);

      const [draft, setDraft] = React.useState(null);
      const [baseRevision, setBaseRevision] = React.useState(undefined);
      const [busy, setBusy] = React.useState('');
      const [notice, setNotice] = React.useState(null);
      const [status, setStatus] = React.useState(null);
      const [catalog, setCatalog] = React.useState([]);
      const [catalogScanned, setCatalogScanned] = React.useState(false);
      const [catalogMeta, setCatalogMeta] = React.useState(null);
      const [searchQuery, setSearchQuery] = React.useState('');
      const [providerFilter, setProviderFilter] = React.useState('all');
      const [customId, setCustomId] = React.useState('');
      const [customName, setCustomName] = React.useState('');
      const [editingId, setEditingId] = React.useState('');
      const [editingName, setEditingName] = React.useState('');
      const [testModel, setTestModel] = React.useState('');
      const [testResult, setTestResult] = React.useState(null);

      // Quota metering & multi-round calibration state
      const [usageSummary, setUsageSummary] = React.useState(null);
      const [budgetUnit, setBudgetUnit] = React.useState('tokens');
      const [budgetCycle, setBudgetCycle] = React.useState('daily');
      const [budgetLimit, setBudgetLimit] = React.useState('0');
      const [calMode, setCalMode] = React.useState('used');
      const [calValue, setCalValue] = React.useState('');
      const [calNote, setCalNote] = React.useState('');

      const alive = React.useRef(true);
      const activeControllers = React.useRef(new Set());
      const renameInputRef = React.useRef(null);
      const renameTriggerRefs = React.useRef(new Map());
      const t = props.t;
      const values = draft ?? accepted;
      const dirty = draft !== null && !sameDraft(draft, accepted);

      React.useEffect(() => {
        alive.current = true;
        return () => {
          alive.current = false;
          for (const controller of activeControllers.current) {
            try { controller.abort(Object.assign(new Error('Component unmounted'), { code: 'ABORTED' })); } catch {}
          }
          activeControllers.current.clear();
        };
      }, []);

      React.useEffect(() => {
        if (editingId && renameInputRef.current) renameInputRef.current.focus();
      }, [editingId]);

      React.useEffect(() => {
        const savedIds = accepted.models.map(item => item.id);
        setTestModel(current => {
          if (current && savedIds.includes(current)) return current;
          return accepted.defaultModel || savedIds[0] || '';
        });
      }, [accepted]);

      const applyUsageSummary = summary => {
        if (!summary || !summary.budget) return;
        setUsageSummary(summary);
        setBudgetUnit(summary.budget.unit || 'tokens');
        setBudgetCycle(summary.budget.cycle || 'daily');
        setBudgetLimit(String(summary.budget.limit ?? 0));
        if (!(summary.budget.limit > 0) && calMode === 'remaining') setCalMode('used');
      };

      const showNotice = (message, kind = 'info') => setNotice({ message, kind });

      const localizedError = (error, fallback = 'errorUnknown') => {
        const messages = {
          CLI_FAILED: 'errorCli',
          TRANSPORT: 'errorCli',
          HTTP_401: 'errorAuth',
          HTTP_403: 'errorAuth',
          TIMEOUT: 'errorTimeout',
          AUTH: 'errorAuth',
          MISSING_CREDENTIAL: 'errorAuth',
          QUOTA: 'errorQuota',
          RATE_LIMIT: 'errorRateLimit',
          EMPTY_RESPONSE: 'errorEmpty',
          MODEL_NOT_CONFIGURED: 'testNeedsModel',
        };
        return t(messages[error?.code] || fallback);
      };

      const request = async (path, options = {}, timeoutMs = 100000) => {
        const controller = new AbortController();
        activeControllers.current.add(controller);
        const timer = setTimeout(() => {
          controller.abort(Object.assign(new Error('Request timed out'), { code: 'TIMEOUT' }));
        }, timeoutMs);
        try {
          const response = await fetch(`${API}/${path}`, {
            ...options,
            credentials: 'same-origin',
            cache: 'no-store',
            signal: controller.signal,
            headers: {
              Accept: 'application/json',
              ...(options.body ? { 'Content-Type': 'application/json' } : {}),
              ...(options.headers || {}),
            },
          });
          const result = await response.json().catch(() => null);
          if (!response.ok || !result || result.ok === false) {
            const error = new Error(result && typeof result.message === 'string' ? result.message : `Request failed (${response.status})`);
            error.code = result && result.code ? result.code : `HTTP_${response.status}`;
            throw error;
          }
          return result;
        } catch (error) {
          if (error && error.name === 'AbortError' && !error.code) error.code = 'TIMEOUT';
          throw error;
        } finally {
          clearTimeout(timer);
          activeControllers.current.delete(controller);
        }
      };

      const refreshStatus = async ({ announce = false } = {}) => {
        if (announce) setBusy('status');
        try {
          const result = await request('status', { method: 'GET' }, 20000);
          if (!alive.current) return;
          setStatus(result);
          if (announce) {
            showNotice(
              result.cliAvailable
                ? t('statusRefreshed', { version: result.cliVersion || 'opencode' })
                : t('errorCli'),
              result.cliAvailable ? 'success' : 'error',
            );
          } else if (!result.cliAvailable) {
            showNotice(t('errorCli'), 'error');
          }
        } catch (error) {
          if (alive.current && announce) showNotice(localizedError(error), 'error');
        } finally {
          if (alive.current && announce) setBusy('');
        }
      };

      const loadCachedCatalog = async () => {
        try {
          const result = await request('models?cached=1', { method: 'GET' }, 10000);
          if (!alive.current) return;
          const items = normalizeModels(result.models);
          if (items.length > 0) {
            setCatalog(items);
            setCatalogScanned(true);
            setCatalogMeta({
              cached: true,
              stale: Boolean(result.stale),
              durationMs: result.durationMs || 0,
              scannedAt: result.scannedAt || 0,
            });
          }
        } catch {
          // Silent best-effort cache check on mount.
        }
      };

      const loadUsage = async ({ sync = false, announce = false } = {}) => {
        if (sync) setBusy('usage');
        try {
          const result = await request(sync ? 'usage?sync=1&days=7' : 'usage', { method: 'GET' }, sync ? 30000 : 10000);
          if (!alive.current) return;
          if (result.summary) applyUsageSummary(result.summary);
          if (sync && announce) {
            showNotice(t('quotaSynced', { steps: result.summary?.cliStats?.steps ?? 0 }), 'success');
          }
        } catch (error) {
          if (alive.current && announce) showNotice(localizedError(error, 'quotaSyncFailed'), 'error');
        } finally {
          if (alive.current && sync) setBusy('');
        }
      };

      React.useEffect(() => {
        void refreshStatus({ announce: false });
        void loadCachedCatalog();
        void loadUsage({ sync: false, announce: false });
      }, []);

      const updateDraft = updater => {
        if (busy) return;
        if (draft === null) setBaseRevision(snapshot.revision);
        setDraft(current => {
          const base = current ?? accepted;
          return typeof updater === 'function' ? updater(base) : base;
        });
        setNotice(null);
      };

      const edit = (key, value) => updateDraft(base => ({ ...base, [key]: value }));

      const discard = () => {
        setDraft(null);
        setBaseRevision(undefined);
        setEditingId('');
        setNotice(null);
      };

      const enableModel = (id, label, makeDefault = false) => {
        const cleanId = String(id || '').trim();
        if (!cleanId) return;
        updateDraft(base => {
          const exists = base.models.some(item => item.id === cleanId);
          const nextModels = exists
            ? base.models
            : [...base.models, ...normalizeModels([{ ...catalog.find(item => item.id === cleanId), id: cleanId, name: (label || '').trim() || cleanId }])];
          return {
            ...base,
            models: nextModels,
            defaultModel: makeDefault || !base.defaultModel ? cleanId : base.defaultModel,
          };
        });
      };

      const toggleCatalogModel = item => {
        const enabled = values.models.some(m => m.id === item.id);
        if (enabled && values.models.length <= 1) {
          showNotice(t('keepOneModel'), 'warn');
          return;
        }
        if (enabled && editingId === item.id) {
          setEditingId('');
          setEditingName('');
        }
        updateDraft(base => {
          const exists = base.models.some(m => m.id === item.id);
          if (!exists) {
            return {
              ...base,
              models: [...base.models, ...normalizeModels([item])],
              defaultModel: base.defaultModel || item.id,
            };
          }
          const nextModels = base.models.filter(m => m.id !== item.id);
          const nextDefault = base.defaultModel === item.id ? (nextModels[0]?.id || '') : base.defaultModel;
          return { ...base, models: nextModels, defaultModel: nextDefault };
        });
      };

      const removeModel = id => {
        if (values.models.length <= 1) {
          showNotice(t('keepOneModel'), 'warn');
          return;
        }
        updateDraft(base => {
          const nextModels = base.models.filter(m => m.id !== id);
          const nextDefault = base.defaultModel === id ? (nextModels[0]?.id || '') : base.defaultModel;
          return { ...base, models: nextModels, defaultModel: nextDefault };
        });
        if (editingId === id) {
          setEditingId('');
          setEditingName('');
        }
      };

      const restoreRenameFocus = id => {
        setTimeout(() => {
          const btn = renameTriggerRefs.current.get(id);
          if (btn && typeof btn.focus === 'function') btn.focus();
        }, 0);
      };

      const commitRename = id => {
        const trimmed = editingName.trim();
        updateDraft(base => ({
          ...base,
          models: base.models.map(m => (m.id === id ? { ...m, name: trimmed || m.id } : m)),
        }));
        setEditingId('');
        setEditingName('');
        restoreRenameFocus(id);
      };

      const cancelRename = id => {
        setEditingId('');
        setEditingName('');
        restoreRenameFocus(id);
      };

      const addManualModel = () => {
        const cleanId = customId.trim();
        if (!isLikelyModelId(cleanId)) {
          showNotice(t('modelInvalid'), 'error');
          return;
        }
        enableModel(cleanId, customName.trim() || cleanId, !values.defaultModel);
        setCustomId('');
        setCustomName('');
      };

      const addAllVisible = visibleItems => {
        if (!visibleItems.length) return;
        updateDraft(base => {
          const seen = new Set(base.models.map(m => m.id));
          const appended = visibleItems
            .filter(item => !seen.has(item.id));
          if (!appended.length) return base;
          return {
            ...base,
            models: [...base.models, ...normalizeModels(appended)],
            defaultModel: base.defaultModel || appended[0].id,
          };
        });
      };

      const scan = async ({ forceRefresh = true } = {}) => {
        setBusy('models');
        setNotice(null);
        try {
          const endpoint = forceRefresh ? 'models?refresh=1' : 'models';
          const result = await request(endpoint, { method: 'GET' }, 135000);
          if (!alive.current) return;
          const items = normalizeModels(result.models);
          setCatalog(items);
          setCatalogScanned(true);
          setCatalogMeta({
            cached: Boolean(result.cached),
            stale: Boolean(result.stale),
            durationMs: result.durationMs || 0,
            scannedAt: result.scannedAt || Date.now(),
          });
          setProviderFilter('all');
          showNotice(t('scanSuccess', { count: result.count ?? items.length }), items.length > 0 ? 'success' : 'warn');
        } catch (error) {
          if (alive.current) showNotice(localizedError(error, 'scanFailed'), 'error');
        } finally { if (alive.current) setBusy(''); }
      };

      const save = async () => {
        if (!dirty || !snapshot.writable || snapshot.revision === undefined) return;
        if (!absolutePath(values.workspaceRoot, status?.platform)) {
          showNotice(t('absoluteWorkspaceRequired'), 'error');
          return;
        }
        const defaultId = values.defaultModel.trim();
        if (!defaultId) {
          showNotice(t('modelRequired'), 'error');
          return;
        }
        const pendingModels = editingId
          ? values.models.map(item => (item.id === editingId ? { ...item, name: editingName.trim() || item.id } : item))
          : values.models;
        const cleanModels = normalizeModels(pendingModels.map(item => {
          const discovered = catalog.find(model => model.id === item.id);
          return { ...discovered, ...item };
        }));
        if (!cleanModels.some(item => item.id === defaultId)) {
          cleanModels.unshift({ id: defaultId, name: defaultId });
        }
        const next = {
          opencodeBin: values.opencodeBin.trim() || 'opencode',
          workspaceRoot: values.workspaceRoot.trim(),
          agent: values.agent.trim() || 'plan',
          defaultModel: defaultId,
          models: cleanModels,
          standalone: values.standalone,
          showThinking: values.showThinking,
          timeoutMs: Number(values.timeoutMs),
        };
        if (!Number.isInteger(next.timeoutMs) || next.timeoutMs < 1000 || next.timeoutMs > 3600000) {
          showNotice(t('timeoutInvalid'), 'error');
          return;
        }
        const ops = Object.entries(next)
          .filter(([key, value]) => JSON.stringify(accepted[key]) !== JSON.stringify(value))
          .map(([key, value]) => ({ op: 'set', path: [key], value }));
        if (!ops.length) { discard(); return; }
        const envChanged = ops.some(op => op.path[0] === 'opencodeBin' || op.path[0] === 'workspaceRoot');
        setBusy('save');
        try {
          const saved = await form.mutate(ops, baseRevision ?? snapshot.revision);
          if (!alive.current) return;
          if (!saved) {
            setBaseRevision(undefined);
            showNotice(t('saveFailed'), 'error');
            return;
          }
          setDraft(null);
          setBaseRevision(undefined);
          setEditingId('');
          setEditingName('');
          setStatus(current => current ? { ...current, defaultModel: next.defaultModel, models: next.models } : current);
          showNotice(t('saved', { count: next.models.length }), 'success');
          if (envChanged) {
            setCatalog([]);
            setCatalogScanned(false);
            setCatalogMeta(null);
            void refreshStatus({ announce: false });
          }
        } catch (error) {
          if (alive.current) {
            setBaseRevision(undefined);
            showNotice(t('saveFailed'), 'error');
          }
        } finally { if (alive.current) setBusy(''); }
      };

      const saveUsageBudget = async overrideLimit => {
        const parsedLimit = Number(overrideLimit !== undefined ? overrideLimit : budgetLimit);
        if (!Number.isFinite(parsedLimit) || parsedLimit < 0) {
          showNotice(t('quotaCalInvalid'), 'error');
          return;
        }
        setBusy('usage');
        try {
          const result = await request('usage', {
            method: 'POST',
            body: JSON.stringify({
              action: 'configure',
              unit: budgetUnit,
              cycle: budgetCycle,
              limit: Math.round(parsedLimit),
            }),
          }, 15000);
          if (!alive.current) return;
          applyUsageSummary(result.summary);
          showNotice(t('quotaBudgetSaved'), 'success');
        } catch (error) {
          if (alive.current) showNotice(localizedError(error), 'error');
        } finally { if (alive.current) setBusy(''); }
      };

      const applyCalibration = async () => {
        const parsed = Number(calValue);
        if (calValue.trim() === '' || !Number.isFinite(parsed) || parsed < 0) {
          showNotice(t('quotaCalInvalid'), 'error');
          return;
        }
        const effectiveLimit = Number(budgetLimit);
        if (calMode === 'remaining' && !(effectiveLimit > 0)) {
          showNotice(t('quotaCalInvalid'), 'error');
          return;
        }
        setBusy('usage');
        try {
          const payload = {
            action: 'calibrate',
            unit: budgetUnit,
            cycle: budgetCycle,
            ...(Number.isFinite(effectiveLimit) && effectiveLimit >= 0 ? { limit: Math.round(effectiveLimit) } : {}),
            ...(calMode === 'remaining'
              ? { observedRemaining: Math.round(parsed) }
              : { observedUsed: Math.round(parsed) }),
            ...(calNote.trim() ? { note: calNote.trim() } : {}),
          };
          const result = await request('usage', { method: 'POST', body: JSON.stringify(payload) }, 15000);
          if (!alive.current) return;
          applyUsageSummary(result.summary);
          setCalValue('');
          setCalNote('');
          const est = result.summary?.estimate;
          showNotice(t('quotaCalApplied', {
            count: est?.calibrationCount ?? 1,
            factor: Number(est?.driftFactor ?? 1).toFixed(2),
          }), 'success');
        } catch (error) {
          if (alive.current) showNotice(localizedError(error), 'error');
        } finally { if (alive.current) setBusy(''); }
      };

      const resetUsageCycle = async () => {
        setBusy('usage');
        try {
          const result = await request('usage', { method: 'POST', body: JSON.stringify({ action: 'reset', resetDrift: false }) }, 15000);
          if (!alive.current) return;
          applyUsageSummary(result.summary);
          showNotice(t('quotaResetDone'), 'success');
        } catch (error) {
          if (alive.current) showNotice(localizedError(error), 'error');
        } finally { if (alive.current) setBusy(''); }
      };

      const runTest = async () => {
        const target = testModel || accepted.defaultModel;
        if (dirty) {
          showNotice(t('testNeedsSave'), 'warn');
          return;
        }
        if (!target) {
          showNotice(t('testNeedsModel'), 'error');
          return;
        }
        setBusy('test');
        setNotice(null);
        setTestResult(null);
        const testFetchTimeout = Math.min(Math.max(Number(accepted.timeoutMs) || 600000, 30000) + 15000, 3620000);
        try {
          const result = await request('test', { method: 'POST', body: JSON.stringify({ model: target }) }, testFetchTimeout);
          if (!alive.current) return;
          setTestResult(result);
          showNotice(t('testSuccess', { model: result.model || target }), 'success');
          void loadUsage({ sync: false, announce: false });
        } catch (error) {
          if (alive.current) {
            showNotice(localizedError(error, 'testFailure'), 'error');
            void loadUsage({ sync: false, announce: false });
          }
        } finally { if (alive.current) setBusy(''); }
      };

      if (snapshot.status === 'loading') return h('div', { className: 'dsh-oc-panel', role: 'status' }, t('statusLoading'));
      if (snapshot.status === 'unavailable') return h('div', { className: 'dsh-oc-panel', role: 'status' }, t('statusUnavailable'));

      const locked = !snapshot.writable || busy !== '';
      const enabledSet = new Set(values.models.map(item => item.id));

      const defaultChoices = [];
      const seenChoice = new Set();
      for (const item of values.models) {
        if (!seenChoice.has(item.id)) {
          seenChoice.add(item.id);
          defaultChoices.push({ id: item.id, label: item.name && item.name !== item.id ? `${item.name} (${item.id})` : item.id });
        }
      }
      for (const item of catalog) {
        if (!seenChoice.has(item.id)) {
          seenChoice.add(item.id);
          defaultChoices.push({ id: item.id, label: `${item.id} · catalog` });
        }
      }
      if (values.defaultModel && !seenChoice.has(values.defaultModel)) {
        defaultChoices.unshift({ id: values.defaultModel, label: values.defaultModel });
      }

      const providerCounts = new Map();
      for (const item of catalog) {
        const { provider } = splitModelId(item.id);
        providerCounts.set(provider, (providerCounts.get(provider) || 0) + 1);
      }
      const queryLower = searchQuery.trim().toLowerCase();
      const filteredCatalog = catalog.filter(item => {
        const { provider } = splitModelId(item.id);
        if (providerFilter !== 'all' && provider !== providerFilter) return false;
        if (!queryLower) return true;
        return item.id.toLowerCase().includes(queryLower) || (item.name || '').toLowerCase().includes(queryLower);
      });
      const unaddedFiltered = filteredCatalog.filter(item => !enabledSet.has(item.id));

      const statusTone = status ? (status.cliAvailable ? 'is-ok' : 'is-error') : '';
      const statusText = status
        ? (status.cliAvailable ? `${t('cliAvailable')} · ${status.cliVersion || 'opencode'}` : t('cliUnavailable'))
        : t('statusLoading');

      const runtimeSummary = [
        values.agent.trim() || 'plan',
        values.standalone ? '--standalone' : 'service',
        formatDurationMs(values.timeoutMs) || `${values.timeoutMs}ms`,
      ].join(' · ');

      const scanMetaText = catalogMeta
        ? (catalogMeta.stale
          ? t('scanMetaStale')
          : t(catalogMeta.cached ? 'scanMetaCached' : 'scanMetaFresh', {
              duration: formatDurationMs(catalogMeta.durationMs) || '—',
            }))
        : '';

      const usageMetrics = parseUsageMetrics(testResult?.usage);
      const est = usageSummary?.estimate;
      const cycleStats = usageSummary?.cycle;
      const cliStats = usageSummary?.cliStats;
      const cal = usageSummary?.calibration;
      const pct = est?.utilization != null ? Math.round(est.utilization * 100) : null;
      const progressTone = pct == null ? '' : (pct >= 95 ? 'is-danger' : (pct >= 75 ? 'is-warn' : ''));
      const driftBadge = !est
        ? t('quotaDriftUnverified')
        : (est.intervalCount > 0
          ? t('quotaDriftMulti', { factor: Number(est.driftFactor).toFixed(2), count: est.intervalCount })
          : (est.calibrated ? t('quotaDriftAnchored', { count: est.calibrationCount }) : t('quotaDriftUnverified')));

      return h('div', { className: 'dsh-oc-panel' },
        h('header', { className: 'dsh-oc-header' },
          h('div', { className: 'dsh-oc-title-wrap' },
            h('span', { className: 'dsh-oc-mark' }, h(OpenCodeIcon, { size: 18 })),
            h('div', { className: 'dsh-oc-title-text' },
              h('h2', { className: 'dsh-oc-h2' }, t('title')),
              h('p', { className: 'dsh-oc-muted' }, t('intro')))),
          h('div', { className: 'dsh-oc-header-actions' },
            h('span', { className: `dsh-oc-status-pill ${statusTone}` },
              h('span', { className: 'dsh-oc-dot', 'aria-hidden': true }),
              statusText),
            h('button', {
              type: 'button',
              className: 'dsh-oc-btn is-sm',
              disabled: busy !== '',
              onClick: () => void refreshStatus({ announce: true }),
            }, busy === 'status' ? t('refreshing') : t('refreshStatus')))),

        notice ? h('div', {
          role: notice.kind === 'error' ? 'alert' : 'status',
          className: `dsh-oc-banner ${notice.kind === 'success' ? 'is-success' : notice.kind === 'error' ? 'is-error' : notice.kind === 'warn' ? 'is-warn' : ''}`,
        },
          h('span', null, notice.message),
          h('button', {
            type: 'button',
            className: 'dsh-oc-btn is-ghost is-sm',
            onClick: () => setNotice(null),
            'aria-label': t('dismiss'),
          }, '×')) : null,

        // Section 1: Models & Switcher
        h('section', { className: 'dsh-oc-block', 'aria-labelledby': 'oc-models-heading' },
          h('div', { className: 'dsh-oc-block-head' },
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
              h('h3', { id: 'oc-models-heading', className: 'dsh-oc-h3' }, t('modelSection')),
              h('p', { className: 'dsh-oc-muted' }, t('modelSectionHint'))),
            h('span', { className: 'dsh-oc-tag' }, t('enabledCount', { count: values.models.length }))),

          h('div', { className: 'dsh-oc-surface' },
            h('div', { className: 'dsh-oc-default-bar' },
              h('div', { className: 'dsh-oc-default-meta' },
                h('label', { htmlFor: 'oc-default-select', style: { fontSize: '13px', fontWeight: 600 } }, t('defaultModel')),
                h('span', { className: 'dsh-oc-muted' }, t('defaultModelHint'))),
              h('div', { className: 'dsh-oc-default-controls' },
                h('select', {
                  id: 'oc-default-select',
                  className: 'dsh-oc-select',
                  disabled: locked,
                  value: values.defaultModel,
                  onChange: event => {
                    const nextId = event.target.value;
                    if (nextId) enableModel(nextId, nextId, true);
                  },
                },
                  !values.defaultModel ? h('option', { value: '' }, t('selectDefault')) : null,
                  defaultChoices.map(choice => h('option', { key: choice.id, value: choice.id }, choice.label))))),

            h('div', { className: 'dsh-oc-list', role: 'list', 'aria-label': t('enabledHeading') },
              values.models.map(item => {
                const { provider, shortName } = splitModelId(item.id);
                const isDefault = item.id === values.defaultModel;
                const isEditing = editingId === item.id;
                const displayTitle = item.name && item.name !== item.id ? item.name : shortName;
                return h('div', { key: item.id, role: 'listitem', className: 'dsh-oc-model-row' },
                  h('div', { className: 'dsh-oc-model-main' },
                    h('div', { className: 'dsh-oc-model-info' },
                      isEditing
                        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                            h('input', {
                              ref: renameInputRef,
                              type: 'text',
                              className: 'dsh-oc-input',
                              style: { maxWidth: '280px', minHeight: '28px', padding: '4px 8px', fontSize: '12.5px' },
                              value: editingName,
                              placeholder: t('renamePlaceholder'),
                              'aria-label': `${t('renamePlaceholder')}: ${item.id}`,
                              disabled: locked,
                              onChange: event => setEditingName(event.target.value),
                              onKeyDown: event => {
                                if (event.key === 'Enter') { event.preventDefault(); commitRename(item.id); }
                                if (event.key === 'Escape') { event.preventDefault(); cancelRename(item.id); }
                              },
                            }),
                            h('button', { type: 'button', className: 'dsh-oc-btn is-sm', disabled: locked, onClick: () => commitRename(item.id) }, t('doneRename')))
                        : h('div', { className: 'dsh-oc-model-title-line' },
                            h('span', { className: 'dsh-oc-model-name' }, displayTitle),
                            h('span', { className: 'dsh-oc-tag' }, provider),
                            isDefault ? h('span', { className: 'dsh-oc-tag is-accent' }, t('defaultBadge')) : null),
                      h('span', { className: 'dsh-oc-model-id' }, item.id))),
                  h('div', { className: 'dsh-oc-row-actions' },
                    !isDefault ? h('button', {
                      type: 'button',
                      className: 'dsh-oc-btn is-sm',
                      disabled: locked,
                      onClick: () => edit('defaultModel', item.id),
                    }, t('setDefault')) : null,
                    !isEditing ? h('button', {
                      ref: el => {
                        if (el) renameTriggerRefs.current.set(item.id, el);
                        else renameTriggerRefs.current.delete(item.id);
                      },
                      type: 'button',
                      className: 'dsh-oc-btn is-ghost is-sm',
                      disabled: locked,
                      title: t('renameModel'),
                      'aria-label': `${t('renameModel')}: ${item.id}`,
                      onClick: () => { setEditingId(item.id); setEditingName(item.name || item.id); },
                    }, '✎') : null,
                    h('button', {
                      type: 'button',
                      className: 'dsh-oc-btn is-ghost is-danger-ghost is-sm',
                      disabled: locked || values.models.length <= 1,
                      title: values.models.length <= 1 ? t('keepOneModel') : t('removeModel'),
                      'aria-label': `${t('removeModel')}: ${item.id}`,
                      onClick: () => removeModel(item.id),
                    }, '×')));
              })),

            h('div', { className: 'dsh-oc-custom-add' },
              h('input', {
                type: 'text',
                className: 'dsh-oc-input',
                style: { flex: '2 1 220px', minHeight: '30px', fontSize: '12.5px' },
                value: customId,
                placeholder: t('customIdPlaceholder'),
                'aria-label': t('customAddTitle'),
                spellCheck: false,
                disabled: locked,
                onChange: event => setCustomId(event.target.value),
                onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); addManualModel(); } },
              }),
              h('input', {
                type: 'text',
                className: 'dsh-oc-input',
                style: { flex: '1 1 130px', minHeight: '30px', fontSize: '12.5px' },
                value: customName,
                placeholder: t('customNamePlaceholder'),
                'aria-label': t('customNamePlaceholder'),
                disabled: locked,
                onChange: event => setCustomName(event.target.value),
                onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); addManualModel(); } },
              }),
              h('button', {
                type: 'button',
                className: 'dsh-oc-btn is-sm',
                disabled: locked || !customId.trim(),
                onClick: addManualModel,
              }, t('addCustom')))),

          h('div', { className: 'dsh-oc-surface' },
            h('div', { className: 'dsh-oc-catalog-toolbar' },
              h('div', { className: 'dsh-oc-block-head' },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                  h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t('catalogHeading')),
                  catalog.length > 0 ? h('span', { className: 'dsh-oc-tag' }, String(catalog.length)) : null,
                  scanMetaText ? h('span', { className: 'dsh-oc-muted' }, scanMetaText) : null),
                h('div', { className: 'dsh-oc-row-actions' },
                  unaddedFiltered.length > 0 ? h('button', {
                    type: 'button',
                    className: 'dsh-oc-btn is-sm',
                    disabled: locked,
                    onClick: () => addAllVisible(unaddedFiltered),
                  }, t('addVisible', { count: unaddedFiltered.length })) : null,
                  h('button', {
                    type: 'button',
                    className: catalog.length === 0 ? 'dsh-oc-btn is-primary is-sm' : 'dsh-oc-btn is-sm',
                    disabled: busy !== '',
                    'aria-busy': busy === 'models',
                    onClick: () => void scan({ forceRefresh: true }),
                  }, busy === 'models' ? t('scanning') : (catalog.length > 0 ? t('rescan') : t('scan'))))),
              catalog.length > 0 ? h('div', { className: 'dsh-oc-filter-row' },
                h('input', {
                  type: 'search',
                  className: 'dsh-oc-input',
                  style: { flex: '1 1 200px', maxWidth: '280px', minHeight: '30px', fontSize: '12.5px' },
                  value: searchQuery,
                  placeholder: t('filterPlaceholder'),
                  'aria-label': t('filterPlaceholder'),
                  onChange: event => setSearchQuery(event.target.value),
                }),
                h('div', { className: 'dsh-oc-chips', role: 'group', 'aria-label': t('providerFilterLabel') },
                  h('button', {
                    type: 'button',
                    className: `dsh-oc-chip-btn ${providerFilter === 'all' ? 'is-active' : ''}`,
                    onClick: () => setProviderFilter('all'),
                  }, `${t('providerAll')} (${catalog.length})`),
                  [...providerCounts.entries()].map(([provider, count]) => h('button', {
                    key: provider,
                    type: 'button',
                    className: `dsh-oc-chip-btn ${providerFilter === provider ? 'is-active' : ''}`,
                    onClick: () => setProviderFilter(provider),
                  }, `${provider} (${count})`)))) : null),

            busy === 'models' ? h('div', { className: 'dsh-oc-scanning-bar', role: 'status' },
              h('span', { className: 'dsh-oc-spinner', 'aria-hidden': true }),
              h('span', null, t('scanningHint'))) : null,

            catalog.length === 0
              ? h('div', { className: 'dsh-oc-empty' },
                  h('p', { className: 'dsh-oc-muted' }, catalogScanned ? t('noModelsScanned') : t('noModels')))
              : filteredCatalog.length === 0
                ? h('div', { className: 'dsh-oc-empty' },
                    h('p', { className: 'dsh-oc-muted' }, t('noFilterMatch', { query: searchQuery })))
                : h('div', { className: 'dsh-oc-catalog-scroll' },
                    filteredCatalog.map(item => {
                      const { provider, shortName } = splitModelId(item.id);
                      const isAdded = enabledSet.has(item.id);
                      const isDefault = values.defaultModel === item.id;
                      return h('div', { key: item.id, className: 'dsh-oc-model-row' },
                        h('label', { className: 'dsh-oc-model-main', style: { cursor: locked ? 'not-allowed' : 'pointer' } },
                          h('input', {
                            type: 'checkbox',
                            className: 'dsh-oc-check',
                            checked: isAdded,
                            disabled: locked,
                            'aria-label': `${t('enableInDsh')}: ${item.id}`,
                            onChange: () => toggleCatalogModel(item),
                          }),
                          h('div', { className: 'dsh-oc-model-info' },
                            h('div', { className: 'dsh-oc-model-title-line' },
                              h('span', { className: 'dsh-oc-model-name' }, shortName),
                              h('span', { className: 'dsh-oc-tag' }, provider),
                              isDefault
                                ? h('span', { className: 'dsh-oc-tag is-accent' }, t('defaultBadge'))
                                : (isAdded ? h('span', { className: 'dsh-oc-tag is-success' }, t('inDshBadge')) : null)),
                            h('span', { className: 'dsh-oc-model-id' }, item.id))),
                        h('div', { className: 'dsh-oc-row-actions' },
                          !isDefault ? h('button', {
                            type: 'button',
                            className: 'dsh-oc-btn is-sm',
                            disabled: locked,
                            onClick: () => enableModel(item.id, item.name || item.id, true),
                          }, t('setDefault')) : null));
                    })))),

        // Section 2: Usage metering & multi-round calibration
        h('section', { className: 'dsh-oc-block', 'aria-labelledby': 'oc-quota-heading' },
          h('div', { className: 'dsh-oc-block-head' },
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
              h('h3', { id: 'oc-quota-heading', className: 'dsh-oc-h3' }, t('quotaSection')),
              h('p', { className: 'dsh-oc-muted' }, t('quotaSectionHint'))),
            h('div', { className: 'dsh-oc-row-actions' },
              h('span', { className: 'dsh-oc-tag' }, est && est.limit > 0 ? t('quotaModeTracked') : t('quotaModeMeterOnly')),
              h('button', {
                type: 'button',
                className: 'dsh-oc-btn is-sm',
                disabled: busy !== '',
                onClick: () => void loadUsage({ sync: true, announce: true }),
              }, busy === 'usage' ? t('quotaSyncing') : t('quotaSyncBtn')))),

          h('div', { className: 'dsh-oc-surface' },
            h('div', { className: 'dsh-oc-surface-pad' },
              cal?.lastQuotaHit ? h('div', { className: 'dsh-oc-banner is-warn', style: { padding: '8px 11px', fontSize: '12px' } },
                h('span', null, t('quotaHitAlert', {
                  model: cal.lastQuotaHit.model || 'provider',
                  value: formatCount(cal.lastQuotaHit.estimatedAtHit),
                })),
                cal.lastQuotaHit.estimatedAtHit > 0 ? h('button', {
                  type: 'button',
                  className: 'dsh-oc-btn is-sm',
                  disabled: busy !== '',
                  onClick: () => void saveUsageBudget(cal.lastQuotaHit.estimatedAtHit),
                }, t('quotaAdoptLimit')) : null) : null,

              h('div', { className: 'dsh-oc-metrics-grid' },
                h('div', { className: 'dsh-oc-metric-card' },
                  h('div', { className: 'dsh-oc-metric-label' },
                    h('span', null, t('quotaMetricEstimate')),
                    h('span', { className: `dsh-oc-tag ${est?.calibrated ? 'is-accent' : ''}` }, driftBadge)),
                  h('div', { className: 'dsh-oc-metric-val' },
                    formatCount(est?.estimatedUsed ?? 0)),
                  est?.limit > 0
                    ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                        h('div', { className: 'dsh-oc-progress-track' },
                          h('div', {
                            className: `dsh-oc-progress-fill ${progressTone}`,
                            style: { width: `${Math.min(100, pct ?? 0)}%` },
                          })),
                        h('span', { className: 'dsh-oc-muted' },
                          `${t('quotaLimitLabel', { limit: formatCount(est.limit) })} · ${t('quotaRemaining', { remaining: formatCount(est.remaining ?? 0), pct: pct ?? 0 })}`))
                    : h('span', { className: 'dsh-oc-muted' }, cycleStats?.key || '')),

                h('div', { className: 'dsh-oc-metric-card' },
                  h('div', { className: 'dsh-oc-metric-label' },
                    h('span', null, t('quotaMetricMetered')),
                    h('span', { className: 'dsh-oc-tag' }, t('quotaReqsLabel', { count: formatCount(cycleStats?.requests ?? 0) }))),
                  h('div', { className: 'dsh-oc-metric-val' },
                    formatCount(cycleStats?.tokens?.total ?? 0)),
                  h('span', { className: 'dsh-oc-muted' },
                    `${t('usageInput')}: ${formatCount(cycleStats?.tokens?.input ?? 0)} · ${t('usageOutput')}: ${formatCount(cycleStats?.tokens?.output ?? 0)} · ${t('usageReasoning')}: ${formatCount(cycleStats?.tokens?.reasoning ?? 0)}`)),

                h('div', { className: 'dsh-oc-metric-card' },
                  h('div', { className: 'dsh-oc-metric-label' },
                    h('span', null, t('quotaMetricCliStats')),
                    cliStats ? h('span', { className: 'dsh-oc-tag is-success' }, `$${Number(cliStats.cost ?? 0).toFixed(2)}`) : null),
                  h('div', { className: 'dsh-oc-metric-val' },
                    cliStats ? formatCount(cliStats.tokens?.total ?? 0) : '—'),
                  h('span', { className: 'dsh-oc-muted' },
                    cliStats
                      ? t('quotaCliMeta', {
                          sessions: formatCount(cliStats.sessions),
                          prompts: formatCount(cliStats.prompts),
                          steps: formatCount(cliStats.steps),
                        })
                      : t('quotaCliNotSynced')))),

              cycleStats?.models?.length > 0 ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                h('span', { style: { fontSize: '12px', fontWeight: 550, color: 'var(--dsw-alias-label-secondary)' } }, t('quotaBreakdownHeading')),
                h('div', { className: 'dsh-oc-usage-row' },
                  cycleStats.models.slice(0, 6).map(m => h('span', {
                    key: m.modelId,
                    className: `dsh-oc-tag ${m.quotaHits > 0 ? 'is-warn' : ''}`,
                  }, `${splitModelId(m.modelId).shortName}: ${formatCount(m.total)} (${m.requests}×)`)))) : null,

              h('details', { className: 'dsh-oc-details is-sub' },
                h('summary', { className: 'dsh-oc-summary' },
                  h('div', { className: 'dsh-oc-summary-left' },
                    h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                      h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t('quotaCalibrateHeading')),
                      h('span', { className: 'dsh-oc-muted' }, t('quotaCalibrateSummary')))),
                  h(ChevronIcon)),
                h('div', { className: 'dsh-oc-details-body' },
                  h('div', { className: 'dsh-oc-grid' },
                    h('label', { className: 'dsh-oc-field' },
                      h('span', { className: 'dsh-oc-field-label' }, t('quotaUnitLabel')),
                      h('select', {
                        className: 'dsh-oc-select',
                        disabled: busy !== '',
                        value: budgetUnit,
                        onChange: event => setBudgetUnit(event.target.value),
                      },
                        h('option', { value: 'tokens' }, t('quotaUnitTokens')),
                        h('option', { value: 'requests' }, t('quotaUnitRequests')))),
                    h('label', { className: 'dsh-oc-field' },
                      h('span', { className: 'dsh-oc-field-label' }, t('quotaCycleLabel')),
                      h('select', {
                        className: 'dsh-oc-select',
                        disabled: busy !== '',
                        value: budgetCycle,
                        onChange: event => setBudgetCycle(event.target.value),
                      },
                        h('option', { value: 'daily' }, t('quotaCycleDaily')),
                        h('option', { value: 'weekly' }, t('quotaCycleWeekly')),
                        h('option', { value: 'monthly' }, t('quotaCycleMonthly')),
                        h('option', { value: 'total' }, t('quotaCycleTotal'))))),

                  h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: '8px', flexWrap: 'wrap' } },
                    h('label', { className: 'dsh-oc-field', style: { flex: '1 1 200px' } },
                      h('span', { className: 'dsh-oc-field-label' }, t('quotaLimitInput')),
                      h('input', {
                        type: 'number',
                        min: 0,
                        className: 'dsh-oc-input',
                        value: budgetLimit,
                        disabled: busy !== '',
                        onChange: event => setBudgetLimit(event.target.value),
                      })),
                    h('button', {
                      type: 'button',
                      className: 'dsh-oc-btn',
                      disabled: busy !== '',
                      onClick: () => void saveUsageBudget(),
                    }, t('quotaSaveBudget')),
                    h('button', {
                      type: 'button',
                      className: 'dsh-oc-btn is-ghost is-danger-ghost',
                      disabled: busy !== '',
                      onClick: () => void resetUsageCycle(),
                    }, t('quotaResetCycle'))),

                  h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l2)', paddingTop: '12px', display: 'flex', flexDirection: 'column', gap: '10px' } },
                    h('div', { className: 'dsh-oc-grid' },
                      h('label', { className: 'dsh-oc-field' },
                        h('span', { className: 'dsh-oc-field-label' }, t('quotaCalModeLabel')),
                        h('select', {
                          className: 'dsh-oc-select',
                          disabled: busy !== '',
                          value: calMode,
                          onChange: event => setCalMode(event.target.value),
                        },
                          h('option', { value: 'used' }, t('quotaCalModeUsed')),
                          h('option', { value: 'remaining', disabled: !(Number(budgetLimit) > 0) }, t('quotaCalModeRemaining')))),
                      h('label', { className: 'dsh-oc-field' },
                        h('span', { className: 'dsh-oc-field-label' }, t('quotaCalValueLabel')),
                        h('input', {
                          type: 'number',
                          min: 0,
                          className: 'dsh-oc-input',
                          value: calValue,
                          placeholder: '0',
                          disabled: busy !== '',
                          onChange: event => setCalValue(event.target.value),
                        }))),
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                      h('input', {
                        type: 'text',
                        className: 'dsh-oc-input',
                        style: { flex: '1 1 200px' },
                        value: calNote,
                        placeholder: t('quotaCalNotePlaceholder'),
                        'aria-label': t('quotaCalNoteLabel'),
                        disabled: busy !== '',
                        onChange: event => setCalNote(event.target.value),
                      }),
                      h('button', {
                        type: 'button',
                        className: 'dsh-oc-btn is-primary',
                        disabled: busy !== '' || calValue.trim() === '',
                        onClick: () => void applyCalibration(),
                      }, t('quotaCalApply')))),

                  cal?.samples?.length > 0 ? h('div', { className: 'dsh-oc-cal-history' },
                    h('span', { style: { fontSize: '12px', fontWeight: 600 } }, t('quotaHistoryHeading')),
                    cal.samples.slice(0, 5).map((sample, idx) => h('div', { key: `${sample.at}-${idx}`, className: 'dsh-oc-cal-item' },
                      h('span', null, sample.intervalFactor !== null
                        ? t('quotaRoundInterval', {
                            dRaw: formatCount(sample.deltaRaw),
                            dObs: formatCount(sample.deltaObserved),
                            factor: Number(sample.intervalFactor).toFixed(2),
                          })
                        : t('quotaRoundAnchor', {
                            raw: formatCount(sample.rawAt),
                            obs: formatCount(sample.observed),
                          })),
                      sample.note ? h('span', { className: 'dsh-oc-tag' }, sample.note) : null))) : null))))),

        // Section 3: Collapsible CLI & Runtime settings
        h('details', { className: 'dsh-oc-details' },
          h('summary', { className: 'dsh-oc-summary' },
            h('div', { className: 'dsh-oc-summary-left' },
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                h('span', { className: 'dsh-oc-h3' }, t('runtimeHeading')),
                h('span', { className: 'dsh-oc-muted' }, t('runtimeHint'))),
              h('span', { className: 'dsh-oc-tag' }, runtimeSummary)),
            h(ChevronIcon)),
          h('div', { className: 'dsh-oc-details-body' },
            h('div', { className: 'dsh-oc-grid' },
              h('label', { className: 'dsh-oc-field' },
                h('span', { className: 'dsh-oc-field-label' },
                  t('executable'),
                  h('span', { className: 'dsh-oc-tag' }, status?.cliConfigured ? t('cliCustomPath') : t('cliSystemPath'))),
                h('input', {
                  type: 'text',
                  className: 'dsh-oc-input',
                  value: values.opencodeBin,
                  placeholder: 'opencode',
                  spellCheck: false,
                  disabled: locked,
                  onChange: event => edit('opencodeBin', event.target.value),
                }),
                h('span', { className: 'dsh-oc-muted' }, t('executableHint'))),
              h('label', { className: 'dsh-oc-field' },
                h('span', { className: 'dsh-oc-field-label' },
                  t('workspace'),
                  status?.workspaceConfigured ? h('span', { className: 'dsh-oc-tag' }, t('workspaceCustom')) : null),
                h('input', {
                  type: 'text',
                  className: 'dsh-oc-input',
                  value: values.workspaceRoot,
                  placeholder: '/path/to/workspace',
                  spellCheck: false,
                  disabled: locked,
                  onChange: event => edit('workspaceRoot', event.target.value),
                }),
                h('span', { className: 'dsh-oc-muted' }, t('workspaceHint'))),
              h('label', { className: 'dsh-oc-field' },
                h('span', { className: 'dsh-oc-field-label' }, t('agent')),
                h('input', {
                  type: 'text',
                  list: 'dsh-oc-agent-presets',
                  className: 'dsh-oc-input',
                  value: values.agent,
                  placeholder: 'plan',
                  disabled: locked,
                  onChange: event => edit('agent', event.target.value),
                }),
                h('datalist', { id: 'dsh-oc-agent-presets' },
                  h('option', { value: 'plan' }),
                  h('option', { value: 'build' })),
                h('span', { className: 'dsh-oc-muted' }, t('agentHint'))),
              h('label', { className: 'dsh-oc-field' },
                h('span', { className: 'dsh-oc-field-label' },
                  t('timeout'),
                  formatDurationMs(values.timeoutMs)
                    ? h('span', { className: 'dsh-oc-tag' }, formatDurationMs(values.timeoutMs))
                    : null),
                h('input', {
                  type: 'number',
                  className: 'dsh-oc-input',
                  min: 1000,
                  max: 3600000,
                  step: 1000,
                  value: String(values.timeoutMs),
                  disabled: locked,
                  onChange: event => {
                    const raw = event.target.value;
                    if (raw === '') { edit('timeoutMs', ''); return; }
                    const parsed = Number(raw);
                    edit('timeoutMs', Number.isFinite(parsed) ? parsed : raw);
                  },
                }),
                h('span', { className: 'dsh-oc-muted' }, t('timeoutHint')))),
            h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l2)', paddingTop: '6px' } },
              h(SwitchControl, {
                id: 'oc-switch-standalone',
                checked: values.standalone,
                disabled: locked,
                label: t('standalone'),
                hint: t('standaloneHint'),
                onChange: value => edit('standalone', value),
              }),
              h(SwitchControl, {
                id: 'oc-switch-thinking',
                checked: values.showThinking,
                disabled: locked,
                label: t('thinking'),
                hint: t('thinkingHint'),
                onChange: value => edit('showThinking', value),
              })))),

        // Section 4: Explicit Connection Test
        h('section', { className: 'dsh-oc-block', 'aria-labelledby': 'oc-test-heading' },
          h('div', { className: 'dsh-oc-block-head' },
            h('h3', { id: 'oc-test-heading', className: 'dsh-oc-h3' }, t('testSection'))),
          h('div', { className: 'dsh-oc-surface' },
            h('div', { className: 'dsh-oc-surface-pad' },
              h('div', { className: 'dsh-oc-banner is-warn', style: { padding: '8px 11px', fontSize: '12px' } }, t('testCaveat')),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                h('select', {
                  className: 'dsh-oc-select',
                  style: { flex: '1 1 220px' },
                  'aria-label': t('testModelLabel'),
                  disabled: busy !== '' || accepted.models.length === 0,
                  value: testModel,
                  onChange: event => setTestModel(event.target.value),
                },
                  accepted.models.length === 0
                    ? h('option', { value: '' }, t('testNeedsModel'))
                    : accepted.models.map(item => h('option', { key: item.id, value: item.id },
                        item.name && item.name !== item.id ? `${item.name} (${item.id})` : item.id))),
                h('button', {
                  type: 'button',
                  className: 'dsh-oc-btn',
                  disabled: busy !== '' || dirty || accepted.models.length === 0,
                  onClick: () => void runTest(),
                }, busy === 'test' ? t('testing') : t('test')),
                dirty ? h('span', { className: 'dsh-oc-muted' }, t('testNeedsSave')) : null),
              testResult ? h('div', { className: 'dsh-oc-test-result' },
                h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
                  h('strong', { style: { fontSize: '12px' } }, t('response')),
                  testResult.model ? h('span', { className: 'dsh-oc-tag' }, testResult.model) : null),
                h('pre', { className: 'dsh-oc-test-pre' }, testResult.response),
                usageMetrics.length > 0
                  ? h('div', { className: 'dsh-oc-usage-row' },
                      usageMetrics.map(([key, val]) => h('span', { key, className: 'dsh-oc-tag' }, `${t(key)}: ${val}`)))
                  : (testResult.usage ? h('span', { className: 'dsh-oc-muted' }, `${t('usage')}: ${JSON.stringify(testResult.usage)}`) : null)) : null))),

        h('p', { className: 'dsh-oc-muted', style: { padding: '0 2px' } }, t('quota')),

        dirty ? h('footer', { className: 'dsh-oc-savebar', role: 'region', 'aria-label': t('unsavedTitle') },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
            h('strong', { style: { fontSize: '13px' } }, t('unsavedTitle')),
            h('span', { className: 'dsh-oc-muted' }, t('unsavedHint'))),
          h('div', { className: 'dsh-oc-row-actions' },
            h('button', { type: 'button', className: 'dsh-oc-btn', disabled: busy !== '', onClick: discard }, t('discard')),
            h('button', { type: 'button', className: 'dsh-oc-btn is-primary', disabled: locked, onClick: () => void save() }, busy === 'save' ? t('saving') : t('save')))) : null);
    }

    function OpenCodeSettingsSection(props) {
      return h('section', { className: 'dsh-oc-section' }, h(OpenCodePanel, props));
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS);
      const form = ctx.configForms.get(ENTRY_ID);
      ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'opencode-link: control panel dictionaries');
      ctx.effect(() => {
        if (typeof document === 'undefined' || !document.head) return undefined;
        let style = document.head.querySelector(`style[${STYLE_ATTR}="${STYLE_VALUE}"]`);
        const owned = !style;
        if (!style) {
          style = document.createElement('style');
          style.setAttribute(STYLE_ATTR, STYLE_VALUE);
          document.head.appendChild(style);
        }
        style.textContent = CSS;
        return () => { if (owned && style.parentNode) style.parentNode.removeChild(style); };
      }, 'opencode-link: control panel styles');
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section', id: 'opencode-link', order: 25, label: () => t('title'), locale: NS,
      }, props => h(OpenCodeSettingsSection, { ...props, form, t })));
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon', id: 'opencode-link', order: 25,
      }, OpenCodeIcon));
      ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config', key: 'dsh-opencode-link#opencode-link', locale: NS,
      }, props => props?.view === 'summary'
        ? h('span', null, t('summary'))
        : h(OpenCodePanel, { ...props, form, t })));
    }

    return { inject: ['slots', 'locale', 'configForms'], apply };
  },
});
