// Lizard Studio's A2UI renderer bundle (built by scripts/build-a2ui.mjs into
// src/panel/vendor/a2ui.js): the official v1.0 MessageProcessor and basic catalog
// (@a2ui/web_core) with <a2ui-surface> (@a2ui/lit). Exposes window.RKA2UI.
//
// The catalog's components keep their official logic, bindings and accessibility. Each one is
// subclassed only to add styles inside its shadow root, so the UI an agent sends looks like
// lizard.build (lizard-client DESIGN.md) and the rest of Studio: Body 14/20 and 12/18 text,
// 12/16 medium form labels, 32px inputs on white/4% with the #2E2E2E border, Small btn-emerald
// and secondary buttons, the site's checkbox and tab picker, sentence case, no monospace.
// The catalog id stays the basic catalog's, so agents write plain A2UI.
import { MessageProcessor } from "@a2ui/web_core";
import { basicCatalog } from "@a2ui/web_core/catalogs/basic/v1";
import { unsafeCSS } from "lit";
import "@a2ui/lit";

const LABEL = "font-size: 12px; line-height: 16px; font-weight: 500; color: var(--text-secondary, #858b94);";
const FIELD = `
  box-sizing: border-box; width: 100%; min-height: 32px; padding: 6px 10px;
  border-radius: 8px; border: 1px solid var(--border-primary, #2e2e2e);
  background: rgba(255, 255, 255, 0.04); color: var(--text-primary, #e9edf4);
  font: inherit; font-size: 14px; line-height: 20px; outline: none; transition: border-color 0.15s;
  color-scheme: dark;`;
const CHECK_SVG = "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M3.5 8.5l3 3 6-7' fill='none' stroke='white' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E\")";
// The site's Checkbox (lizard-client src/components/ui/Checkbox.tsx); radios are its round twin.
const TICK = `
  input[type="checkbox"], input[type="radio"] {
    appearance: none; -webkit-appearance: none; margin: 0; flex: 0 0 auto; width: 16px; height: 16px;
    border: 1px solid var(--border-primary, #2e2e2e); background: rgba(255, 255, 255, 0.04);
    border-radius: 4px; cursor: pointer; transition: background 0.15s, border-color 0.15s;
  }
  input[type="radio"] { border-radius: 50%; }
  input[type="checkbox"]:hover, input[type="radio"]:hover { border-color: var(--text-secondary, #858b94); }
  input[type="checkbox"]:checked { background: #10b981 ${CHECK_SVG} center / 12px no-repeat; border-color: #10b981; }
  input[type="radio"]:checked { border-color: #10b981; background: radial-gradient(circle, #10b981 0 4px, transparent 4.5px); }
  input:focus-visible { outline: 2px solid rgba(16, 185, 129, 0.5); outline-offset: 2px; }`;

