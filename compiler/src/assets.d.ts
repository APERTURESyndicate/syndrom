// Files that Bun embeds as text.
declare module "*.synd" {
  const text: string;
  export default text;
}
declare module "*/glue.js" {
  const text: string;
  export default text;
}

declare module "*.css" {
  const text: string;
  export default text;
}

declare module "*.ll" {
  const text: string;
  export default text;
}
