import type { CanvasElement } from "@/types";

export const htmlExtensions = /\.html?$/i;

export function mobilePreviewIds(
  elements: CanvasElement[],
  { panX, panY, zoom }: { panX: number; panY: number; zoom: number },
  { width, height }: { width: number; height: number },
  selectedId: string | null,
  interactiveId: string | null,
) {
  const candidates = [];
  for (const element of elements) {
    if (element.type !== "artifact" && element.type !== "app") continue;
    const left = element.x * zoom + panX;
    const top = element.y * zoom + panY;
    const right = left + element.width * zoom;
    const bottom = top + element.height * zoom;
    const interactive = element.id === interactiveId;
    if (!interactive && (width <= 0 || height <= 0 || right <= 0 || bottom <= 0 || left >= width || top >= height)) continue;
    const distance = Math.hypot((left + right - width) / 2, (top + bottom - height) / 2);
    candidates.push({
      id: element.id,
      frame: element.type === "app" || htmlExtensions.test(element.path ?? ""),
      priority: interactive ? -2 : element.id === selectedId ? -1 : distance,
    });
  }

  // Each iframe hosts a document. Keep separate budgets for documents and decoded images.
  let framesRemaining = 4;
  let imagesRemaining = 12;
  const ids = new Set<string>();
  for (const candidate of candidates.sort((first, second) => first.priority - second.priority)) {
    if ((candidate.frame ? framesRemaining-- : imagesRemaining--) > 0) ids.add(candidate.id);
  }
  return ids;
}
