"use client";

import { useEffect, useRef, useState } from "react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";
import type { InvoicePdfData } from "@/lib/pdf/invoice-pdf";

/**
 * Live invoice preview that renders the *real* PDF (the same pdfkit output
 * that is downloaded, printed and e-mailed) onto canvases via pdf.js, so the
 * preview is 1:1 identical with the printed document.
 *
 * Pass either `src` (GET URL of an existing PDF) or `data` (unsaved editor
 * state, rendered through POST /api/invoices/preview-pdf, debounced).
 */
type InvoicePdfPreviewProps =
  | { src: string; data?: never; label?: string; onStatusChange?: (s: PreviewStatus) => void }
  | { data: InvoicePdfData; src?: never; label?: string; onStatusChange?: (s: PreviewStatus) => void };

export type PreviewStatus = "loading" | "ready" | "error";

const DEBOUNCE_MS = 350;
const PAGE_GAP_PX = 12;

let pdfjsPromise: Promise<typeof import("pdfjs-dist")> | null = null;
function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist").then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL(
        "pdfjs-dist/build/pdf.worker.min.mjs",
        import.meta.url,
      ).toString();
      return pdfjs;
    });
  }
  return pdfjsPromise;
}

export function InvoicePdfPreview(props: InvoicePdfPreviewProps) {
  const { src, data, label, onStatusChange } = props;
  const hostRef = useRef<HTMLDivElement>(null);
  const docRef = useRef<PDFDocumentProxy | null>(null);
  const taskRef = useRef<PDFDocumentLoadingTask | null>(null);
  const renderSeq = useRef(0);
  const [status, setStatus] = useState<PreviewStatus>("loading");
  const [hasPages, setHasPages] = useState(false);
  const [width, setWidth] = useState(0);

  const statusCb = useRef(onStatusChange);
  statusCb.current = onStatusChange;
  useEffect(() => {
    statusCb.current?.(status);
  }, [status]);

  // Track container width so canvases are always rendered at native resolution.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0].contentRect.width);
      setWidth((prev) => (prev === w ? prev : w));
    });
    ro.observe(host);
    return () => ro.disconnect();
  }, []);

  const body = data ? JSON.stringify(data) : null;

  // Fetch the PDF whenever the source/data changes.
  useEffect(() => {
    const controller = new AbortController();
    setStatus("loading");

    const timer = window.setTimeout(
      async () => {
        try {
          const res = src
            ? await fetch(src, { signal: controller.signal, cache: "no-store" })
            : await fetch("/api/invoices/preview-pdf", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body,
                signal: controller.signal,
              });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const bytes = new Uint8Array(await res.arrayBuffer());
          const pdfjs = await loadPdfjs();
          const task = pdfjs.getDocument({ data: bytes });
          const doc = await task.promise;
          if (controller.signal.aborted) {
            void task.destroy();
            return;
          }
          const prevTask = taskRef.current;
          taskRef.current = task;
          docRef.current = doc;
          if (prevTask) void prevTask.destroy();
          await renderPages();
        } catch (err) {
          if (controller.signal.aborted) return;
          console.error("Invoice preview failed", err);
          setStatus("error");
        }
      },
      // First load should be immediate; subsequent edits are debounced.
      docRef.current ? DEBOUNCE_MS : 0,
    );

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [src, body]);

  // Re-render the current document on width change.
  useEffect(() => {
    if (docRef.current && width > 0) void renderPages();
  }, [width]);

  useEffect(
    () => () => {
      void taskRef.current?.destroy();
      taskRef.current = null;
      docRef.current = null;
    },
    [],
  );

  async function renderPages() {
    const doc = docRef.current;
    const host = hostRef.current;
    if (!doc || !host) return;
    const seq = ++renderSeq.current;
    const cssWidth = host.clientWidth;
    if (cssWidth === 0) return;
    const dpr = window.devicePixelRatio || 1;

    try {
      // Render off-screen first, then swap in one go to avoid flicker.
      const canvases: HTMLCanvasElement[] = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const base = page.getViewport({ scale: 1 });
        const scale = cssWidth / base.width;
        const viewport = page.getViewport({ scale: scale * dpr });
        const canvas = document.createElement("canvas");
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = "100%";
        canvas.style.aspectRatio = `${base.width} / ${base.height}`;
        canvas.className = "pdf-preview__page";
        await page.render({ canvas, viewport }).promise;
        if (seq !== renderSeq.current) return;
        canvases.push(canvas);
      }
      if (seq !== renderSeq.current) return;
      host.replaceChildren(...canvases);
      setHasPages(true);
      setStatus("ready");
    } catch (err) {
      if (seq !== renderSeq.current) return;
      console.error("Invoice preview render failed", err);
      setStatus("error");
    }
  }

  return (
    <div
      className="pdf-preview"
      role="img"
      aria-label={label ?? "Náhled faktury"}
      aria-busy={status === "loading"}
      data-status={status}
    >
      <div
        ref={hostRef}
        className="pdf-preview__pages"
        style={{ display: "flex", flexDirection: "column", gap: PAGE_GAP_PX }}
      />
      {!hasPages && (
        <div className="pdf-preview__placeholder">
          {status === "error" ? "Náhled se nepodařilo vykreslit." : "Připravuji náhled…"}
        </div>
      )}
    </div>
  );
}
