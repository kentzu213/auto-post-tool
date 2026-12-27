import { useEffect, useRef, useState } from 'react';

/** While files hover over the page, browsers repeat `dragover` at least every 350 ms. */
const DRAG_ENDED_AFTER_MS = 500;

/**
 * Accepts files dropped anywhere on the page and reports whether some are being dragged over it.
 *
 * The whole window takes the drop on purpose: a file that misses a small target would otherwise make
 * the browser open it and throw away the post being written.
 *
 * The end of a drag is noticed by `dragover` going quiet. Counting enter/leave pairs gets stuck when
 * the drag is cancelled or the element under the pointer is replaced.
 */
export function useFileDrop(onDrop: (files: File[]) => void): boolean {
  const [isDragging, setIsDragging] = useState(false);
  const latestOnDrop = useRef(onDrop);
  latestOnDrop.current = onDrop;

  useEffect(() => {
    let quietTimer: number | undefined;
    const carriesFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes('Files');
    const endDrag = () => {
      window.clearTimeout(quietTimer);
      setIsDragging(false);
    };

    const handleOver = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.dataTransfer!.dropEffect = 'copy';
      setIsDragging(true);
      window.clearTimeout(quietTimer);
      quietTimer = window.setTimeout(endDrag, DRAG_ENDED_AFTER_MS);
    };
    const handleDrop = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      endDrag();
      latestOnDrop.current(Array.from(event.dataTransfer!.files));
    };

    window.addEventListener('dragenter', handleOver);
    window.addEventListener('dragover', handleOver);
    window.addEventListener('drop', handleDrop);
    return () => {
      window.clearTimeout(quietTimer);
      window.removeEventListener('dragenter', handleOver);
      window.removeEventListener('dragover', handleOver);
      window.removeEventListener('drop', handleDrop);
    };
  }, []);

  return isDragging;
}
