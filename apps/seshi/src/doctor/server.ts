import { type Backend, ServerBackend, ServerlessBackend } from "../backend";
import type { ServerView } from "./deps";

export function serverView(backend: Backend): ServerView {
  const view: ServerView = {
    mode: backend.mode,
    where: backend.where,
    getSession: (format, id) => backend.getSession(format, id),
    getTrace: (format, id, hash) => backend.getTrace(format, id, { hash }),
    reviews: (format, id) => backend.reviews(format, id),
    search: (q, format) => backend.search({ q, agent: format, limit: 50 }),
  };
  if (backend instanceof ServerBackend) {
    view.changes = (options) => backend.db.changes(options);
  }
  if (backend instanceof ServerlessBackend) {
    const { instance, owner } = backend;
    view.pointer = async (format, id) => {
      const { getSession } = await import("@seshi/pipeline");
      return getSession(instance.store, owner, format, id);
    };
    view.changes = async (options) => {
      const { readChanges } = await import("@seshi/store");
      return readChanges(instance.store, owner, options);
    };
  }
  return view;
}
