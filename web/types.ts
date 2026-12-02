// Types shared by the page's TypeScript modules. Shapes of API answers go here as modules move to TypeScript.

/** What the top bar shows of the current glucose (app.js publishGlucose). */
export interface CurrentGlucose {
  value: string;
  status: string | undefined;
  trend: string;
}

declare global {
  interface Window {
    currentGlucose?: CurrentGlucose;
  }
}