const STYLES = {
  Text: `
    /* A Text inside a button takes the button's size, weight and colour (the --_lz-text-* and
       --_a2ui-text-color properties the Button below sets). */
    .a2ui-text, .a2ui-text p {
      font-size: var(--_lz-text-size, 14px); line-height: var(--_lz-text-line, 20px);
      font-weight: var(--_lz-text-weight, 400); color: var(--_a2ui-text-color, var(--text-primary, #e9edf4));
    }
    .a2ui-text h1, .a2ui-text h2, .a2ui-text h3, .a2ui-text h4 { font-size: 14px; line-height: 20px; font-weight: 600; color: var(--text-primary, #e9edf4); }
    .a2ui-text h5, .a2ui-text h6 { font-size: 12px; line-height: 18px; font-weight: 600; color: var(--text-primary, #e9edf4); }
    .a2ui-text.a2ui-text-caption, .a2ui-text-caption p { font-size: 12px; line-height: 18px; font-weight: 500; font-style: normal; color: var(--text-secondary, #858b94); }
    .a2ui-text em { font-style: normal; }
    .a2ui-text a { color: #10b981; text-decoration: none; }
    .a2ui-text code { font: inherit; }`,
  TextField: `
    label { ${LABEL} }
    .a2ui-textfield { ${FIELD} }
    textarea.a2ui-textfield { min-height: 72px; resize: vertical; }
    .a2ui-textfield::placeholder { color: var(--text-tertiary, #5f646d); }
    .a2ui-textfield:focus { border-color: rgba(255, 255, 255, 0.16); }
    .a2ui-textfield.a2ui-invalid { border-color: #ef4444; }
    .a2ui-error-message { font-size: 12px; line-height: 16px; color: #f87171; }`,
  DateTimeInput: `
    .a2ui-date-time-label { ${LABEL} }
    .a2ui-date-time-input { ${FIELD} }
    .a2ui-date-time-input:focus { border-color: rgba(255, 255, 255, 0.16); }
    .a2ui-date-time-inputs { gap: 8px; }`,
  Button: `
    .a2ui-button, .a2ui-button.a2ui-button-default {
      display: inline-flex; margin: 0; align-items: center; justify-content: center; gap: 6px;
      height: 32px; padding: 0 12px; border-radius: 8px; border: 1px solid transparent;
      font: inherit; font-size: 12px; font-weight: 600; white-space: nowrap; cursor: pointer;
      transition: background 0.15s, color 0.15s, transform 0.15s;
      --a2ui-font-size-m: 12px; --a2ui-line-height-body: 16px;
      --_lz-text-size: 12px; --_lz-text-line: 16px; --_lz-text-weight: 600;
    }
    .a2ui-button:active:not(:disabled) { transform: scale(0.97); }
    .a2ui-button:disabled { opacity: 0.5; cursor: not-allowed; }
    .a2ui-button .a2ui-text, .a2ui-button p { font-weight: 600; }
    .a2ui-button.a2ui-button-primary { background: rgba(16, 185, 129, 0.5); border-color: #10b981; color: #fff; --_a2ui-text-color: #fff; }
    .a2ui-button.a2ui-button-primary:hover:not(:disabled) { background: #10b981; }
    .a2ui-button.a2ui-button-default { background: var(--control-secondary, #2e2e2e); color: var(--text-primary, #e9edf4); --_a2ui-text-color: var(--text-primary, #e9edf4); }
    .a2ui-button.a2ui-button-default:hover:not(:disabled) { background: var(--control-secondary-hover, #3b3b3b); }
    .a2ui-button.a2ui-button-borderless { background: transparent; padding: 0 4px; color: #10b981; --_a2ui-text-color: #10b981; }
    .a2ui-button.a2ui-button-borderless:hover:not(:disabled) { --_a2ui-text-color: #34d399; color: #34d399; }
    .a2ui-button:focus-visible { outline: 2px solid rgba(16, 185, 129, 0.5); outline-offset: 2px; }`,
  CheckBox: `
    ${TICK}
    .a2ui-checkbox-container { margin: 0; padding: 0; }
    .a2ui-checkbox { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; margin: 0; padding: 0; }
    .a2ui-check-box-text { font-size: 14px; line-height: 20px; font-weight: 400; color: var(--text-primary, #e9edf4); }`,
  ChoicePicker: `
    ${TICK}
    label:not(.a2ui-option-label) { ${LABEL} }
    .a2ui-options-group { display: flex; flex-direction: column; gap: 8px; }
    .a2ui-option-label { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; }
    .a2ui-option-text { font-size: 14px; line-height: 20px; font-weight: 400; color: var(--text-primary, #e9edf4); }
    .a2ui-filter-input { ${FIELD} }
    .a2ui-chips-group { display: flex; flex-wrap: wrap; gap: 6px; }
    .a2ui-chip {
      height: 28px; padding: 0 10px; border-radius: 8px; border: 1px solid transparent; cursor: pointer;
      background: var(--control-secondary, #2e2e2e); color: var(--text-primary, #e9edf4);
      font: inherit; font-size: 12px; font-weight: 600; transition: background 0.15s, color 0.15s;
    }
    .a2ui-chip:hover { background: var(--control-secondary-hover, #3b3b3b); }
    .a2ui-chip.a2ui-chip-selected { background: rgba(16, 185, 129, 0.12); border-color: rgba(16, 185, 129, 0.35); color: #34d399; }`,
  Slider: `
    .a2ui-slider-label { ${LABEL} }
    .a2ui-slider-value { font-size: 12px; line-height: 16px; font-weight: 500; color: var(--text-primary, #e9edf4); font-variant-numeric: tabular-nums; }
    .a2ui-slider-container { padding: 0; margin: 0; }
    .a2ui-slider { width: 100%; accent-color: #10b981; margin: 6px 0 0; }`,
  Tabs: `
    .a2ui-tab-bar {
      display: inline-flex; gap: 2px; padding: 4px; border-radius: 12px; border: none;
      background: var(--bg-primary, #070707); margin-bottom: 12px;
    }
    .a2ui-tab-button {
      height: 28px; padding: 0 12px; border: none; border-radius: 10px; background: transparent; cursor: pointer;
      font: inherit; font-size: 12px; font-weight: 600; color: var(--text-secondary, #858b94); transition: color 0.15s, background 0.15s;
    }
    .a2ui-tab-button:hover { color: #fff; }
    .a2ui-tab-button.a2ui-tab-button-active { background: #2e2e2e; color: #fff; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3); border: none; }`,
  Card: `
    .a2ui-card { border-radius: 12px; border: 1px solid var(--border-primary, #2e2e2e); background: var(--bg-primary, #070707); padding: 12px 14px; box-shadow: none; }`,
  Divider: `
    :host { --a2ui-divider-border: 1px solid var(--border-primary, #2e2e2e); }
    hr, .a2ui-divider { border: none; border-top: 1px solid var(--border-primary, #2e2e2e); margin: 4px 0; }`,
  Modal: `
    .a2ui-modal-dialog { border-radius: 12px; border: 1px solid var(--border-primary, #2e2e2e); background: var(--bg-secondary, #141414); color: var(--text-primary, #e9edf4); box-shadow: 0 12px 40px rgba(0, 0, 0, 0.55); }
    .a2ui-modal-overlay { background: rgba(0, 0, 0, 0.6); }`,
};

