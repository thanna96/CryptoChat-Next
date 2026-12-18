/**
 * What to do with a web text field after a render.
 *
 * `shown` is the text in the element, `wanted` the text the app holds, and `known` the element's
 * text when the app last wrote it or was last told about it.
 *
 * A render can land between the browser changing the element and the app hearing about it, for
 * example when a sync arrives mid-keystroke. The element then shows text the app has not been
 * told about, and writing the app's older text over it would lose what was typed. So the app
 * waits for the change. It writes only when the element still shows what the app last knew.
 */
export function settle(shown: string, wanted: string, known: string): 'keep' | 'wait' | 'write' {
  if (shown === wanted) return 'keep';
  return shown === known ? 'write' : 'wait';
}
