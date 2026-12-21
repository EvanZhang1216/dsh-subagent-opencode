declare module 'react' {
  export interface ReactElement {
    readonly type: unknown
    readonly props: unknown
  }
  export type ComponentType<P = Record<string, unknown>> = (props: P) => ReactElement | null
  export function createElement(
    type: string | ComponentType<never>,
    props?: Record<string, unknown> | null,
    ...children: unknown[]
  ): ReactElement
  export function useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
}
