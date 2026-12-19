// Alchemy reads `import.meta.url` when it declares the Worker in Node.
// The Workers type package does not declare it.
interface ImportMeta {
  readonly url: string;
}
