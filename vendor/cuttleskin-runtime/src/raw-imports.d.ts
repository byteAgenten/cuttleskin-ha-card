/** Files imported as text in tests (`import text from './file.svg?raw'`), resolved by Vite. */
declare module '*?raw' {
  const content: string;
  export default content;
}
