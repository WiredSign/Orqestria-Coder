/** The YAML parser surface used by topology inventory. */
declare module 'js-yaml' {
  export function load(text: string, options?: { listener?: () => void }): unknown;
}
