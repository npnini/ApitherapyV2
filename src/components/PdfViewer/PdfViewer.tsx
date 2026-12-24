import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { T, useT } from '../T';
import { logger } from '../../utils/logger';
import styles from './PdfViewer.module.css';

/**
 * PDF viewer drawn by pdf.js (pdfjs-dist), the same in every browser: the pages one under the other,
 * as wide as the viewer (zoom in / out / fit to width), with Download and Print. Replaces the browser's
 * own PDF viewer, which opens with a thumbnail strip and a small page.
 *
 * Memory: only the pages near the visible area keep a drawn canvas; the others are released and
 * redrawn when scrolled back to (a full-width page at screen resolution is tens of MB).
 */

interface PdfViewerProps {
    /** The PDF file's bytes. */
    bytes: ArrayBuffer;
    /** File name for Download, e.g. "Terms of Use 0.4 (en).pdf". */
    fileName: string;
    /** Accessible name of the document area. */
    title: string;
    downloadLabel: React.ReactNode;
    printLabel: React.ReactNode;
    /** Called when the file cannot be read as a PDF. */
    onError?: () => void;
}

const ZOOM_STEP = 0.25;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3;
/** Space around the pages inside the scroll area (px, each side). */
const PAGE_GUTTER = 12;
/** A canvas never gets more pixels than this (keeps memory in check on very wide, high-DPI screens). */
const MAX_CANVAS_PIXELS = 8_000_000;
/** How long a replaced blob: link stays valid, so a tab or print frame that is opening it can still load it. */
const BLOB_REVOKE_DELAY_MS = 60_000;

type PdfJs = typeof import('pdfjs-dist');
let pdfjsPromise: Promise<PdfJs> | null = null;
/** Loads pdf.js on first use only (it is large), with its worker served from this site (CSP worker-src 'self'). */
function loadPdfJs(): Promise<PdfJs> {
    if (!pdfjsPromise) {
        pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs').then((lib) => {
            const pdfjs = lib as unknown as PdfJs;
            pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
            return pdfjs;
        });
    }
    return pdfjsPromise;
}

interface PageInfo { page: PDFPageProxy; width: number; height: number; }