// Each catalog component under its own tag, its styles followed by Studio's.
function restyled(impl) {
  const extra = STYLES[impl.name];
  if (!extra || !impl.element) return impl;
  const Base = impl.element;
  const tagName = "lz-" + impl.tagName;
  class Studio extends Base {}
  Studio.tagName = tagName;
  Studio.styles = [...[].concat(Base.styles || []), unsafeCSS(extra)];
  return { ...impl, tagName, element: Studio };
}
const studioCatalog = basicCatalog.withEntries(
  [...basicCatalog.components.values()].map(restyled),
  [...basicCatalog.functions.values()],
);

// One renderer per A2UI block in a chat: its own processor, so surfaces of one reply do not
// collide with another's. onOutbound gets every renderer-to-agent message (actions, errors).
function createRenderer({ onOutbound, onError } = {}) {
  const host = document.createElement("div");
  host.className = "a2ui-root";
  const surfaces = new Map();
  // Actions and processing errors arrive as renderer-to-agent envelopes (unifiedOutbound).
  const processor = new MessageProcessor([studioCatalog], undefined, {
    outboundListener: (msg) => { try { onOutbound && onOutbound(msg); } catch (e) { console.error("[A2UI]", e); } },
    errorHandler: (err) => { try { onError && onError(err); } catch (_) {} },
    unifiedOutbound: true,
  });
  processor.onSurfaceCreated((surface) => {
    const el = document.createElement("a2ui-surface");
    el.surface = surface;
    el.dataset.surfaceId = surface.id;
    surfaces.set(surface.id, el);
    host.appendChild(el);
  });
  processor.onSurfaceDeleted((id) => { surfaces.get(id)?.remove(); surfaces.delete(id); });
  return {
    element: host,
    process(messages, context) { processor.processMessages(messages, context); },
    dispose() { try { processor.dispose(); } catch (_) {} host.remove(); },
  };
}

window.RKA2UI = { createRenderer, catalogId: basicCatalog.id, version: "1.0" };
