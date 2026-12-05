// Lizard Studio's A2UI renderer bundle: the official v1.0 MessageProcessor, basic catalog
// (Lit elements from @a2ui/web_core) and <a2ui-surface> (@a2ui/lit). Exposes window.RKA2UI.
import { MessageProcessor } from "@a2ui/web_core";
import { basicCatalog } from "@a2ui/web_core/catalogs/basic/v1";
import "@a2ui/lit";

// One renderer per A2UI block in a chat: its own processor, so surfaces of one reply do not
// collide with another's. onAction gets every renderer-to-agent message (actions, errors).
function createRenderer({ onOutbound, onError } = {}) {
  const host = document.createElement("div");
  host.className = "a2ui-root";
  const surfaces = new Map();
  // Actions and processing errors arrive as renderer-to-agent envelopes (unifiedOutbound).
  const processor = new MessageProcessor([basicCatalog], undefined, {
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