const PdfViewer: React.FC<PdfViewerProps> = ({ bytes, fileName, title, downloadLabel, printLabel, onError }) => {
    const [pages, setPages] = useState<PageInfo[]>([]);
    const [failed, setFailed] = useState(false);
    const [blobUrl, setBlobUrl] = useState<string | null>(null);
    const [zoom, setZoom] = useState(1); // 1 = page as wide as the viewer
    const [areaWidth, setAreaWidth] = useState(0);
    const [currentPage, setCurrentPage] = useState(1);
    const scrollRef = useRef<HTMLDivElement>(null);
    const printFrameRef = useRef<HTMLIFrameElement | null>(null);
    const scrollRatioRef = useRef<number | null>(null);
    const onErrorRef = useRef(onError);
    onErrorRef.current = onError;

    const tZoomIn = useT('Zoom in');
    const tZoomOut = useT('Zoom out');
    const tFitWidth = useT('Fit the page to the width');

    // Link for Download and Print (made from the same bytes, so no second download from Storage)
    useEffect(() => {
        const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
        setBlobUrl(url);
        return () => { setTimeout(() => URL.revokeObjectURL(url), BLOB_REVOKE_DELAY_MS); };
    }, [bytes]);

    // Open the document and read every page's size
    useEffect(() => {
        let cancelled = false;
        // Destroying the loading task also closes the document it opened
        let destroyTask: (() => Promise<void>) | null = null;
        setPages([]);
        setFailed(false);
        loadPdfJs()
            .then(async (pdfjs) => {
                if (cancelled) return;
                // pdf.js hands the buffer to its worker (it becomes unusable here): give it a copy
                const task = pdfjs.getDocument({ data: new Uint8Array(bytes.slice(0)) });
                destroyTask = () => task.destroy();
                const doc: PDFDocumentProxy = await task.promise;
                const infos: PageInfo[] = [];
                for (let i = 1; i <= doc.numPages; i++) {
                    const page = await doc.getPage(i);
                    const vp = page.getViewport({ scale: 1 });
                    infos.push({ page, width: vp.width, height: vp.height });
                }
                if (!cancelled) setPages(infos);
            })
            .catch((err) => {
                if (cancelled) return;
                logger.error('PdfViewer: the PDF could not be opened', err);
                setFailed(true);
                onErrorRef.current?.();
            });
        return () => {
            cancelled = true;
            if (destroyTask) destroyTask().catch(() => { /* already closed */ });
        };
    }, [bytes]);

    // Follow the viewer's width (window resize, side panels, rotation)
    useEffect(() => {
        const el = scrollRef.current;
        if (!el) return;
        const update = () => setAreaWidth(el.clientWidth);
        update();
        const ro = new ResizeObserver(update);
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    // Remove the print frame when leaving the page
    useEffect(() => () => { printFrameRef.current?.remove(); }, []);

    const fitWidth = Math.max(areaWidth - 2 * PAGE_GUTTER, 100);
    const pageCssWidth = Math.round(fitWidth * zoom);

    // Keep the same place in the document when the zoom or the width changes
    const changeZoom = (next: number) => {
        const el = scrollRef.current;
        if (el && el.scrollHeight > 0) scrollRatioRef.current = el.scrollTop / el.scrollHeight;
        setZoom(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(next * 100) / 100)));
    };
    useLayoutEffect(() => {
        const el = scrollRef.current;
        if (el && scrollRatioRef.current !== null) {
            el.scrollTop = scrollRatioRef.current * el.scrollHeight;
            scrollRatioRef.current = null;
        }
    }, [pageCssWidth]);

    // Page number shown in the toolbar: the page that fills the upper part of the viewer
    const handleScroll = useCallback(() => {
        const el = scrollRef.current;
        if (!el) return;
        const mark = el.scrollTop + el.clientHeight / 3;
        const children = Array.from(el.querySelectorAll<HTMLElement>('[data-page]'));
        let n = 1;
        for (const child of children) {
            if (child.offsetTop <= mark) n = Number(child.dataset.page);
            else break;
        }
        setCurrentPage(n);
    }, []);

    // Print the original file through the browser's PDF printing (exact layout, all pages)
    const handlePrint = () => {
        if (!blobUrl) return;
        printFrameRef.current?.remove();
        const frame = document.createElement('iframe');
        frame.setAttribute('aria-hidden', 'true');
        frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;';
        frame.onload = () => {
            try {
                frame.contentWindow?.focus();
                frame.contentWindow?.print();
            } catch (err) {
                // Browsers that cannot print a PDF from a frame: open it in a tab, printed from there
                logger.warn('PdfViewer: printing from the page failed, opening the file in a tab', err);
                window.open(blobUrl, '_blank', 'noopener');
            }
        };
        frame.src = blobUrl;
        document.body.appendChild(frame);
        printFrameRef.current = frame;
    };

    return (
        <div className={styles.viewer}>
            <div className={styles.toolbar}>
                <div className={styles.group}>
                    <button type="button" className={styles.iconButton} onClick={() => changeZoom(zoom - ZOOM_STEP)} disabled={zoom <= ZOOM_MIN} title={tZoomOut} aria-label={tZoomOut}>−</button>
                    <span className={styles.zoomValue} aria-live="polite">{Math.round(zoom * 100)}%</span>
                    <button type="button" className={styles.iconButton} onClick={() => changeZoom(zoom + ZOOM_STEP)} disabled={zoom >= ZOOM_MAX} title={tZoomIn} aria-label={tZoomIn}>+</button>
                    <button type="button" className={styles.textButton} onClick={() => changeZoom(1)} disabled={zoom === 1} title={tFitWidth}>
                        <T>Fit the page to the width</T>
                    </button>
                </div>
                {pages.length > 0 && (
                    <span className={styles.pageCount} dir="ltr">{currentPage} / {pages.length}</span>
                )}
                <div className={styles.group}>
                    {blobUrl && (
                        <a className={styles.textButton} href={blobUrl} download={fileName}>{downloadLabel}</a>
                    )}
                    <button type="button" className={styles.textButton} onClick={handlePrint} disabled={!blobUrl}>{printLabel}</button>
                </div>
            </div>

            <div ref={scrollRef} className={styles.scrollArea} onScroll={handleScroll} role="document" aria-label={title} tabIndex={0}>
                {failed ? (
                    <div className={styles.message}><T>The document could not be displayed. Please download it to read it.</T></div>
                ) : pages.length === 0 ? (
                    <div className={styles.message}><T>Loading...</T></div>
                ) : (
                    <div className={styles.pages} style={{ padding: PAGE_GUTTER }}>
                        {pages.map((info, i) => (
                            <PdfPage key={i} info={info} number={i + 1} cssWidth={pageCssWidth} root={scrollRef} />
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
};

interface PdfPageProps {
    info: PageInfo;
    number: number;
    cssWidth: number;
    root: React.RefObject<HTMLDivElement>;
}

/** One page: a white sheet of the right size, drawn only while it is near the visible area. */
const PdfPage: React.FC<PdfPageProps> = ({ info, number, cssWidth, root }) => {
    const wrapRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const [near, setNear] = useState(false);
    const cssHeight = Math.round(cssWidth * (info.height / info.width));

    useEffect(() => {
        const el = wrapRef.current;
        if (!el) return;
        const io = new IntersectionObserver(
            (entries) => setNear(entries.some(e => e.isIntersecting)),
            { root: root.current, rootMargin: '150% 0px' },
        );
        io.observe(el);
        return () => io.disconnect();
    }, [root]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        if (!near || cssWidth <= 0) {
            // Release the drawing's memory while the page is far from view
            canvas.width = 0;
            canvas.height = 0;
            return;
        }
        let task: RenderTask | null = null;
        // Wait a moment, so a resize or a zoom click series draws once, at the final size
        const timer = setTimeout(() => {
            let ratio = Math.min(window.devicePixelRatio || 1, 2);
            const pixels = cssWidth * cssHeight * ratio * ratio;
            if (pixels > MAX_CANVAS_PIXELS) ratio *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);
            const viewport = info.page.getViewport({ scale: (cssWidth / info.width) * ratio });
            canvas.width = Math.floor(viewport.width);
            canvas.height = Math.floor(viewport.height);
            task = info.page.render({ canvas, viewport });
            task.promise.catch((err: unknown) => {
                if ((err as { name?: string })?.name !== 'RenderingCancelledException') {
                    logger.error(`PdfViewer: page ${number} could not be drawn`, err);
                }
            });
        }, 120);
        return () => {
            clearTimeout(timer);
            task?.cancel();
        };
    }, [near, cssWidth, cssHeight, info, number]);

    return (
        <div ref={wrapRef} data-page={number} className={styles.page} style={{ width: cssWidth, height: cssHeight }}>
            <canvas ref={canvasRef} className={styles.canvas} role="img" aria-label={`${number}`} />
        </div>
    );
};

export default PdfViewer;
