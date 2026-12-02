// Preact + htm: components written as tagged templates (html`<div class=${name}>…</div>`).
// New components may be TypeScript with JSX (.tsx) instead; both render through the same Preact.

import htm from "htm";
import { h, render } from "preact";

export { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
export { h, render };
export const html = htm.bind(h);
