import { api } from "../api";
import type { CatalogTransport } from "./catalog";

/** Real transport backed by the fixed FastAPI catalog protocol (same origin / /api). */
export const httpCatalogTransport: CatalogTransport = (req, signal) =>
  api.catalogPage(
    {
      catalogId: req.catalogId,
      filter: req.filter,
      page: req.page,
      version: req.version || undefined,
      simId: req.simId,
    },
    signal,
  );
