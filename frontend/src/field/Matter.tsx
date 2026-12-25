import { useEffect, useRef } from 'react';
import { canAnimate, field, type Cue } from './field';

let starting = false;
const supported = () => typeof window !== 'undefined' && 'WebGL2RenderingContext' in window && 'DecompressionStream' in window && 'ResizeObserver' in window;

/** The living matter behind the page: what it is and where it stands follow what the page is doing. */
export function Matter({ cue, dark }: { cue: Cue; dark: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const place = useRef<HTMLDivElement>(null);
  const said = JSON.stringify(cue);

  useEffect(() => {
    if (starting || field.engine || !supported()) return;
    starting = true;
    import('./engine')
      .then(({ createEngine }) => createEngine(canvas.current!, '/', !canAnimate()))
      .then((engine) => { field.engine = engine; engine.rescan(); })
      // Without the matter the page still works as it is.
      .catch((error: unknown) => console.warn('No matter here.', error));
  }, []);

  useEffect(() => {
    place.current!.dataset.cue = said;
    field.ask({ dark });
    field.engine?.rescan();
  }, [said, dark]);

  return (
    <>
      <canvas ref={canvas} className="field" aria-hidden="true" />
      <div ref={place} className="field-cue" data-cue={said} aria-hidden="true" />
    </>
  );
}
